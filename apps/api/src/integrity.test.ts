import { describe, it, expect } from 'vitest';
import { Mutex } from './utils/mutex.js';
import { sendOperationError } from './utils/http.js';
import { toCsv } from './services/analytics.service.js';
import { financialEntrySchema, createExpenseSchema } from '@eev/shared-validation';

/** Réponse Fastify minimale pour tester les helpers d'erreur */
function fakeReply() {
  const r: any = { statusCode: 0, body: null, log: { error: () => {} } };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.send = (b: unknown) => ((r.body = b), r);
  return r;
}

describe('Intégrité du grand livre', () => {
  it('sérialise les opérations concurrentes (aucune mise à jour perdue)', async () => {
    const lock = new Mutex();
    let balance = 0;
    const credit = (amount: number) =>
      lock.run(async () => {
        const read = balance; // lecture
        await new Promise((r) => setTimeout(r, 5)); // latence réseau vers PocketBase
        balance = read + amount; // écriture
      });
    await Promise.all(Array.from({ length: 20 }, () => credit(1000)));
    expect(balance).toBe(20_000);
  });

  it("libère le verrou même si l'opération échoue", async () => {
    const lock = new Mutex();
    await expect(lock.run(async () => { throw new Error('refus'); })).rejects.toThrow('refus');
    await expect(lock.run(async () => 'ok')).resolves.toBe('ok');
  });

  it('accepte une référence client UUID et refuse une valeur arbitraire', () => {
    const base = { categoryId: 'c1', amount: 5000, collectedAt: '2026-12-01' };
    expect(financialEntrySchema.safeParse({ ...base, clientRef: '2f6e9a52-3d4b-4c1e-9a0f-1b2c3d4e5f60' }).success).toBe(true);
    expect(financialEntrySchema.safeParse({ ...base, clientRef: 'x" || 1=1' }).success).toBe(false);
    expect(createExpenseSchema.safeParse({ categoryId: 'c', fundAccountId: 'f', amount: 1, beneficiary: 'AB', purpose: 'abc' }).success).toBe(true);
  });
});

describe('Réponses d’erreur', () => {
  it('renvoie 400 et le message pour une règle métier refusée', () => {
    const r = fakeReply();
    sendOperationError(r, new Error('Solde insuffisant dans le fonds Général'), 'Erreur');
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toContain('Solde insuffisant');
  });

  it('masque le détail technique des erreurs internes', () => {
    const r = fakeReply();
    sendOperationError(r, new TypeError("Cannot read properties of undefined (reading 'id')"), 'Erreur lors du paiement.');
    expect(r.statusCode).toBe(500);
    expect(r.body.error).toBe('Erreur lors du paiement.');
  });

  it('conserve le message de validation PocketBase (4xx)', () => {
    const r = fakeReply();
    const pbErr = Object.assign(new Error('x'), { status: 400, response: { message: 'Champ requis.' } });
    sendOperationError(r, pbErr, 'Erreur');
    expect(r.statusCode).toBe(400);
    expect(r.body.error).toBe('Champ requis.');
  });
});

describe('Export CSV', () => {
  it('neutralise les formules (CSV injection) sans toucher aux nombres', () => {
    const csv = toCsv(['Donateur', 'Montant'], [['=HYPERLINK("http://x")', -5000], ['+33 6 00', 1200], ['@SUM(A1)', 0]]);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).toContain("'+33 6 00");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain(';-5000');
  });
});

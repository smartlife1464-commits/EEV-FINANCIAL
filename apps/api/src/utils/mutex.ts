/**
 * Verrou asynchrone en mémoire : sérialise les écritures du grand livre.
 *
 * PocketBase n'offre pas de transaction multi-requêtes côté client. Sans verrou, deux opérations
 * simultanées (deux recettes, un double clic sur « Payer ») lisent le même solde puis l'écrasent
 * chacune : une écriture est perdue, une dépense peut être payée deux fois et deux pièces peuvent
 * recevoir le même numéro. L'API tourne en une seule instance par église : un verrou de processus suffit.
 */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    const previous = this.tail;
    this.tail = previous.then(() => next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Verrou unique de toutes les opérations qui modifient des soldes ou attribuent des numéros de pièce. */
export const ledgerLock = new Mutex();

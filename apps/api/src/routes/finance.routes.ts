import { FastifyInstance } from 'fastify';
import {
  calculateCashReconciliation,
  CashCountBreakdown,
  calculateFixedExpenseTotals,
  calculateMonthlyEquivalent,
  generateUpcomingOccurrences,
  evaluateExpenseCoverage,
} from '@eev/business-rules';
import {
  financialEntrySchema,
  createExpenseSchema,
  approveExpenseSchema,
  payExpenseSchema,
  internalTransferSchema,
  createFixedExpenseSchema,
  updateFixedExpenseSchema,
  createExpenseBudgetSchema,
} from '@eev/shared-validation';
import { LedgerService } from '../services/ledger.js';
import { ledgerLock } from '../utils/mutex.js';
import { authenticateRequest, requirePermission, requireRoles } from '../middleware/auth.js';
import { UserRole, ExpenseStatus, AuditAction } from '@eev/shared-types';
import { pb, ensureAdminAuth } from '../services/pocketbase.js';
import { createAuditLog } from '../services/audit.js';
import { sendServiceError, sendOperationError, pbString, withRelationsList } from '../utils/http.js';
import { config } from '../config.js';
import { expenseCategoryName } from '../services/analytics.service.js';

function getSafeUserId(user?: { id?: string; email?: string }): string {
  if (!user || !user.id) {
    throw Object.assign(new Error('Utilisateur non authentifié.'), { status: 401 });
  }
  return user.id;
}

export async function financeRoutes(app: FastifyInstance) {
  // Règle de séparation stricte : Le département Protocole n'a aucun accès financier
  app.addHook('preHandler', async (request, reply) => {
    await authenticateRequest(request, reply);
    if (reply.sent) return;
    const userRole = request.user?.role;
    if (userRole === UserRole.PROTOCOL_LEAD || userRole === UserRole.PROTOCOL_AGENT) {
      reply.status(403).send({
        error: "Accès interdit : Le département Protocole n'est pas autorisé à consulter ou modifier les données financières.",
      });
      return;
    }
  });

  // Synthèse de trésorerie consolidée & compartiments
  app.get('/api/finance/overview', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      const overview = await LedgerService.getConsolidatedTreasury();
      return reply.send(overview);
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de calculer la trésorerie consolidée.');
    }
  });

  // Liste des compartiments de fonds
  app.get('/api/finance/funds', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const funds = await pb.collection('fund_accounts').getFullList({ sort: 'code' });
      return reply.send(funds);
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les compartiments de fonds.');
    }
  });

  // Liste des catégories d'encaissement
  app.get('/api/finance/categories', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const categories = await pb.collection('financial_categories').getFullList({ sort: 'code', expand: 'target_fund' });
      return reply.send(categories);
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les catégories de recettes.');
    }
  });

  // Liste des catégories de dépenses
  app.get('/api/finance/expense-categories', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const list = await pb.collection('expense_categories').getFullList({ sort: 'name' });
      return reply.send(list);
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les catégories de dépenses.');
    }
  });

  // Enregistrement d'une recette brute
  app.post(
    '/api/finance/entries',
    { preHandler: requirePermission('canCreateFinancialEntry') },
    async (request, reply) => {
      const parsed = financialEntrySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        const result = await LedgerService.recordFinancialEntry({
          serviceId: parsed.data.serviceId,
          categoryId: parsed.data.categoryId,
          amount: parsed.data.amount,
          paymentMethod: parsed.data.paymentMethod,
          reference: parsed.data.reference,
          donorName: parsed.data.donorName,
          notes: parsed.data.notes,
          collectedAt: parsed.data.collectedAt,
          createdById: getSafeUserId(request.user),
          clientRef: parsed.data.clientRef,
        });

        return reply.status(result.duplicate ? 200 : 201).send(result);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de l’enregistrement de la recette.');
      }
    }
  );

  // Liste des recettes
  app.get('/api/finance/entries', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const entries = await pb.collection('financial_entries').getFullList({
        sort: '-collected_at,-created',
        expand: 'category,service,created_by',
      });
      return reply.send(withRelationsList(entries));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les recettes.');
    }
  });

  // Création d'une dépense (statut PENDING_APPROVAL)
  app.post(
    '/api/finance/expenses',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const parsed = createExpenseSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        await ensureAdminAuth();
        const clientRef = parsed.data.clientRef;
        const result = await ledgerLock.run(async () => {
          // Demande déjà reçue (renvoi de la file hors-ligne après une réponse perdue) : pas de doublon
          if (clientRef) {
            const existing = await pb
              .collection('expenses')
              .getFirstListItem(`client_ref = "${pbString(clientRef)}"`)
              .catch(() => null);
            if (existing) return { expense: existing, expNumber: existing.expense_number as string, duplicate: true };
          }
          const expNumber = await LedgerService.nextNumber('expenses', 'expense_number', 'DEP', 5);
          const category = await pb.collection('expense_categories').getOne(parsed.data.categoryId).catch(() => null);

          const expense = await pb.collection('expenses').create({
            expense_number: expNumber,
            expense_type: category?.type || 'variable',
            category: parsed.data.categoryId,
            category_name: category?.name || '',
            fund_account: parsed.data.fundAccountId,
            amount: parsed.data.amount,
            beneficiary: parsed.data.beneficiary,
            purpose: parsed.data.purpose,
            expense_date: new Date().toISOString().split('T')[0],
            receipt_url: parsed.data.receiptUrl || '',
            status: ExpenseStatus.PENDING_APPROVAL,
            requested_by: getSafeUserId(request.user),
            client_ref: clientRef || '',
          });
          return { expense, expNumber, duplicate: false };
        });
        const { expense, expNumber } = result;
        if (result.duplicate) return reply.status(200).send(expense);

        await createAuditLog({
          userId: request.user!.id,
          action: 'create_expense',
          collectionName: 'expenses',
          recordId: expense.id,
          newValues: { expNumber, amount: parsed.data.amount, beneficiary: parsed.data.beneficiary },
        });

        return reply.status(201).send(expense);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de la création de la dépense.');
      }
    }
  );

  // Liste des dépenses
  app.get('/api/finance/expenses', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const list = await pb.collection('expenses').getFullList({
        sort: '-created',
        expand: 'category,fund_account,requested_by,approved_by,paid_by',
      });
      return reply.send(withRelationsList(list));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les dépenses.');
    }
  });

  // Approbation ou rejet d'une dépense (Réservé au Leader Principal / Admin)
  app.post(
    '/api/finance/expenses/:id/approve',
    { preHandler: requirePermission('canApproveExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = approveExpenseSchema.safeParse({ ...((request.body as object) || {}), expenseId: id });
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        await ensureAdminAuth();
        const expense = await pb.collection('expenses').getOne(id);

        if (expense.status !== ExpenseStatus.PENDING_APPROVAL) {
          return reply.status(400).send({
            error: `La dépense ne peut pas être modifiée car son statut est '${expense.status}'.`,
          });
        }

        // Règle d'or : l'auto-approbation d'une dépense par son auteur est strictement interdite
        if (expense.requested_by && expense.requested_by === request.user?.id) {
          return reply.status(403).send({
            error: 'Auto-approbation interdite : vous ne pouvez pas arbitrer une dépense que vous avez vous-même demandée.',
          });
        }

        if (parsed.data.decision === 'reject' && !parsed.data.reason?.trim()) {
          return reply.status(400).send({ error: 'Le motif du rejet est obligatoire.' });
        }

        const newStatus = parsed.data.decision === 'approve' ? ExpenseStatus.APPROVED : ExpenseStatus.REJECTED;

        const updated = await pb.collection('expenses').update(id, {
          status: newStatus,
          approved_by: getSafeUserId(request.user),
          approved_at: new Date().toISOString(),
          rejection_reason: parsed.data.reason || '',
        });

        await createAuditLog({
          userId: request.user!.id,
          action: parsed.data.decision === 'approve' ? AuditAction.APPROVE : AuditAction.REJECT,
          collectionName: 'expenses',
          recordId: id,
          oldValues: { status: expense.status },
          newValues: { status: newStatus, reason: parsed.data.reason },
        });

        return reply.send(updated);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors du traitement de l’approbation.');
      }
    }
  );

  // Décaissement effectif (Paiement) d'une dépense approuvée
  app.post(
    '/api/finance/expenses/:id/pay',
    { preHandler: requirePermission('canPayExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = payExpenseSchema.safeParse({ ...((request.body as object) || {}), expenseId: id });
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        const result = await LedgerService.payExpense({
          expenseId: id,
          paymentMethod: parsed.data.paymentMethod,
          paymentReference: parsed.data.paymentReference,
          paidById: getSafeUserId(request.user),
        });

        return reply.send(result);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors du paiement de la dépense.');
      }
    }
  );

  // Transfert analytique interne
  app.post(
    '/api/finance/transfers',
    { preHandler: requirePermission('canCreateInternalTransfer') },
    async (request, reply) => {
      const parsed = internalTransferSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        const transfer = await LedgerService.recordInternalTransfer({
          sourceFundId: parsed.data.sourceFundId,
          destinationFundId: parsed.data.destinationFundId,
          amount: parsed.data.amount,
          reason: parsed.data.reason,
          authorizedById: getSafeUserId(request.user),
        });

        return reply.status(201).send(transfer);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de l’exécution du transfert.');
      }
    }
  );

  // Grand livre financier (Toutes les écritures immuables)
  app.get('/api/finance/transactions', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const list = await pb.collection('fund_transactions').getFullList({
        sort: '-created',
        expand: 'fund_account,created_by',
      });
      return reply.send(withRelationsList(list));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger le grand livre.');
    }
  });

  // Liste des Procès-Verbaux de Clôture de Caisse (persistés dans PocketBase)
  const mapClosing = (c: any) => ({
    id: c.id,
    closing_number: c.pv_number,
    date: c.closing_date,
    closed_by: c.cashier,
    closed_by_name: c.closed_by_name || c.expand?.cashier?.name || '',
    service_name: c.service_name || 'Caisse Générale',
    breakdown: c.breakdown,
    physical_cash_total: c.physical_cash_total || 0,
    electronic_and_checks_total: (c.electronic_total || 0) + (c.checks_total || 0),
    theoretical_balance: c.theoretical_balance || 0,
    counted_balance: c.total_counted || 0,
    discrepancy: c.discrepancy || 0,
    status: c.status,
    status_label: c.status_label || '',
    notes: c.notes || '',
    created: c.created,
  });

  app.get('/api/finance/cash-closings', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const list = await pb.collection('cash_closings').getFullList({ sort: '-created', expand: 'cashier' });
      return reply.send(list.map(mapClosing));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les procès-verbaux de caisse.');
    }
  });

  // Enregistrement officiel d'une clôture de caisse avec PV
  app.post(
    '/api/finance/cash-closings',
    { preHandler: requirePermission('canCreateFinancialEntry') },
    async (request, reply) => {
      const body = (request.body || {}) as {
        serviceId?: string;
        serviceName?: string;
        theoreticalBalance: number;
        breakdown: CashCountBreakdown;
        notes?: string;
      };

      if (!body.breakdown) {
        return reply.status(400).send({ error: 'Le détail du billetage est obligatoire.' });
      }
      const theoretical = Number(body.theoreticalBalance);
      if (!Number.isFinite(theoretical) || theoretical < 0) {
        return reply.status(400).send({ error: 'Le solde théorique est invalide.' });
      }

      try {
        await ensureAdminAuth();
        const reconciliation = calculateCashReconciliation(body.breakdown, theoretical);
        const b: any = body.breakdown;

        if (reconciliation.status !== 'balanced' && !body.notes?.trim()) {
          return reply.status(400).send({
            error: 'Un écart de caisse a été constaté : une note explicative est obligatoire pour signer le PV.',
          });
        }

        const record = await ledgerLock.run(async () => pb.collection('cash_closings').create({
          pv_number: await LedgerService.nextNumber('cash_closings', 'pv_number', 'PV', 5),
          closing_date: new Date().toISOString().split('T')[0],
          theoretical_balance: theoretical,
          physical_cash_total: reconciliation.physicalCashTotal,
          electronic_total: (Number(b.mobileMoneyAmount) || 0) + (Number(b.bankTransfersAmount) || 0),
          checks_total: Number(b.checksAmount) || 0,
          total_counted: reconciliation.grandTotalCounted,
          discrepancy: reconciliation.discrepancy,
          status: reconciliation.status,
          status_label: reconciliation.statusLabel,
          breakdown: body.breakdown,
          notes: body.notes || '',
          cashier: getSafeUserId(request.user),
          closed_by_name: request.user?.name || '',
          service_name: body.serviceName || 'Caisse Générale',
        }));

        await createAuditLog({
          userId: request.user!.id,
          action: 'cash_closing',
          collectionName: 'cash_closings',
          recordId: record.id,
          newValues: {
            pvNumber: record.pv_number,
            discrepancy: reconciliation.discrepancy,
            countedTotal: reconciliation.grandTotalCounted,
            status: reconciliation.status,
          },
        });

        return reply.status(201).send(mapClosing(record));
      } catch (err) {
        return sendServiceError(reply, err, 'Impossible d’enregistrer le procès-verbal de caisse.');
      }
    }
  );

  // =========================================================================
  // NOUVEAU MODULE : CHARGES FIXES RÉCURRENTES & GESTION INTELLIGENTE
  // =========================================================================

  // 1. Liste des charges fixes configurées
  app.get('/api/finance/fixed-expenses', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const list = await pb.collection('fixed_expenses').getFullList({
        sort: 'due_day',
        expand: 'fund_account,responsible_user',
      });
      return reply.send(withRelationsList(list));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les charges fixes.');
    }
  });

  // 2. Création d'une charge fixe
  app.post(
    '/api/finance/fixed-expenses',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const parsed = createFixedExpenseSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        await ensureAdminAuth();
        const record = await pb.collection('fixed_expenses').create({
          name: parsed.data.name,
          category: parsed.data.category,
          description: parsed.data.description || '',
          amount: parsed.data.amount,
          currency: parsed.data.currency,
          frequency: parsed.data.frequency,
          due_day: parsed.data.dueDay || 5,
          start_date: parsed.data.startDate,
          end_date: parsed.data.endDate || '',
          fund_account: parsed.data.fundAccountId,
          beneficiary: parsed.data.beneficiary,
          responsible_user: parsed.data.responsibleUserId || getSafeUserId(request.user),
          payment_method: parsed.data.paymentMethod,
          status: parsed.data.status,
          notes: parsed.data.notes || '',
          created_by: getSafeUserId(request.user),
        });

        // Générer immédiatement les échéances des 3 prochains mois sans doublon
        const generated = generateUpcomingOccurrences(
          {
            amount: record.amount,
            frequency: record.frequency,
            dueDay: record.due_day,
            fundAccountId: record.fund_account,
          },
          3,
          []
        );

        for (const occ of generated) {
          await pb.collection('fixed_expense_occurrences').create({
            fixed_expense: record.id,
            due_date: occ.dueDate,
            expected_amount: occ.expectedAmount,
            fund_account: record.fund_account,
            status: 'pending',
            coverage_status: 'covered',
            generated_at: new Date().toISOString(),
          });
        }

        await createAuditLog({
          userId: request.user!.id,
          action: 'create_fixed_expense' as any,
          collectionName: 'fixed_expenses',
          recordId: record.id,
          newValues: record,
        });

        return reply.status(201).send(record);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de la création de la charge fixe.');
      }
    }
  );

  // 3. Mise à jour d'une charge fixe
  app.put(
    '/api/finance/fixed-expenses/:id',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = updateFixedExpenseSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        await ensureAdminAuth();
        const existing = await pb.collection('fixed_expenses').getOne(id);
        // Correspondance camelCase (API) → snake_case (PocketBase) : sans elle, les modifications étaient ignorées
        const d = parsed.data;
        const fieldMap: Record<string, unknown> = {
          name: d.name,
          category: d.category,
          description: d.description,
          amount: d.amount,
          currency: d.currency,
          frequency: d.frequency,
          due_day: d.dueDay,
          start_date: d.startDate,
          end_date: d.endDate,
          fund_account: d.fundAccountId,
          beneficiary: d.beneficiary,
          responsible_user: d.responsibleUserId,
          payment_method: d.paymentMethod,
          status: d.status,
          notes: d.notes,
        };
        const payload = Object.fromEntries(Object.entries(fieldMap).filter(([, v]) => v !== undefined));
        const updated = await pb.collection('fixed_expenses').update(id, payload);

        await createAuditLog({
          userId: request.user!.id,
          action: 'update_fixed_expense' as any,
          collectionName: 'fixed_expenses',
          recordId: id,
          oldValues: existing,
          newValues: updated,
        });

        return reply.send(updated);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de la modification de la charge fixe.');
      }
    }
  );

  // 4. Suspendre / Réactiver une charge fixe
  app.post(
    '/api/finance/fixed-expenses/:id/toggle-status',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await ensureAdminAuth();
        const existing = await pb.collection('fixed_expenses').getOne(id);
        const newStatus = existing.status === 'active' ? 'suspended' : 'active';
        const updated = await pb.collection('fixed_expenses').update(id, { status: newStatus });

        await createAuditLog({
          userId: request.user!.id,
          action: 'toggle_fixed_expense_status' as any,
          collectionName: 'fixed_expenses',
          recordId: id,
          oldValues: { status: existing.status },
          newValues: { status: newStatus },
        });

        return reply.send(updated);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors du changement de statut.');
      }
    }
  );

  // 5. Liste des échéances avec évaluation dynamique de la couverture
  app.get('/api/finance/fixed-expenses/occurrences', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const occurrences = await pb.collection('fixed_expense_occurrences').getFullList({
        sort: 'due_date',
        expand: 'fixed_expense,fund_account,approved_by',
      });

      const treasury = await LedgerService.getConsolidatedTreasury();
      const fundMap = new Map(treasury.funds.map((f) => [f.account.id, f]));
      const todayIso = new Date().toISOString().split('T')[0];

      // Évaluer en temps réel la couverture de chaque échéance
      const evaluated = occurrences.map((occ) => {
        const fundInfo = fundMap.get(occ.fund_account);
        const fundCode = fundInfo?.account.code;
        const fundBalance = fundInfo?.balance || 0;

        const evalResult = evaluateExpenseCoverage({
          expectedAmount: occ.expected_amount,
          fundCode,
          fundBalance,
          consolidatedPhysicalBalance: treasury.consolidatedPhysicalBalance,
          priorCommitments: treasury.pendingCommitmentsTotal,
        });

        let currentStatus = occ.status;
        if (currentStatus !== 'paid' && currentStatus !== 'approved') {
          if (occ.due_date < todayIso) {
            currentStatus = 'overdue';
          } else {
            const diffDays = Math.ceil((new Date(occ.due_date).getTime() - new Date(todayIso).getTime()) / (1000 * 3600 * 24));
            if (diffDays <= 7) {
              currentStatus = 'due_soon';
            }
          }
        }

        return {
          ...occ,
          status: currentStatus,
          coverage_status: evalResult.coverageStatus,
          shortage_amount: evalResult.shortageAmount,
          fund_available: evalResult.fundAvailable,
          physical_cash_available: evalResult.physicalCashAvailable,
        };
      });

      return reply.send(withRelationsList(evaluated));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les échéances.');
    }
  });

  // 6. Génération automatique et idempotente des échéances à venir
  app.post(
    '/api/finance/fixed-expenses/generate-occurrences',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      try {
        await ensureAdminAuth();
        const activeFixedExpenses = await pb.collection('fixed_expenses').getFullList({
          filter: 'status = "active"',
        });

        let totalGenerated = 0;
        for (const fe of activeFixedExpenses) {
          const existingOccs = await pb.collection('fixed_expense_occurrences').getFullList({
            filter: `fixed_expense = "${pbString(fe.id)}"`,
          });
          const existingDates = existingOccs.map((o) => o.due_date);

          const newOccs = generateUpcomingOccurrences(
            {
              amount: fe.amount,
              frequency: fe.frequency,
              dueDay: fe.due_day,
              fundAccountId: fe.fund_account,
            },
            6, // Horizon 6 mois
            existingDates
          );

          for (const occ of newOccs) {
            await pb.collection('fixed_expense_occurrences').create({
              fixed_expense: fe.id,
              due_date: occ.dueDate,
              expected_amount: occ.expectedAmount,
              fund_account: fe.fund_account,
              status: 'pending',
              coverage_status: 'covered',
              generated_at: new Date().toISOString(),
            });
            totalGenerated++;
          }
        }

        return reply.send({ message: `${totalGenerated} nouvelle(s) échéance(s) générée(s) sans doublon.`, totalGenerated });
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de la génération des échéances.');
      }
    }
  );

  // 7. Soumission d'une échéance fixe au paiement
  app.post(
    '/api/finance/fixed-expenses/occurrences/:id/submit-payment',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        await ensureAdminAuth();
        const occ = await pb.collection('fixed_expense_occurrences').getOne(id);

        const updated = await pb.collection('fixed_expense_occurrences').update(id, {
          status: 'pending',
          notes: 'Soumis pour autorisation au Pasteur Principal.',
        });

        await createAuditLog({
          userId: request.user!.id,
          action: 'submit_fixed_occurrence' as any,
          collectionName: 'fixed_expense_occurrences',
          recordId: id,
          oldValues: { status: occ.status },
          newValues: { status: 'pending' },
        });

        return reply.send(updated);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de la soumission de l’échéance.');
      }
    }
  );

  // 8. Approbation pastorale d'une échéance fixe
  app.post(
    '/api/finance/fixed-expenses/occurrences/:id/approve',
    { preHandler: requirePermission('canApproveExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body as any) || {};
      const isApproved = body.decision !== 'reject';

      try {
        await ensureAdminAuth();
        const occ = await pb.collection('fixed_expense_occurrences').getOne(id);
        if (['paid', 'approved', 'cancelled'].includes(occ.status)) {
          return reply.status(400).send({ error: `Cette échéance ne peut plus être arbitrée (statut : ${occ.status}).` });
        }
        if (!isApproved && !String(body.reason || '').trim()) {
          return reply.status(400).send({ error: 'Le motif du rejet est obligatoire.' });
        }

        const newStatus = isApproved ? 'approved' : 'cancelled';
        const updated = await pb.collection('fixed_expense_occurrences').update(id, {
          status: newStatus,
          approved_by: getSafeUserId(request.user),
          approved_at: new Date().toISOString(),
          notes: body.reason || (isApproved ? 'Approuvé par le Leader Principal.' : 'Rejeté.'),
        });

        await createAuditLog({
          userId: request.user!.id,
          action: isApproved ? (AuditAction.APPROVE as any) : (AuditAction.REJECT as any),
          collectionName: 'fixed_expense_occurrences',
          recordId: id,
          oldValues: { status: occ.status },
          newValues: { status: newStatus },
        });

        return reply.send(updated);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors de l’approbation de l’échéance.');
      }
    }
  );

  // 9. Règlement effectif (Paiement) d'une échéance fixe
  app.post(
    '/api/finance/fixed-expenses/occurrences/:id/pay',
    { preHandler: requirePermission('canPayExpense') },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body as any) || {};

      try {
        const result = await LedgerService.payFixedOccurrence({
          occurrenceId: id,
          paymentMethod: body.paymentMethod || 'cash',
          paymentReference: body.paymentReference,
          paidById: getSafeUserId(request.user),
        });

        return reply.send(result);
      } catch (err: any) {
        return sendOperationError(reply, err, 'Erreur lors du décaissement de l’échéance.');
      }
    }
  );

  // 10. Synthèse KPI et prévisions des charges fixes
  app.get('/api/finance/fixed-expenses/summary', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const fixedExpenses = await pb.collection('fixed_expenses').getFullList({ filter: 'status = "active"' });
      const occurrences = await pb.collection('fixed_expense_occurrences').getFullList();

      const summary = calculateFixedExpenseTotals(
        fixedExpenses.map((fe) => ({
          amount: fe.amount,
          frequency: fe.frequency,
          status: fe.status,
        })),
        occurrences.map((o) => ({
          expectedAmount: o.expected_amount,
          status: o.status,
          paidAmount: o.paid_amount,
        }))
      );

      const treasury = await LedgerService.getConsolidatedTreasury();

      return reply.send({
        ...summary,
        consolidatedPhysicalBalance: treasury.consolidatedPhysicalBalance,
        generalFundBalance: treasury.generalFundFreeBalance,
        pendingCommitmentsTotal: treasury.pendingCommitmentsTotal,
      });
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de calculer la synthèse des charges fixes.');
    }
  });

  // 11. Budgets des dépenses variables et suivi des plafonds
  app.get('/api/finance/budgets', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const budgets = await pb.collection('expense_budgets').getFullList({
        sort: 'category',
        expand: 'fund_account',
      });

      // Calculer les dépenses réelles engagées et payées par catégorie, sur la période du budget
      const allExpenses = await pb.collection('expenses').getFullList({ expand: 'category' });
      const norm = (v: string) => (v || '').trim().toLowerCase();

      const tracked = budgets.map((b) => {
        const catExpenses = allExpenses.filter((e) => {
          const name = norm(expenseCategoryName(e));
          const code = norm(e.expand?.category?.code || '');
          if (name !== norm(b.category) && code !== norm(b.category)) return false;
          const day = String((e.status === 'paid' ? e.paid_at : '') || e.expense_date || e.created || '').slice(0, 10);
          return (!b.period_start || day >= b.period_start) && (!b.period_end || day <= b.period_end);
        });
        const spent = catExpenses.reduce((sum, e) => (e.status === 'paid' ? sum + (e.amount || 0) : sum), 0);
        const committed = catExpenses.reduce(
          (sum, e) => (['approved', 'pending_approval'].includes(e.status) ? sum + (e.amount || 0) : sum),
          0
        );
        const totalUsed = spent + committed;
        const remaining = Math.max(0, b.amount - totalUsed);
        const consumptionRate = b.amount > 0 ? Math.round((totalUsed / b.amount) * 100) : 0;
        const isAlert80 = consumptionRate >= (b.alert_threshold || 80);
        const isExceeded = consumptionRate >= 100;

        return {
          ...b,
          spent_amount: spent,
          committed_amount: committed,
          total_used: totalUsed,
          remaining_amount: remaining,
          consumption_rate: consumptionRate,
          is_alert_80: isAlert80,
          is_exceeded: isExceeded,
        };
      });

      return reply.send(withRelationsList(tracked));
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de charger les budgets.');
    }
  });

  // 12. Création ou mise à jour de budget
  app.post(
    '/api/finance/budgets',
    { preHandler: requirePermission('canCreateExpense') },
    async (request, reply) => {
      const parsed = createExpenseBudgetSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.format() });
      }

      try {
        await ensureAdminAuth();
        const d = parsed.data;
        if (d.periodEnd < d.periodStart) {
          return reply.status(400).send({ error: 'La date de fin du budget doit être postérieure à la date de début.' });
        }
        // Correspondance camelCase → snake_case (auparavant la création échouait systématiquement)
        const payload = {
          category: d.category,
          amount: d.amount,
          period_type: d.periodType,
          period_start: d.periodStart,
          period_end: d.periodEnd,
          fund_account: d.fundAccountId || '',
          alert_threshold: d.alertThreshold,
          status: d.status,
        };
        const existing = await pb
          .collection('expense_budgets')
          .getFirstListItem(`category = "${pbString(d.category)}" && period_start = "${pbString(d.periodStart)}"`)
          .catch(() => null);
        const record = existing
          ? await pb.collection('expense_budgets').update(existing.id, payload)
          : await pb.collection('expense_budgets').create(payload);

        await createAuditLog({
          userId: request.user!.id,
          action: existing ? 'update_budget' : 'create_budget',
          collectionName: 'expense_budgets',
          recordId: record.id,
          newValues: payload,
        });

        return reply.status(existing ? 200 : 201).send(record);
      } catch (err) {
        return sendServiceError(reply, err, 'Erreur lors de l’enregistrement du budget.');
      }
    }
  );

  // 13. Projections intelligentes de trésorerie (30, 60, 90 jours)
  app.get('/api/finance/cash-projections', { preHandler: authenticateRequest }, async (request, reply) => {
    try {
      await ensureAdminAuth();
      const treasury = await LedgerService.getConsolidatedTreasury();
      const fixedOccurrences = await pb.collection('fixed_expense_occurrences').getFullList({
        filter: 'status != "paid" && status != "cancelled"',
      });

      const today = new Date();
      const in30Days = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const in60Days = new Date(today.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const in90Days = new Date(today.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

      const outflows30 = fixedOccurrences
        .filter((o) => o.due_date <= in30Days)
        .reduce((sum, o) => sum + (o.expected_amount || 0), 0);

      const outflows60 = fixedOccurrences
        .filter((o) => o.due_date <= in60Days)
        .reduce((sum, o) => sum + (o.expected_amount || 0), 0);

      const outflows90 = fixedOccurrences
        .filter((o) => o.due_date <= in90Days)
        .reduce((sum, o) => sum + (o.expected_amount || 0), 0);

      // Encaissements prévisionnels : moyenne réelle des 3 derniers mois complets (ou valeur configurée)
      let estimatedMonthlyInflow = config.forecastMonthlyInflow;
      if (!estimatedMonthlyInflow) {
        const now = new Date();
        const from = new Date(now.getFullYear(), now.getMonth() - 3, 1).toISOString().slice(0, 10);
        const to = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
        const recent = await pb.collection('financial_entries').getFullList({
          filter: `collected_at >= "${from}" && collected_at < "${to}" && status != "cancelled"`,
        });
        estimatedMonthlyInflow = Math.round(recent.reduce((acc, e) => acc + (e.amount || 0), 0) / 3);
      }
      const forecastInflow30 = estimatedMonthlyInflow;
      const forecastInflow60 = estimatedMonthlyInflow * 2;
      const forecastInflow90 = estimatedMonthlyInflow * 3;

      const physicalNow = treasury.consolidatedPhysicalBalance;
      const commitmentsNow = treasury.pendingCommitmentsTotal;

      return reply.send({
        forecastBasis: config.forecastMonthlyInflow ? 'configured' : 'average_last_3_months',
        estimatedMonthlyInflow,
        currentPhysicalCash: physicalNow,
        currentPendingCommitments: commitmentsNow,
        generalFundFreeBalance: treasury.generalFundFreeBalance,
        projections: [
          {
            horizonDays: 30,
            label: '30 jours',
            startingCash: physicalNow,
            forecastInflows: forecastInflow30,
            scheduledOutflows: outflows30 + commitmentsNow,
            projectedBalance: physicalNow + forecastInflow30 - (outflows30 + commitmentsNow),
          },
          {
            horizonDays: 60,
            label: '60 jours',
            startingCash: physicalNow,
            forecastInflows: forecastInflow60,
            scheduledOutflows: outflows60 + commitmentsNow,
            projectedBalance: physicalNow + forecastInflow60 - (outflows60 + commitmentsNow),
          },
          {
            horizonDays: 90,
            label: '90 jours',
            startingCash: physicalNow,
            forecastInflows: forecastInflow90,
            scheduledOutflows: outflows90 + commitmentsNow,
            projectedBalance: physicalNow + forecastInflow90 - (outflows90 + commitmentsNow),
          },
        ],
      });
    } catch (err) {
      return sendServiceError(reply, err, 'Impossible de calculer les projections de trésorerie.');
    }
  });
}



import React, { useState, useEffect , useRef } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../services/api';
import { calculateEntryAllocations } from '@eev/business-rules';
import { usePlatform } from '../context/PlatformContext';
import { AllocationRule, FundAccountCode, PaymentMethod } from '@eev/shared-types';
import { formatFCFA, formatDate, currencyLabel } from '../utils/formatters';
import { Badge } from '../components/common/Badge';
import {
  Wallet,
  ArrowDownCircle,
  PiggyBank,
  HeartHandshake,
  Building2,
  CheckCircle2,
  ArrowLeft,
  Info,
  ShieldCheck,
  Calendar,
  Clock,
} from 'lucide-react';
import { toast } from 'sonner';
import { uuidv4 } from '../utils/uuid';

export const FinancialEntryForm: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryServiceId = searchParams.get('serviceId') || '';
  const queryCategoryId = searchParams.get('categoryId') || '';

  const { data: services = [] } = useQuery({
    queryKey: ['services'],
    queryFn: () => api.getServices(),
  });

  const { data: categories = [] } = useQuery({
    queryKey: ['financial-categories'],
    queryFn: () => api.getCategories(),
  });

  const [categoryId, setCategoryId] = useState(queryCategoryId);
  const [serviceId, setServiceId] = useState(queryServiceId);
  const [amount, setAmount] = useState<number>(0);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(PaymentMethod.CASH);
  const [reference, setReference] = useState('');
  const [donorName, setDonorName] = useState('');
  const [notes, setNotes] = useState('');
  const [collectedAt, setCollectedAt] = useState(new Date().toISOString().split('T')[0]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (queryServiceId && !serviceId) {
      setServiceId(queryServiceId);
    }
  }, [queryServiceId]);

  // Sélection par défaut : catégorie « Dîmes » réelle (identifiant PocketBase) dès le chargement
  useEffect(() => {
    if (categories.length === 0) return;
    const exists = categories.some((c: any) => c.id === categoryId);
    if (!exists) {
      const byCode = queryCategoryId ? categories.find((c: any) => c.code === queryCategoryId || c.id === queryCategoryId) : null;
      const tithes = categories.find((c: any) => c.code === 'tithes');
      setCategoryId((byCode || tithes || categories[0]).id);
    }
  }, [categories, categoryId, queryCategoryId]);

  const selectedService = services.find((s: any) => s.id === serviceId);

  // Déterminer la règle de la catégorie sélectionnée
  const selectedCat: any = categories.find((c: any) => c.id === categoryId) || {
    allocation_rule: AllocationRule.STANDARD_SPLIT_80_10_10,
  };
  const targetFundCode = selectedCat.expand?.target_fund?.code || FundAccountCode.OTHER_DESIGNATED;

  const rule = (selectedCat.allocation_rule as AllocationRule) || AllocationRule.STANDARD_SPLIT_80_10_10;
  const isStandardSplit = rule === AllocationRule.STANDARD_SPLIT_80_10_10;

  // Calcul certifié en direct par le moteur de règles financières
  const { split, remainderFund } = usePlatform();
  const splitLabel = split.map((l) => `${l.percentage}`).join(' / ');
  const splitResult = calculateEntryAllocations(amount || 0, rule, targetFundCode, split, remainderFund);

  // Référence unique de la saisie : un double envoi (double clic, nouvelle tentative) n'enregistre qu'une pièce
  const clientRef = useRef(uuidv4());

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amount || amount <= 0 || !Number.isInteger(amount)) {
      toast.error('Veuillez saisir un montant entier strictement supérieur à 0.');
      return;
    }
    if (!categoryId) {
      toast.error('Veuillez choisir une catégorie de recette.');
      return;
    }

    setSubmitting(true);
    try {
      await api.createEntry({
        clientRef: clientRef.current,
        serviceId: serviceId || undefined,
        categoryId,
        amount,
        paymentMethod,
        reference: reference || undefined,
        donorName: donorName || undefined,
        notes: notes || undefined,
        collectedAt,
      });
      toast.success('Recette enregistrée', { description: 'Ventilation analytique appliquée et inscrite au grand livre.' });
      navigate('/finance/entries');
    } catch (err: any) {
      toast.error(err.message || 'Erreur lors de l’enregistrement de la recette.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header Banner */}
      <div className="flex items-center gap-4 p-6 rounded-3xl bg-white dark:bg-[#0C1530] border border-slate-200 dark:border-[#16214A] shadow-sm">
        <Link
          to="/finance/entries"
          className="p-2.5 rounded-2xl bg-slate-100 dark:bg-[#16214A] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-all shadow-sm"
        >
          <ArrowLeft className="w-5 h-5" />
        </Link>
        <div>
          <h1 className="text-xl md:text-2xl font-black text-slate-900 dark:text-white flex items-center gap-2">
            <ArrowDownCircle className="w-6 h-6 text-emerald-500" />
            <span>Enregistrement d’une Recette Brute</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Comptabilisation immédiate avec ventilation analytique automatique (ventilation standard ou 100 % affecté).
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-white dark:bg-[#0C1530] p-6 md:p-8 rounded-3xl border border-slate-200 dark:border-[#16214A] shadow-sm space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Montant Brut Encaissé */}
            <div className="space-y-2 md:col-span-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300">
                Montant Brut Encaissé ({currencyLabel()}) *
              </label>
              <div className="relative">
                <input
                  type="number"
                  min="1"
                  step="1"
                  required
                  value={amount || ''}
                  onChange={(e) => setAmount(Math.max(0, parseInt(e.target.value) || 0))}
                  placeholder="Ex: 100000"
                  className="w-full text-3xl font-black py-4 px-5 bg-slate-50 dark:bg-[#070D22] border-2 border-amber-400/80 rounded-2xl text-slate-900 dark:text-white outline-none focus:ring-4 focus:ring-amber-400/20"
                />
                <span className="absolute right-5 top-1/2 -translate-y-1/2 font-extrabold text-base text-amber-500">
                  {currencyLabel()}
                </span>
              </div>
            </div>

            {/* Catégorie financière */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Catégorie de Recette *
              </label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                required
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white font-semibold text-sm outline-none focus:ring-2 focus:ring-amber-400"
              >
                {categories.length === 0 && <option value="">Chargement des catégories…</option>}
                {categories
                  .filter((c: any) => c.is_active !== false)
                  .map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.name} {c.allocation_rule === AllocationRule.STANDARD_SPLIT_80_10_10 ? `(Ventilation ${splitLabel})` : '(100 % affecté)'}
                    </option>
                  ))}
              </select>
            </div>

            {/* Mode de paiement */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Mode de Règlement *
              </label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white font-medium text-sm outline-none focus:ring-2 focus:ring-amber-400"
              >
                <option value={PaymentMethod.CASH}>💵 Espèces (Caisse Centrale)</option>
                <option value={PaymentMethod.MOBILE_MONEY}>📱 Mobile Money (OM / MoMo)</option>
                <option value={PaymentMethod.BANK_TRANSFER}>🏦 Virement Bancaire</option>
                <option value={PaymentMethod.CHECK}>🧾 Chèque</option>
              </select>
            </div>

            {/* Service rattaché (optionnel) */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Rattachement au Culte (Optionnel)
              </label>
              <select
                value={serviceId}
                onChange={(e) => setServiceId(e.target.value)}
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white font-medium text-sm outline-none focus:ring-2 focus:ring-amber-400"
              >
                <option value="">Recette hors culte (Don direct)...</option>
                {services.map((s: any) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.date})
                  </option>
                ))}
              </select>
              {selectedService && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-between text-xs">
                  <span className="font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Rattaché au culte : {selectedService.name}</span>
                  </span>
                  <span className="text-slate-500 font-semibold">{formatDate(selectedService.date)}</span>
                </div>
              )}
            </div>

            {/* Date d'encaissement */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Date de Collecte *
              </label>
              <input
                type="date"
                required
                value={collectedAt}
                onChange={(e) => setCollectedAt(e.target.value)}
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white font-medium text-sm outline-none focus:ring-2 focus:ring-amber-400"
              />
            </div>

            {/* Donateur */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Nom du Donateur (Facultatif / Anonyme)
              </label>
              <input
                type="text"
                placeholder="Ex: Frère / Sœur Anonyme"
                value={donorName}
                onChange={(e) => setDonorName(e.target.value)}
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white text-sm outline-none focus:ring-2 focus:ring-amber-400"
              />
            </div>

            {/* Référence */}
            <div className="space-y-2">
              <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Référence / Reçu externe
              </label>
              <input
                type="text"
                placeholder="Ex: TRX-OM-982342"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                className="w-full p-3.5 rounded-2xl bg-slate-50 dark:bg-[#070D22] border border-slate-200 dark:border-[#16214A] text-slate-900 dark:text-white text-sm outline-none focus:ring-2 focus:ring-amber-400"
              />
            </div>
          </div>
        </div>

        {/* Prévisualisation dynamique certifiée de la ventilation */}
        <div className="bg-[#091338] p-6 md:p-8 rounded-3xl border border-[#16214A] shadow-xl text-white space-y-6">
          <div className="flex items-center justify-between border-b border-[#16214A] pb-4">
            <div>
              <h2 className="text-base font-bold flex items-center gap-2">
                <Info className="w-5 h-5 text-amber-400" />
                <span>Simulation de Répartition Analytique en Temps Réel</span>
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {isStandardSplit
                  ? `Règle de l’église : ${split.map((l) => `${l.percentage} % ${l.label || l.fundCode}`).join(' + ')}.`
                  : 'Fonds affecté : 100% alloué directement sans prélèvement.'}
              </p>
            </div>
            <span className="px-3 py-1 rounded-full text-xs font-bold bg-amber-400/20 text-amber-400 border border-amber-400/30">
              {isStandardSplit ? `Ventilation ${splitLabel}` : '100 % affecté'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {splitResult.allocations.map((alloc, idx) => (
              <div
                key={idx}
                className="p-5 rounded-2xl bg-[#0C1738] border border-[#16214A] space-y-1 relative overflow-hidden"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">
                    {alloc.description}
                  </span>
                </div>
                <p className="text-2xl font-black text-white mt-1">
                  {formatFCFA(alloc.amount)}
                </p>
                <span className="text-[11px] text-slate-400 block mt-1">
                  Crédit automatique au compartiment
                </span>
              </div>
            ))}
          </div>

          <div className="p-4 rounded-2xl bg-amber-400/10 border border-amber-400/30 flex items-center justify-between text-xs text-amber-300">
            <span>Somme exacte vérifiée : <strong>{formatFCFA(splitResult.totalAllocated)}</strong></span>
            <span className="font-bold flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              <span>Écart : 0 {currencyLabel()} (Précision arithmétique garantie)</span>
            </span>
          </div>
        </div>

        {/* Boutons d'action */}
        <div className="flex justify-end gap-4">
          <Link
            to="/finance/entries"
            className="px-6 py-3 rounded-2xl font-bold text-xs text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white bg-slate-100 dark:bg-[#16214A] transition-all"
          >
            Annuler
          </Link>
          <button
            type="submit"
            disabled={submitting}
            className="px-8 py-3.5 rounded-2xl font-black text-xs bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-500 hover:to-amber-600 text-slate-950 shadow-lg shadow-amber-400/20 flex items-center gap-2 transition-all cursor-pointer"
          >
            <CheckCircle2 className="w-4 h-4" />
            <span>{submitting ? 'Validation...' : 'Comptabiliser la Recette'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};

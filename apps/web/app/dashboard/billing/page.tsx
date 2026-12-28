'use client';

import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Check,
  FileImage,
  FileSpreadsheet,
  Plus,
  Receipt,
  Search,
  Shield,
  Wallet,
  X,
} from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import {
  HabitatDrawer,
  HabitatTabs,
  HabitatToast,
  ModuleHero,
  SearchableSelect,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { useDashboard } from '../../../lib/dashboard-context';
import {
  currentMonthInZone,
  formatDateInZone,
  formatDateTimeInZone,
  formatMonthKey,
  todayInZone,
  zonedTimeToUtcIso,
} from '../../../lib/zoned-time';

interface PaymentProofRow {
  id: string;
  unitId: string;
  reservationId?: string | null;
  bank: string;
  amountCents: number;
  reference: string;
  status: string;
  transferDate: string;
  rejectionReason?: string | null;
  hasFile?: boolean;
  fileMimeType?: string | null;
  /** WS2: review aids computed by the API. */
  submittedByMe?: boolean;
  isPossibleDuplicate?: boolean;
  reviewFlags?: string[];
  paymentAnomaly?: string | null;
  overSla?: boolean;
  waitingMinutes?: number;
}

const FLAG_LABELS: Record<string, string> = {
  POSSIBLE_DUPLICATE: 'Posible duplicado',
  RECIPIENT_MISMATCH: 'Destinatario no coincide con las cuentas del edificio',
  RECIPIENT_UNVERIFIED: 'No se pudo leer el destinatario',
};
const ANOMALY_LABELS: Record<string, string> = {
  RESERVATION_EXPIRED: 'Pago aprobado sobre una reserva EXPIRADA: el dinero quedó registrado como saldo a favor; contáctalo con el residente.',
  RESERVATION_CANCELLED: 'Pago aprobado sobre una reserva CANCELADA: el dinero quedó registrado como saldo a favor; revisa la devolución.',
};

interface UnitOption {
  id: string;
  number: string;
}

interface LedgerEntryRow {
  id: string;
  type: string;
  amountCents: number;
  description: string;
  reference?: string | null;
  dueDate?: string | null;
  createdAt: string;
}

interface DepositMovementRow {
  id: string;
  type: 'DEPOSIT' | 'DEDUCTION' | 'REFUND';
  amountCents: number;
  reason: string;
  createdAt: string;
}

interface UnitStatementDto {
  unitId: string;
  balanceCents: number;
  arrearsMonths: number;
  depositBalanceCents: number;
  depositRequiredCents: number;
  entries: LedgerEntryRow[];
  depositMovements: DepositMovementRow[];
}

const ENTRY_TYPE_LABELS: Record<string, string> = {
  MONTHLY_FEE: 'Alícuota mensual',
  CLEANING: 'Limpieza',
  EXTRA_GUEST: 'Invitado extra',
  PARKING_OVERTIME: 'Exceso parqueadero',
  DAMAGE: 'Daño / reparación',
  PAYMENT: 'Pago recibido',
  ADJUSTMENT: 'Ajuste manual',
  RENTAL_FEE: 'Uso de área',
  CANCELLATION_FEE: 'Cancelación tardía',
};

const DEPOSIT_TYPE_LABELS: Record<'DEPOSIT' | 'DEDUCTION' | 'REFUND', string> = {
  DEPOSIT: 'Depósito recibido',
  DEDUCTION: 'Descuento por daño',
  REFUND: 'Devolución de garantía',
};

type BillingTab = 'proofs' | 'statements' | 'deposits';

export default function BillingPage() {
  const { me, tenantId, tenantTimezone, apiFetch, apiFetchBlob } = useDashboard();
  const [tab, setTab] = useState<BillingTab>('proofs');
  const [proofs, setProofs] = useState<PaymentProofRow[]>([]);
  const [units, setUnits] = useState<UnitOption[]>([]);
  const [selected, setSelected] = useState<PaymentProofRow | null>(null);
  const [proofFile, setProofFile] = useState<{ mimeType: string; dataUrl: string } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  const [proofFilter, setProofFilter] = useState<'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED'>('ALL');
  const [proofSearch, setProofSearch] = useState('');

  const [statementUnitId, setStatementUnitId] = useState('');
  const [statement, setStatement] = useState<UnitStatementDto | null>(null);
  const [loadingStatement, setLoadingStatement] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [rejectDrawerId, setRejectDrawerId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [ledgerDrawerOpen, setLedgerDrawerOpen] = useState(false);
  const [depositDrawerOpen, setDepositDrawerOpen] = useState(false);
  const [feesDialogOpen, setFeesDialogOpen] = useState(false);
  const [feesMonth, setFeesMonth] = useState('');
  const [voidMonth, setVoidMonth] = useState('');
  const [voidReason, setVoidReason] = useState('');

  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Proof submission form
  const [unitId, setUnitId] = useState('');
  const [bank, setBank] = useState('');
  const [amountUsd, setAmountUsd] = useState('');
  const [reference, setReference] = useState('');
  const [transferDate, setTransferDate] = useState(() => todayInZone(tenantTimezone));
  const [uploadFileName, setUploadFileName] = useState('');
  const [uploadFileBase64, setUploadFileBase64] = useState('');
  const [uploadFileMime, setUploadFileMime] = useState('');

  // Manual ledger form
  const [ledType, setLedType] = useState<'PAYMENT' | 'DAMAGE' | 'ADJUSTMENT' | 'EXTRA_GUEST' | 'CLEANING'>(
    me.role === 'SUPERADMIN' || me.role === 'ACCOUNTANT' ? 'PAYMENT' : 'DAMAGE',
  );
  const [ledAmountUsd, setLedAmountUsd] = useState('');
  const [ledAdjSign, setLedAdjSign] = useState<'CHARGE' | 'CREDIT'>('CREDIT');
  const [ledDesc, setLedDesc] = useState('');
  const [ledRef, setLedRef] = useState('');

  // Deposit movement form
  const [depType, setDepType] = useState<'DEPOSIT' | 'DEDUCTION' | 'REFUND'>('DEPOSIT');
  const [depAmountUsd, setDepAmountUsd] = useState('');
  const [depReason, setDepReason] = useState('');

  const isAccountant = me.role === 'SUPERADMIN' || me.role === 'ACCOUNTANT';
  const canManageDeposits = me.role === 'SUPERADMIN' || me.role === 'ADMIN';

  const loadData = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [u, p] = await Promise.all([
        apiFetch<UnitOption[]>('/cadastre/units'),
        apiFetch<PaymentProofRow[]>('/billing/payment-proofs'),
      ]);
      setUnits(u);
      setUnitId((prev) => prev || u[0]?.id || '');
      setStatementUnitId((prev) => prev || u[0]?.id || '');
      setProofs(p);
      setSelected((prev) => (prev ? p.find((x) => x.id === prev.id) ?? null : p[0] ?? null));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'No se pudo cargar la información de finanzas.');
    }
  }, [apiFetch, tenantId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const loadStatement = useCallback(
    async (targetUnitId: string) => {
      if (!tenantId || !targetUnitId) return;
      setLoadingStatement(true);
      try {
        const res = await apiFetch<UnitStatementDto>(`/billing/units/${targetUnitId}/statement`);
        setStatement(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'No se pudo cargar el estado de cuenta.');
      } finally {
        setLoadingStatement(false);
      }
    },
    [apiFetch, tenantId],
  );

  useEffect(() => {
    if ((tab === 'statements' || tab === 'deposits') && statementUnitId) {
      void loadStatement(statementUnitId);
    }
  }, [tab, statementUnitId, loadStatement]);

  useEffect(() => {
    let active = true;
    setProofFile(null);
    if (!selected?.id || !selected.hasFile) return;
    setLoadingFile(true);
    let objectUrl: string | null = null;
    // F6: the API serves raw bytes; the browser gets an object URL, not a base64 JSON payload.
    apiFetchBlob(`/billing/payment-proofs/${selected.id}/file`)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) setProofFile({ mimeType: blob.type || selected.fileMimeType || 'application/octet-stream', dataUrl: objectUrl });
      })
      .catch(() => {
        if (active) setProofFile(null);
      })
      .finally(() => {
        if (active) setLoadingFile(false);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.hasFile, apiFetchBlob]);

  async function runAction(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo completar la operación.');
    } finally {
      setBusy(null);
    }
  }

  function handleProofFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) {
      setUploadFileName('');
      setUploadFileBase64('');
      setUploadFileMime('');
      return;
    }
    setUploadFileName(file.name);
    setUploadFileMime(file.type || 'image/jpeg');
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] ?? '' : result;
      setUploadFileBase64(base64);
    };
    reader.readAsDataURL(file);
  }

  async function handleSubmitProof(e: FormEvent) {
    e.preventDefault();
    await runAction('proof', async () => {
      const res = await apiFetch<{ possibleDuplicate: boolean }>('/billing/payment-proofs', {
        method: 'POST',
        body: {
          unitId,
          fileKey: uploadFileName ? `manual/${reference}-${uploadFileName}` : `manual/${reference}.pdf`,
          bank,
          amountCents: Math.round(Number(amountUsd) * 100),
          transferDate: zonedTimeToUtcIso(transferDate, '12:00', tenantTimezone),
          reference,
          ...(uploadFileBase64 ? { fileBase64: uploadFileBase64, fileMimeType: uploadFileMime } : {}),
        },
      });
      setReference('');
      setAmountUsd('');
      setUploadFileName('');
      setUploadFileBase64('');
      setUploadFileMime('');
      setDrawerOpen(false);
      setToast(
        res.possibleDuplicate
          ? 'Comprobante cargado (ADVERTENCIA: posible duplicado detectado).'
          : 'Comprobante enviado a la bandeja contable.',
      );
      await loadData();
    });
  }

  async function handleApprove(proof: PaymentProofRow) {
    const body: { confirmDuplicate?: boolean; overrideReason?: string } = {};
    // F3: a possible duplicate needs an explicit confirmation.
    if (proof.isPossibleDuplicate) {
      const confirmed = window.confirm(
        'Este comprobante parece duplicado de otro ya registrado (misma referencia, monto y fecha). ¿Confirmas que es un pago distinto y quieres aprobarlo?',
      );
      if (!confirmed) return;
      body.confirmDuplicate = true;
    }
    // F2: only a SuperAdmin can approve their own proof, with an audited reason.
    if (proof.submittedByMe) {
      if (me.role !== 'SUPERADMIN') {
        setError('No puedes aprobar un comprobante que tú registraste. Pide a otra persona que lo revise.');
        return;
      }
      const reason = window.prompt('Registraste este comprobante. Indica el motivo para aprobarlo tú mismo (mínimo 10 caracteres):');
      if (!reason || reason.trim().length < 10) {
        setError('Se necesita un motivo de al menos 10 caracteres para aprobar tu propio comprobante.');
        return;
      }
      body.overrideReason = reason.trim();
    }
    await runAction('review', async () => {
      const res = await apiFetch<{ receipt: { receiptCode: string }; anomaly?: string | null }>(
        `/billing/payment-proofs/${proof.id}/approve`,
        { method: 'POST', body },
      );
      setToast(
        res.anomaly
          ? `Pago registrado (${res.receipt.receiptCode}) pero la reserva ya no estaba vigente: revisa el caso.`
          : `Pago aprobado. Comprobante emitido: ${res.receipt.receiptCode}`,
      );
      await loadData();
      if (statementUnitId) void loadStatement(statementUnitId);
    });
  }

  async function handleRejectSubmit(e: FormEvent) {
    e.preventDefault();
    if (!rejectDrawerId || !rejectReason.trim()) return;
    await runAction('review', async () => {
      await apiFetch(`/billing/payment-proofs/${rejectDrawerId}/reject`, {
        method: 'POST',
        body: { reason: rejectReason.trim() },
      });
      setRejectDrawerId(null);
      setRejectReason('');
      setToast('Comprobante rechazado.');
      await loadData();
    });
  }

  async function handleAddLedgerEntry(e: FormEvent) {
    e.preventDefault();
    if (!statementUnitId) return;
    const rawCents = Math.round(Math.abs(Number(ledAmountUsd)) * 100);
    if (!rawCents) {
      setError('Ingresa un monto mayor a 0.');
      return;
    }
    const signedCents =
      ledType === 'PAYMENT'
        ? -rawCents
        : ledType === 'ADJUSTMENT' && ledAdjSign === 'CREDIT'
          ? -rawCents
          : rawCents;

    await runAction('ledger', async () => {
      await apiFetch('/billing/ledger-entries', {
        method: 'POST',
        body: {
          unitId: statementUnitId,
          type: ledType,
          amountCents: signedCents,
          description: ledDesc.trim(),
          ...(ledRef.trim() ? { reference: ledRef.trim() } : {}),
        },
      });
      setLedgerDrawerOpen(false);
      setLedAmountUsd('');
      setLedDesc('');
      setLedRef('');
      setToast('Movimiento registrado en el estado de cuenta.');
      await loadStatement(statementUnitId);
    });
  }

  async function handleRecordDeposit(e: FormEvent) {
    e.preventDefault();
    if (!statementUnitId) return;
    await runAction('deposit', async () => {
      await apiFetch('/billing/deposits/movements', {
        method: 'POST',
        body: {
          unitId: statementUnitId,
          type: depType,
          amountCents: Math.round(Number(depAmountUsd) * 100),
          reason: depReason.trim(),
        },
      });
      setDepositDrawerOpen(false);
      setDepAmountUsd('');
      setDepReason('');
      setToast('Movimiento de garantía registrado.');
      await loadStatement(statementUnitId);
    });
  }

  const buildingMonth = currentMonthInZone(tenantTimezone);
  const monthOptions = [-1, 1].map((delta) => {
    const [y, m] = buildingMonth.split('-').map(Number);
    const idx = (y ?? 0) * 12 + ((m ?? 1) - 1) + delta;
    return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
  });

  async function handleGenerateFees(e: FormEvent) {
    e.preventDefault();
    await runAction('fees', async () => {
      const res = await apiFetch<{ billingMonth: string; dueDate: string; created: number }>(
        '/billing/monthly-fees/generate',
        { method: 'POST', body: feesMonth ? { billingMonth: feesMonth } : {} },
      );
      setFeesDialogOpen(false);
      setFeesMonth('');
      setToast(
        `Alícuotas ${formatMonthKey(res.billingMonth, 'long')}: ${res.created} cargos generados (vencen el ${formatDateInZone(res.dueDate, tenantTimezone)}).`,
      );
      if (statementUnitId) void loadStatement(statementUnitId);
    });
  }

  async function handleVoidFees(e: FormEvent) {
    e.preventDefault();
    const month = voidMonth || buildingMonth;
    if (!window.confirm(`Se emitirá una nota de crédito por todas las alícuotas de ${formatMonthKey(month, 'long')}. ¿Continuar?`)) return;
    await runAction('void-fees', async () => {
      const res = await apiFetch<{ voided: number }>('/billing/monthly-fees/void', {
        method: 'POST',
        body: { billingMonth: month, reason: voidReason.trim() },
      });
      setVoidReason('');
      setFeesDialogOpen(false);
      setToast(`Corrida de ${formatMonthKey(month, 'long')} anulada: ${res.voided} notas de crédito emitidas.`);
      if (statementUnitId) void loadStatement(statementUnitId);
    });
  }

  const unitLabel = (id: string) => {
    const found = units.find((u) => u.id === id);
    return found ? `Depto. ${found.number}` : id.slice(0, 8);
  };

  const pendingProofs = proofs.filter((p) => p.status === 'PENDING').length;
  const approvedTotalCents = proofs
    .filter((p) => p.status === 'APPROVED')
    .reduce((sum, p) => sum + p.amountCents, 0);

  const filteredProofs = proofs.filter((p) => {
    if (proofFilter !== 'ALL' && p.status !== proofFilter) return false;
    const q = proofSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      unitLabel(p.unitId).toLowerCase().includes(q) ||
      p.bank.toLowerCase().includes(q) ||
      p.reference.toLowerCase().includes(q)
    );
  });

  const proofsPager = usePagination(filteredProofs, {
    resetKey: `${proofFilter}|${proofSearch}|${tenantId ?? ''}`,
  });
  const statementEntriesPager = usePagination(statement?.entries ?? [], {
    resetKey: `${statementUnitId}|${tenantId ?? ''}`,
  });
  const depositMovementsPager = usePagination(statement?.depositMovements ?? [], {
    resetKey: `${statementUnitId}|${tenantId ?? ''}`,
  });

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="TESORERÍA Y RECAUDACIÓN"
        title="Finanzas y bandeja contable"
        description="Revisa comprobantes con su imagen adjunta, consulta estados de cuenta por unidad, gestiona garantías y genera alícuotas."
        icon={Receipt}
        actions={
          <>
            <button type="button" className="h-btn-outline" onClick={() => setFeesDialogOpen(true)}>
              <FileSpreadsheet size={14} /> Generar alícuotas del mes
            </button>
            <button type="button" className="h-btn-dark" onClick={() => setDrawerOpen(true)}>
              <Plus size={15} /> Cargar comprobante
            </button>
          </>
        }
      />

      <HabitatTabs
        active={tab}
        onChange={setTab}
        items={[
          { key: 'proofs', label: `Comprobantes (${proofs.length})` },
          { key: 'statements', label: 'Estados de cuenta' },
          { key: 'deposits', label: 'Garantías' },
        ]}
      />

      {toast && <HabitatToast type="ok" text={toast} onClose={() => setToast(null)} />}
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
      {loadError && (
        <div className="h-notice h-notice-err" role="alert">
          <span>{loadError}</span>
          <button type="button" className="h-btn-outline" onClick={() => void loadData()}>
            Reintentar
          </button>
        </div>
      )}

      {tab === 'proofs' && (
        <>
          <div className="h-kpi-strip">
            <article className="h-kpi-card">
              <span>Comprobantes por revisar</span>
              <strong>{String(pendingProofs).padStart(2, '0')}</strong>
              <small>pendientes de aprobación</small>
            </article>
            <article className="h-kpi-card">
              <span>Total aprobado</span>
              <strong>
                <Money cents={approvedTotalCents} />
              </strong>
              <small>en comprobantes validados</small>
            </article>
            <article className="h-kpi-card">
              <span>Total recibidos</span>
              <strong>{proofs.length}</strong>
              <small>histórico en bandeja</small>
            </article>
          </div>

          <div
            className="h-panel"
            style={{
              display: 'flex',
              gap: '10px',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px' }}>
              <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
              <input
                type="search"
                aria-label="Buscar comprobantes"
                placeholder="Buscar por depto., banco o referencia..."
                value={proofSearch}
                onChange={(e) => setProofSearch(e.target.value)}
                className="h-input"
                style={{ maxWidth: '340px' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {(
                [
                  { k: 'ALL', label: 'Todos' },
                  { k: 'PENDING', label: 'Pendientes' },
                  { k: 'APPROVED', label: 'Aprobados' },
                  { k: 'REJECTED', label: 'Rechazados' },
                ] as const
              ).map((f) => (
                <button
                  key={f.k}
                  type="button"
                  className={proofFilter === f.k ? 'h-btn-dark h-btn-sm' : 'h-btn-outline h-btn-sm'}
                  onClick={() => setProofFilter(f.k)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '16px', alignItems: 'start' }}>
            <div className="h-table-wrap">
              {filteredProofs.length === 0 ? (
                <p style={{ padding: '22px', margin: 0, color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
                  No hay comprobantes que coincidan con el filtro.
                </p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Unidad</th>
                      <th>Banco / Ref.</th>
                      <th>Monto</th>
                      <th>Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {proofsPager.items.map((p) => (
                      <tr
                        key={p.id}
                        onClick={() => setSelected(p)}
                        style={{
                          cursor: 'pointer',
                          backgroundColor: selected?.id === p.id ? '#f6eee5' : undefined,
                        }}
                      >
                        <td style={{ fontWeight: 600 }}>{unitLabel(p.unitId)}</td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span>{p.bank}</span>
                            {(p.isPossibleDuplicate || (p.reviewFlags ?? []).some((f) => f.startsWith('RECIPIENT_'))) && p.status === 'PENDING' && (
                              <span title="Requiere revisión: duplicado o destinatario dudoso" style={{ color: '#b7544d' }}>
                                <Shield size={13} />
                              </span>
                            )}
                            {p.overSla && (
                              <span title={`Esperando revisión hace ${Math.floor((p.waitingMinutes ?? 0) / 60)} h`} style={{ color: '#b7544d', fontSize: '11px', fontWeight: 700 }}>
                                SLA
                              </span>
                            )}
                            {p.paymentAnomaly && (
                              <span title="Pago sobre reserva no vigente" style={{ color: '#b7544d', fontSize: '11px', fontWeight: 700 }}>
                                !
                              </span>
                            )}
                            {p.hasFile && (
                              <span title="Tiene archivo adjunto" style={{ color: 'var(--primary)' }}>
                                <FileImage size={13} />
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '11.5px', fontFamily: 'monospace', color: 'var(--muted-foreground)' }}>
                            {p.reference}
                          </div>
                        </td>
                        <td>
                          <Money cents={p.amountCents} />
                        </td>
                        <td>
                          <StatusBadge status={p.status === 'PENDING' ? 'IN_REVIEW' : p.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <TablePagination {...proofsPager.props} itemLabel="comprobantes" />
            </div>

            <div className="h-panel">
              {selected ? (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                    <h2 style={{ margin: 0, fontSize: '16px' }}>Detalle del comprobante</h2>
                    <StatusBadge status={selected.status === 'PENDING' ? 'IN_REVIEW' : selected.status} />
                  </div>
                  <dl style={{ display: 'grid', gap: '10px', fontSize: '13.5px', margin: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #f0eee9', paddingBottom: '8px' }}>
                      <dt style={{ color: 'var(--muted-foreground)' }}>Unidad</dt>
                      <dd style={{ margin: 0, fontWeight: 600 }}>{unitLabel(selected.unitId)}</dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #f0eee9', paddingBottom: '8px' }}>
                      <dt style={{ color: 'var(--muted-foreground)' }}>Banco</dt>
                      <dd style={{ margin: 0 }}>{selected.bank}</dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #f0eee9', paddingBottom: '8px' }}>
                      <dt style={{ color: 'var(--muted-foreground)' }}>Referencia</dt>
                      <dd style={{ margin: 0, fontFamily: 'monospace' }}>{selected.reference}</dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid #f0eee9', paddingBottom: '8px' }}>
                      <dt style={{ color: 'var(--muted-foreground)' }}>Monto</dt>
                      <dd style={{ margin: 0, fontWeight: 700, fontSize: '16px' }}>
                        <Money cents={selected.amountCents} />
                      </dd>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <dt style={{ color: 'var(--muted-foreground)' }}>Fecha transferencia</dt>
                      <dd style={{ margin: 0 }}>{formatDateInZone(selected.transferDate, tenantTimezone)}</dd>
                    </div>
                    {selected.status === 'PENDING' && (selected.reviewFlags ?? []).length > 0 && (
                      <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#fdf3e1', color: '#8a5a12', fontSize: '12.5px' }}>
                        <strong>Revisar antes de aprobar:</strong>
                        <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
                          {(selected.reviewFlags ?? []).map((f) => (
                            <li key={f}>{FLAG_LABELS[f] ?? f}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {selected.paymentAnomaly && (
                      <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#fae9e6', color: '#b7544d', fontSize: '12.5px' }}>
                        {ANOMALY_LABELS[selected.paymentAnomaly] ?? selected.paymentAnomaly}
                      </div>
                    )}
                    {selected.rejectionReason && (
                      <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#fae9e6', color: '#b7544d', fontSize: '12.5px' }}>
                        <strong>Motivo rechazo:</strong> {selected.rejectionReason}
                      </div>
                    )}
                  </dl>

                  {/* Visual preview of the uploaded receipt image / PDF */}
                  <div style={{ marginTop: '16px', paddingTop: '14px', borderTop: '1px solid var(--border)' }}>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--muted-foreground)', marginBottom: '8px' }}>
                      Respaldo adjunto
                    </div>
                    {loadingFile ? (
                      <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted-foreground)' }}>Cargando imagen…</p>
                    ) : proofFile ? (
                      proofFile.mimeType.startsWith('image/') ? (
                        <a href={proofFile.dataUrl} target="_blank" rel="noopener noreferrer" title="Abrir en tamaño completo">
                          <img
                            src={proofFile.dataUrl}
                            alt={`Comprobante ${selected.reference}`}
                            style={{
                              width: '100%',
                              maxHeight: '340px',
                              objectFit: 'contain',
                              borderRadius: '10px',
                              border: '1px solid var(--border)',
                              background: '#faf8f5',
                            }}
                          />
                        </a>
                      ) : (
                        <a
                          href={proofFile.dataUrl}
                          download={`comprobante-${selected.reference}.pdf`}
                          className="h-btn-outline h-btn-sm"
                        >
                          Descargar comprobante PDF
                        </a>
                      )
                    ) : (
                      <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                        Sin imagen adjunta (registro manual).
                      </p>
                    )}
                  </div>

                  {selected.status === 'PENDING' && isAccountant && (
                    <div style={{ display: 'flex', gap: '10px', marginTop: '20px' }}>
                      <button
                        type="button"
                        className="h-btn-success"
                        style={{ flex: 1 }}
                        disabled={busy !== null}
                        onClick={() => void handleApprove(selected)}
                      >
                        <Check size={15} /> Aprobar pago
                      </button>
                      <button
                        type="button"
                        className="h-btn-danger"
                        style={{ flex: 1 }}
                        disabled={busy !== null}
                        onClick={() => {
                          setRejectReason('');
                          setRejectDrawerId(selected.id);
                        }}
                      >
                        <X size={15} /> Rechazar
                      </button>
                    </div>
                  )}
                  {selected.status === 'PENDING' && !isAccountant && (
                    <p style={{ margin: '14px 0 0', fontSize: '12px', color: 'var(--muted-foreground)' }}>
                      La aprobación final corresponde al rol <strong>Contador</strong> o <strong>SuperAdmin</strong>.
                    </p>
                  )}
                </>
              ) : (
                <p style={{ color: 'var(--muted-foreground)', margin: 0, fontSize: '13.5px' }}>
                  Selecciona un comprobante de la lista para revisar.
                </p>
              )}
            </div>
          </div>
        </>
      )}

      {(tab === 'statements' || tab === 'deposits') && (
        <div style={{ display: 'grid', gap: '16px' }}>
          <div
            className="h-panel"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-end',
              gap: '14px',
              flexWrap: 'wrap',
              padding: '16px 20px',
            }}
          >
            <label className="h-field" style={{ minWidth: '240px', maxWidth: '340px', flex: '1 1 240px' }}>
              Departamento a consultar
              <SearchableSelect
                value={statementUnitId}
                onChange={setStatementUnitId}
                searchPlaceholder="Buscar depto..."
                options={units.map((u) => ({
                  value: u.id,
                  label: `Depto. ${u.number}`,
                  keywords: u.number,
                }))}
              />
            </label>
            {tab === 'statements' ? (
              <button
                type="button"
                className="h-btn-dark"
                disabled={!statementUnitId}
                onClick={() => setLedgerDrawerOpen(true)}
              >
                <Wallet size={14} /> Registrar cargo / pago manual
              </button>
            ) : (
              canManageDeposits && (
                <button
                  type="button"
                  className="h-btn-dark"
                  disabled={!statementUnitId}
                  onClick={() => setDepositDrawerOpen(true)}
                >
                  <Shield size={14} /> Registrar movimiento de garantía
                </button>
              )
            )}
          </div>

          {loadingStatement ? (
            <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
              Cargando movimientos de {unitLabel(statementUnitId)}…
            </div>
          ) : statement ? (
            <>
              <div className="h-kpi-strip">
                <article className="h-kpi-card">
                  <span>Saldo de la unidad</span>
                  <strong style={{ color: statement.balanceCents > 0 ? '#b7544d' : '#2e6f40' }}>
                    <Money cents={statement.balanceCents} />
                  </strong>
                  <small>{statement.balanceCents > 0 ? 'pendiente por pagar' : 'al día / saldo a favor'}</small>
                </article>
                <article className="h-kpi-card">
                  <span>Alícuotas en mora</span>
                  <strong>{statement.arrearsMonths}</strong>
                  <small>{statement.arrearsMonths === 1 ? 'mes vencido' : 'meses vencidos'}</small>
                </article>
                <article className="h-kpi-card">
                  <span>Garantía disponible</span>
                  <strong>
                    <Money cents={statement.depositBalanceCents} />
                  </strong>
                  <small>
                    requerida: <Money cents={statement.depositRequiredCents} />
                  </small>
                </article>
              </div>

              {tab === 'statements' ? (
                <div className="h-table-wrap">
                  {statement.entries.length === 0 ? (
                    <p style={{ padding: '22px', margin: 0, color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
                      Sin movimientos registrados para {unitLabel(statementUnitId)}.
                    </p>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Fecha</th>
                          <th>Tipo</th>
                          <th>Concepto</th>
                          <th>Vencimiento</th>
                          <th style={{ textAlign: 'right' }}>Monto</th>
                        </tr>
                      </thead>
                      <tbody>
                        {statementEntriesPager.items.map((e) => (
                          <tr key={e.id}>
                            <td style={{ whiteSpace: 'nowrap', fontSize: '12.5px' }}>
                              {formatDateTimeInZone(e.createdAt, tenantTimezone)}
                            </td>
                            <td>{ENTRY_TYPE_LABELS[e.type] ?? e.type}</td>
                            <td>
                              <div>{e.description}</div>
                              {e.reference && (
                                <div style={{ fontSize: '11px', fontFamily: 'monospace', color: 'var(--muted-foreground)' }}>
                                  {e.reference}
                                </div>
                              )}
                            </td>
                            <td style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                              {e.dueDate ? formatDateInZone(e.dueDate, tenantTimezone) : '—'}
                            </td>
                            <td
                              style={{
                                textAlign: 'right',
                                fontWeight: 600,
                                color: e.amountCents < 0 ? '#2e6f40' : 'var(--foreground)',
                              }}
                            >
                              {e.amountCents < 0 ? '−' : '+'}
                              <Money cents={Math.abs(e.amountCents)} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <TablePagination {...statementEntriesPager.props} itemLabel="movimientos" />
                </div>
              ) : (
                <div className="h-table-wrap">
                  {statement.depositMovements.length === 0 ? (
                    <p style={{ padding: '22px', margin: 0, color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
                      Sin movimientos de garantía registrados para {unitLabel(statementUnitId)}.
                    </p>
                  ) : (
                    <table>
                      <thead>
                        <tr>
                          <th>Fecha</th>
                          <th>Tipo</th>
                          <th>Motivo</th>
                          <th style={{ textAlign: 'right' }}>Monto</th>
                        </tr>
                      </thead>
                      <tbody>
                        {depositMovementsPager.items.map((m) => (
                          <tr key={m.id}>
                            <td style={{ whiteSpace: 'nowrap', fontSize: '12.5px' }}>
                              {formatDateTimeInZone(m.createdAt, tenantTimezone)}
                            </td>
                            <td style={{ fontWeight: 600 }}>{DEPOSIT_TYPE_LABELS[m.type]}</td>
                            <td>{m.reason}</td>
                            <td
                              style={{
                                textAlign: 'right',
                                fontWeight: 600,
                                color: m.type === 'DEPOSIT' ? '#2e6f40' : '#b7544d',
                              }}
                            >
                              {m.type === 'DEPOSIT' ? '+' : '−'}
                              <Money cents={m.amountCents} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <TablePagination {...depositMovementsPager.props} itemLabel="movimientos" />
                </div>
              )}
            </>
          ) : null}
        </div>
      )}

      <HabitatDrawer
        open={drawerOpen}
        title="Registrar comprobante"
        subtitle="Carga manual de transferencia recibida en administración para validación contable."
        onClose={() => setDrawerOpen(false)}
        width={450}
      >
        <form onSubmit={handleSubmitProof} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Unidad
            <SearchableSelect
              value={unitId}
              onChange={setUnitId}
              searchPlaceholder="Buscar unidad..."
              options={units.map((u) => ({
                value: u.id,
                label: `Depto. ${u.number}`,
                keywords: u.number,
              }))}
            />
          </label>
          <label className="h-field">
            Banco
            <input required value={bank} onChange={(e) => setBank(e.target.value)} placeholder="Nombre del banco" className="h-input" />
          </label>
          <label className="h-field">
            Monto (USD)
            <input type="number" step="0.01" min="0.01" required value={amountUsd} onChange={(e) => setAmountUsd(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Número de referencia
            <input required value={reference} onChange={(e) => setReference(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Fecha de transferencia
            <input type="date" required value={transferDate} onChange={(e) => setTransferDate(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Foto o PDF del comprobante (opcional)
            <input type="file" accept="image/*,.pdf" onChange={handleProofFileChange} className="h-input" />
            {uploadFileName && (
              <span style={{ fontSize: '11.5px', color: 'var(--muted-foreground)' }}>Adjunto: {uploadFileName}</span>
            )}
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={busy === 'proof'}>
              {busy === 'proof' ? 'Enviando…' : 'Enviar a bandeja'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={rejectDrawerId !== null}
        title="Rechazar comprobante"
        subtitle="Indica el motivo del rechazo; quedará registrado en la bitácora contable."
        onClose={() => setRejectDrawerId(null)}
        width={420}
      >
        <form onSubmit={handleRejectSubmit} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Motivo del rechazo
            <textarea
              rows={3}
              required
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="ej. El monto no coincide o la transferencia aún no se refleja en la cuenta."
              className="h-input"
            />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setRejectDrawerId(null)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-danger" disabled={busy === 'review' || !rejectReason.trim()}>
              {busy === 'review' ? 'Rechazando…' : 'Confirmar rechazo'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={ledgerDrawerOpen}
        title={`Movimiento manual · ${unitLabel(statementUnitId)}`}
        subtitle="Registra un pago en efectivo/ventanilla, multa por daño o ajuste en la cuenta de la unidad."
        onClose={() => setLedgerDrawerOpen(false)}
        width={440}
      >
        <form onSubmit={handleAddLedgerEntry} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Tipo de movimiento
            <select
              className="h-input"
              value={ledType}
              onChange={(e) => setLedType(e.target.value as typeof ledType)}
            >
              {isAccountant && <option value="PAYMENT">Pago recibido (abono a la cuenta)</option>}
              <option value="DAMAGE">Cargo por daño / reparación</option>
              <option value="EXTRA_GUEST">Cargo por invitado extra</option>
              <option value="CLEANING">Cargo de limpieza</option>
              {isAccountant && <option value="ADJUSTMENT">Ajuste contable (requiere motivo de 10+ caracteres)</option>}
            </select>
          </label>
          {ledType === 'ADJUSTMENT' && (
            <label className="h-field">
              Sentido del ajuste
              <select className="h-input" value={ledAdjSign} onChange={(e) => setLedAdjSign(e.target.value as 'CHARGE' | 'CREDIT')}>
                <option value="CREDIT">Crédito a favor (reduce saldo)</option>
                <option value="CHARGE">Cargo adicional (suma saldo)</option>
              </select>
            </label>
          )}
          <label className="h-field">
            Monto (USD)
            <input type="number" step="0.01" min="0.01" required value={ledAmountUsd} onChange={(e) => setLedAmountUsd(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Descripción / concepto
            <input required value={ledDesc} onChange={(e) => setLedDesc(e.target.value)} placeholder="ej. Abono alícuota diciembre en efectivo" className="h-input" />
          </label>
          <label className="h-field">
            Referencia (opcional)
            <input value={ledRef} onChange={(e) => setLedRef(e.target.value)} placeholder="ej. RECIBO-MANUAL-042" className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setLedgerDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={busy === 'ledger'}>
              {busy === 'ledger' ? 'Guardando…' : 'Registrar movimiento'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={depositDrawerOpen}
        title={`Movimiento de garantía · ${unitLabel(statementUnitId)}`}
        subtitle="Registra depósitos recibidos, descuentos por daños o devoluciones al finalizar el contrato."
        onClose={() => setDepositDrawerOpen(false)}
        width={430}
      >
        <form onSubmit={handleRecordDeposit} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Tipo de movimiento
            <select className="h-input" value={depType} onChange={(e) => setDepType(e.target.value as typeof depType)}>
              <option value="DEPOSIT">Depósito recibido (+)</option>
              <option value="DEDUCTION">Descuento por daño (−)</option>
              <option value="REFUND">Devolución de garantía (−)</option>
            </select>
          </label>
          <label className="h-field">
            Monto (USD)
            <input type="number" step="0.01" min="0.01" required value={depAmountUsd} onChange={(e) => setDepAmountUsd(e.target.value)} className="h-input" />
          </label>
          <label className="h-field">
            Motivo / respaldo
            <textarea rows={3} required value={depReason} onChange={(e) => setDepReason(e.target.value)} placeholder="ej. Transferencia recibida por depósito de garantía inicial." className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setDepositDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={busy === 'deposit'}>
              {busy === 'deposit' ? 'Registrando…' : 'Registrar movimiento'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={feesDialogOpen}
        title="Generar alícuotas"
        subtitle="Crea el cargo mensual de todas las unidades activas. Las unidades que ya tienen la alícuota del mes no se duplican."
        onClose={() => setFeesDialogOpen(false)}
        width={430}
      >
        <form onSubmit={handleGenerateFees} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Mes a facturar
            <select className="h-input" value={feesMonth} onChange={(e) => setFeesMonth(e.target.value)}>
              <option value="">Mes actual del edificio ({formatMonthKey(buildingMonth, 'long')})</option>
              {monthOptions.map((m) => (
                <option key={m} value={m}>
                  {formatMonthKey(m, 'long')}
                </option>
              ))}
            </select>
          </label>
          <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
            La fecha de vencimiento se calcula con el día configurado en Configurador → Finanzas, en la zona horaria del edificio.
          </p>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setFeesDialogOpen(false)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" disabled={busy === 'fees'}>
              {busy === 'fees' ? 'Generando…' : 'Generar alícuotas'}
            </button>
          </div>
        </form>
        {isAccountant && (
          <form onSubmit={handleVoidFees} style={{ display: 'grid', gap: '10px', marginTop: '22px', paddingTop: '16px', borderTop: '1px solid var(--border)' }}>
            <strong style={{ fontSize: '13.5px' }}>Anular una corrida (nota de crédito)</strong>
            <select className="h-input" value={voidMonth} onChange={(e) => setVoidMonth(e.target.value)}>
              <option value="">Mes actual ({formatMonthKey(buildingMonth, 'long')})</option>
              {[buildingMonth, ...monthOptions].filter((m) => m !== buildingMonth).map((m) => (
                <option key={m} value={m}>
                  {formatMonthKey(m, 'long')}
                </option>
              ))}
            </select>
            <input
              className="h-input"
              required
              minLength={10}
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              placeholder="Motivo de la anulación (mínimo 10 caracteres)"
            />
            <button type="submit" className="h-btn-danger" disabled={busy === 'void-fees'}>
              {busy === 'void-fees' ? 'Anulando…' : 'Anular alícuotas del mes'}
            </button>
          </form>
        )}
      </HabitatDrawer>
    </section>
  );
}

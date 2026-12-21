'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Ban, CalendarDays, Check, Pencil, Plus, QrCode, Search, Sparkles, X } from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import {
  HabitatDrawer,
  HabitatToast,
  ModuleHero,
  SearchableSelect,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { QrTicketDrawer } from '../../../components/qr-ticket-drawer';
import { useDashboard } from '../../../lib/dashboard-context';
import {
  addDaysToDateKey,
  formatDateTimeInZone,
  todayInZone,
  utcToZonedInputs,
  zonedTimeToUtcIso,
} from '../../../lib/zoned-time';

interface ReservationRow {
  id: string;
  startsAt: string;
  endsAt: string;
  declaredAttendees: number;
  status: string;
  totalCents: number;
  unit?: { id: string; number: string } | null;
  person?: { id: string; fullName: string; waPhone?: string | null } | null;
  amenities: Array<{ amenity: { id: string; name: string } }>;
  credentials?: Array<{ id: string; employeeNo: string; code: string; syncStatus: string }>;
}

interface AmenityOption {
  id: string;
  name: string;
  mode: string;
}

interface UnitOccupancyOption {
  id: string;
  personId: string;
  role: string;
  validFrom: string;
  validTo: string | null;
  person: {
    id: string;
    fullName: string;
    waPhone: string;
  };
}

interface UnitOption {
  id: string;
  number: string;
  occupancies: UnitOccupancyOption[];
}

const OCCUPANCY_ROLE_LABELS: Record<string, string> = {
  OWNER_RESIDENT: 'Propietario residente',
  OWNER_LANDLORD: 'Propietario arrendador',
  LONG_TERM_TENANT: 'Arrendatario fijo',
  AIRBNB_HOST: 'Anfitrión renta corta',
  AIRBNB_GUEST: 'Huésped renta corta',
};

function getActiveOccupancies(unit: UnitOption | undefined): UnitOccupancyOption[] {
  if (!unit) return [];
  const now = Date.now();
  return unit.occupancies.filter((o) => {
    const from = new Date(o.validFrom).getTime();
    const to = o.validTo ? new Date(o.validTo).getTime() : Infinity;
    return from <= now && now <= to;
  });
}

interface SimulationResult {
  ok: boolean;
  code?: string;
  message?: string;
  totalCents?: number;
  initialStatus?: string;
  charges?: Array<{ description: string; amountCents: number }>;
}

export default function ReservationsPage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const [rows, setRows] = useState<ReservationRow[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'CONFIRMED' | 'PENDING' | 'CANCELLED'>('ALL');
  const [amenities, setAmenities] = useState<AmenityOption[]>([]);
  const [units, setUnits] = useState<UnitOption[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [blockDrawerOpen, setBlockDrawerOpen] = useState(false);
  const [blockAmenityIds, setBlockAmenityIds] = useState<string[]>([]);
  const [blockDate, setBlockDate] = useState(() => addDaysToDateKey(todayInZone(tenantTimezone), 1));
  const [blockStart, setBlockStart] = useState('08:00');
  const [blockEnd, setBlockEnd] = useState('12:00');
  const [blockReason, setBlockReason] = useState('');
  const [cancelTarget, setCancelTarget] = useState<ReservationRow | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelWaiveFee, setCancelWaiveFee] = useState(false);
  const [cancelWaiveReason, setCancelWaiveReason] = useState('');
  const [editingReservationId, setEditingReservationId] = useState<string | null>(null);
  const [ticketReservationId, setTicketReservationId] = useState<string | null>(null);

  const [selectedAmenityIds, setSelectedAmenityIds] = useState<string[]>([]);
  const [unitId, setUnitId] = useState('');
  const [personId, setPersonId] = useState('');
  const [date, setDate] = useState(() => addDaysToDateKey(todayInZone(tenantTimezone), 2));
  const [startTime, setStartTime] = useState('14:00');
  const [endTime, setEndTime] = useState('16:00');
  const [attendees, setAttendees] = useState('4');
  const [simulation, setSimulation] = useState<SimulationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const canManage = me.role === 'SUPERADMIN' || me.role === 'ADMIN';

  const loadData = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [res, am, un] = await Promise.all([
        apiFetch<ReservationRow[]>('/reservations'),
        apiFetch<AmenityOption[]>('/catalog/amenities'),
        apiFetch<UnitOption[]>('/cadastre/units'),
      ]);
      setRows(res);
      setAmenities(am.filter((a) => a.mode !== 'FREE_USE'));
      setUnits(un);
      if (un.length > 0) {
        const firstWithOccupant = un.find((u) => getActiveOccupancies(u).length > 0) ?? un[0]!;
        setUnitId((prev) => {
          if (!prev) {
            const activeOccs = getActiveOccupancies(firstWithOccupant);
            setPersonId(activeOccs[0]?.personId ?? '');
            return firstWithOccupant.id;
          }
          return prev;
        });
      }
      setPageError(null);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudieron cargar las reservas.');
    }
  }, [apiFetch, tenantId]);

  const selectedUnit = units.find((u) => u.id === unitId);
  const activeOccupancies = getActiveOccupancies(selectedUnit);
  const selectedOccupancy = activeOccupancies.find((o) => o.personId === personId);

  function handleUnitChange(nextUnitId: string) {
    setUnitId(nextUnitId);
    setSimulation(null);
    const nextUnit = units.find((u) => u.id === nextUnitId);
    const nextActive = getActiveOccupancies(nextUnit);
    setPersonId(nextActive[0]?.personId ?? '');
  }

  useEffect(() => {
    void loadData();
  }, [loadData]);

  function toggleAmenity(id: string) {
    setSimulation(null);
    setSelectedAmenityIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  function openNewDrawer() {
    setEditingReservationId(null);
    setError(null);
    setSimulation(null);
    setDrawerOpen(true);
  }

  function openEditDrawer(row: ReservationRow) {
    setEditingReservationId(row.id);
    if (row.unit?.id) setUnitId(row.unit.id);
    if (row.person?.id) setPersonId(row.person.id);
    setSelectedAmenityIds(row.amenities.map((a) => a.amenity.id));
    const start = utcToZonedInputs(row.startsAt, tenantTimezone);
    setDate(start.date);
    setStartTime(start.time);
    setEndTime(utcToZonedInputs(row.endsAt, tenantTimezone).time);
    setAttendees(String(row.declaredAttendees));
    setError(null);
    setSimulation(null);
    setDrawerOpen(true);
  }

  function buildPayload() {
    return {
      unitId,
      personId,
      amenityIds: selectedAmenityIds,
      startsAt: zonedTimeToUtcIso(date, startTime, tenantTimezone),
      endsAt: zonedTimeToUtcIso(date, endTime, tenantTimezone),
      declaredAttendees: Number(attendees),
      ...(editingReservationId ? { excludeReservationId: editingReservationId } : {}),
    };
  }

  async function handleSimulate() {
    setError(null);
    try {
      const result = await apiFetch<SimulationResult>('/reservations/simulate', {
        method: 'POST',
        body: buildPayload(),
      });
      setSimulation(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al simular.');
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      if (editingReservationId) {
        const updated = await apiFetch<{ id: string; status: string }>(
          `/reservations/${editingReservationId}`,
          {
            method: 'PATCH',
            body: {
              amenityIds: selectedAmenityIds,
              startsAt: zonedTimeToUtcIso(date, startTime, tenantTimezone),
              endsAt: zonedTimeToUtcIso(date, endTime, tenantTimezone),
              declaredAttendees: Number(attendees),
            },
          },
        );
        setDrawerOpen(false);
        setEditingReservationId(null);
        setSimulation(null);
        setToast(
          updated.status === 'CONFIRMED'
            ? 'Reserva actualizada y QR re-sincronizado con Hikvision.'
            : 'Reserva actualizada correctamente.',
        );
        await loadData();
        return;
      }

      const created = await apiFetch<{ id: string; status: string }>('/reservations', {
        method: 'POST',
        headers: { 'Idempotency-Key': `ui-${Date.now()}` },
        body: buildPayload(),
      });
      setDrawerOpen(false);
      setSimulation(null);
      setToast(
        created.status === 'CONFIRMED'
          ? 'Reserva confirmada y ticket QR generado.'
          : 'Reserva registrada. El ticket QR se activará al aprobar el pago.',
      );
      await loadData();
      if (created.status === 'CONFIRMED') {
        setTicketReservationId(created.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la reserva.');
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmCancel(e: FormEvent) {
    e.preventDefault();
    if (!cancelTarget || !cancelReason.trim()) return;
    setSaving(true);
    setPageError(null);
    try {
      await apiFetch(`/reservations/${cancelTarget.id}/cancel`, {
        method: 'POST',
        body: {
          reason: cancelReason.trim(),
          ...(cancelWaiveFee ? { waiveFee: true, waiveReason: cancelWaiveReason.trim() } : {}),
        },
      });
      setCancelTarget(null);
      setCancelReason('');
      setCancelWaiveFee(false);
      setCancelWaiveReason('');
      setToast('Reserva cancelada y registrada en auditoría.');
      await loadData();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo cancelar la reserva.');
    } finally {
      setSaving(false);
    }
  }

  async function handleApprove(id: string) {
    setPageError(null);
    try {
      await apiFetch(`/reservations/${id}/approve`, { method: 'POST' });
      setToast('Reserva aprobada, confirmada y QR emitido.');
      await loadData();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo aprobar la reserva.');
    }
  }

  async function handleReject(id: string) {
    const reason = window.prompt('Motivo obligatorio de rechazo:');
    if (!reason || !reason.trim()) return;
    setPageError(null);
    try {
      await apiFetch(`/reservations/${id}/reject`, { method: 'POST', body: { reason: reason.trim() } });
      setToast('Solicitud rechazada y registrada en auditoría.');
      await loadData();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo rechazar la solicitud.');
    }
  }

  async function handleCreateAdminBlock(e: FormEvent) {
    e.preventDefault();
    if (blockAmenityIds.length === 0 || !blockReason.trim()) return;
    setSaving(true);
    setPageError(null);
    try {
      await apiFetch('/reservations/admin-blocks', {
        method: 'POST',
        body: {
          amenityIds: blockAmenityIds,
          startsAt: zonedTimeToUtcIso(blockDate, `${blockStart}:00`, tenantTimezone),
          endsAt: zonedTimeToUtcIso(blockDate, `${blockEnd}:00`, tenantTimezone),
          reason: blockReason.trim(),
        },
      });
      setBlockDrawerOpen(false);
      setBlockAmenityIds([]);
      setBlockReason('');
      setToast('Bloqueo administrativo registrado.');
      await loadData();
    } catch (err) {
      setPageError(err instanceof Error ? err.message : 'No se pudo crear el bloqueo administrativo.');
    } finally {
      setSaving(false);
    }
  }

  const confirmedCount = rows.filter((r) => r.status === 'CONFIRMED').length;
  const pendingCount = rows.filter(
    (r) => r.status === 'PENDING_PAYMENT' || r.status === 'PENDING_APPROVAL' || r.status === 'IN_REVIEW',
  ).length;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredRows = rows.filter((r) => {
    if (statusFilter === 'CONFIRMED' && r.status !== 'CONFIRMED') return false;
    if (
      statusFilter === 'PENDING' &&
      r.status !== 'PENDING_PAYMENT' &&
      r.status !== 'PENDING_APPROVAL' &&
      r.status !== 'IN_REVIEW'
    ) {
      return false;
    }
    if (statusFilter === 'CANCELLED' && r.status !== 'CANCELLED' && r.status !== 'REJECTED') {
      return false;
    }
    if (!normalizedQuery) return true;
    const areaText = r.amenities.map((a) => a.amenity.name).join(' ').toLowerCase();
    const unitText = (r.unit?.number ?? '').toLowerCase();
    const personText = (r.person?.fullName ?? '').toLowerCase();
    return areaText.includes(normalizedQuery) || unitText.includes(normalizedQuery) || personText.includes(normalizedQuery);
  });
  const reservationsPager = usePagination(filteredRows, {
    resetKey: `${statusFilter}|${normalizedQuery}|${tenantId ?? ''}`,
  });

  return (
    <section className="internal-page">
      <ModuleHero
        eyebrow="ÁREAS COMUNALES"
        title="Reservas de áreas comunales"
        description="Crea, aprueba, edita o cancela reservas de residentes y bloquea horarios por mantenimiento o eventos."
        icon={CalendarDays}
        actions={
          canManage && (
            <>
              <button
                type="button"
                className="h-btn-outline"
                onClick={() => {
                  setBlockAmenityIds([]);
                  setBlockReason('');
                  setBlockDrawerOpen(true);
                }}
              >
                <Ban size={14} /> Bloquear área
              </button>
              <button
                type="button"
                className="h-btn-dark"
                onClick={openNewDrawer}
              >
                <Plus size={15} /> Nueva reserva
              </button>
            </>
          )
        }
      />

      {toast && <HabitatToast type="ok" text={toast} onClose={() => setToast(null)} />}
      {pageError && <HabitatToast type="err" text={pageError} onClose={() => setPageError(null)} />}

      <div className="h-kpi-strip">
        <article className="h-kpi-card">
          <span>Reservas confirmadas</span>
          <strong>{String(confirmedCount).padStart(2, '0')}</strong>
          <small>listas para acceso</small>
        </article>
        <article className="h-kpi-card">
          <span>En revisión / pago</span>
          <strong>{String(pendingCount).padStart(2, '0')}</strong>
          <small>pendientes de aprobación o pago</small>
        </article>
        <article className="h-kpi-card">
          <span>Total histórico</span>
          <strong>{rows.length}</strong>
          <small>en este edificio</small>
        </article>
      </div>

      {rows.length === 0 ? (
        <div className="h-panel" style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>
          Aún no hay reservas registradas en este edificio.
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {(
                  [
                    ['ALL', `Todas (${rows.length})`],
                    ['CONFIRMED', `Confirmadas (${confirmedCount})`],
                    ['PENDING', `Pendientes (${pendingCount})`],
                    ['CANCELLED', 'Canceladas'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={statusFilter === key ? 'h-btn-dark h-btn-sm' : 'h-btn-outline h-btn-sm'}
                    onClick={() => setStatusFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 1 300px', width: '100%' }}>
                <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
                <input
                  type="search"
                  aria-label="Buscar reservas"
                  placeholder="Buscar área, depto. o residente..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="h-input"
                />
              </div>
            </div>

            <div className="h-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Área(s)</th>
                    <th>Unidad / Residente</th>
                    <th>Horario</th>
                    <th>Asistentes</th>
                    <th>Cobro</th>
                    <th>Estado</th>
                    {canManage && <th style={{ textAlign: 'right' }}>Acción</th>}
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={canManage ? 7 : 6} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted-foreground)' }}>
                        Ninguna reserva coincide con el filtro actual.
                      </td>
                    </tr>
                  ) : (
                    reservationsPager.items.map((r) => (
                <tr key={r.id}>
                  <td style={{ fontWeight: 600 }}>{r.amenities.map((a) => a.amenity.name).join(' + ')}</td>
                  <td>
                    {r.unit ? `Depto. ${r.unit.number}` : 'Bloqueo administrativo'}
                    {r.person ? ` · ${r.person.fullName}` : ''}
                  </td>
                  <td style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                    {formatDateTimeInZone(r.startsAt, tenantTimezone)}
                    {' – '}
                    {formatDateTimeInZone(r.endsAt, tenantTimezone, { timeStyle: 'short' })}
                  </td>
                  <td>{r.declaredAttendees}</td>
                  <td>
                    <Money cents={r.totalCents} />
                  </td>
                  <td>
                    <StatusBadge status={r.status} />
                  </td>
                  {canManage && (
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '6px', justifyContent: 'flex-end' }}>
                        {r.status === 'PENDING_APPROVAL' && (
                          <>
                            <button
                              type="button"
                              className="h-btn-dark h-btn-sm"
                              onClick={() => void handleApprove(r.id)}
                            >
                              <Check size={13} /> Aprobar
                            </button>
                            <button
                              type="button"
                              className="h-btn-danger h-btn-sm"
                              onClick={() => void handleReject(r.id)}
                            >
                              <X size={13} /> Rechazar
                            </button>
                          </>
                        )}
                        {r.status === 'CONFIRMED' && (
                          <button
                            type="button"
                            className="h-btn-outline h-btn-sm"
                            onClick={() => setTicketReservationId(r.id)}
                          >
                            <QrCode size={13} /> Ticket QR
                          </button>
                        )}
                        {['CONFIRMED', 'PENDING_PAYMENT', 'PENDING_APPROVAL', 'IN_REVIEW'].includes(r.status) && r.unit && (
                          <button
                            type="button"
                            className="h-btn-outline h-btn-sm"
                            onClick={() => openEditDrawer(r)}
                          >
                            <Pencil size={13} /> Editar
                          </button>
                        )}
                        {['CONFIRMED', 'PENDING_PAYMENT', 'IN_REVIEW', 'ADMIN_BLOCK'].includes(r.status) && (
                          <button
                            type="button"
                            className="h-btn-danger h-btn-sm"
                            onClick={() => {
                              setCancelTarget(r);
                              setCancelReason('');
                              setCancelWaiveFee(false);
                              setCancelWaiveReason('');
                            }}
                          >
                            Cancelar
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
                    ))
                  )}
                </tbody>
              </table>
              <TablePagination {...reservationsPager.props} itemLabel="reservas" />
            </div>
          </>
      )}

      <HabitatDrawer
        open={drawerOpen}
        title={editingReservationId ? 'Editar reserva' : 'Nueva reserva'}
        subtitle={
          editingReservationId
            ? 'Modifica espacio, fecha, horario o asistentes. Si está confirmada, el QR se actualiza automáticamente en el lector.'
            : 'Simula contra el motor de reglas (mora, garantía, rol, aforo y combos) antes de confirmar.'
        }
        onClose={() => {
          setDrawerOpen(false);
          setEditingReservationId(null);
        }}
        width={480}
      >
        <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Unidad
            <SearchableSelect
              value={unitId}
              disabled={Boolean(editingReservationId)}
              onChange={(val) => handleUnitChange(val)}
              searchPlaceholder="Buscar unidad..."
              options={units.map((u) => {
                const count = getActiveOccupancies(u).length;
                return {
                  value: u.id,
                  label: `Depto. ${u.number} ${count === 0 ? '(sin residente activo)' : `(${count})`}`,
                  keywords: u.number,
                };
              })}
            />
          </label>
          <label className="h-field">
            Residente / Solicitante (vinculado a la unidad)
            {activeOccupancies.length === 0 ? (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  background: '#fae9e6',
                  color: '#b7544d',
                  fontSize: '12.5px',
                }}
              >
                Esta unidad no tiene ocupantes activos en Catastro. Asigna un residente primero o selecciona otra unidad.
              </div>
            ) : (
              <>
                <SearchableSelect
                  value={personId}
                  disabled={Boolean(editingReservationId)}
                  onChange={(val) => {
                    setPersonId(val);
                    setSimulation(null);
                  }}
                  searchPlaceholder="Buscar residente o teléfono..."
                  options={activeOccupancies.map((occ) => ({
                    value: occ.personId,
                    label: `${occ.person.fullName} · ${OCCUPANCY_ROLE_LABELS[occ.role] ?? occ.role}`,
                    keywords: occ.person.waPhone,
                  }))}
                />
                {selectedOccupancy && (
                  <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                    WhatsApp vinculado: <strong>{selectedOccupancy.person.waPhone}</strong>
                  </span>
                )}
              </>
            )}
          </label>
          <div className="h-field">
            <span>Área(s) comunal(es) (puedes marcar combo)</span>
            <div style={{ display: 'grid', gap: '6px', maxHeight: '150px', overflowY: 'auto', padding: '10px 12px', border: '1px solid var(--border)', borderRadius: '12px', background: 'var(--background)' }}>
              {amenities.map((a) => (
                <label key={a.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 400 }}>
                  <input type="checkbox" checked={selectedAmenityIds.includes(a.id)} onChange={() => toggleAmenity(a.id)} />
                  {a.name}
                </label>
              ))}
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr', gap: '10px' }}>
            <label className="h-field">
              Fecha
              <input type="date" value={date} onChange={(e) => { setDate(e.target.value); setSimulation(null); }} className="h-input" />
            </label>
            <label className="h-field">
              Inicio
              <input type="time" value={startTime} onChange={(e) => { setStartTime(e.target.value); setSimulation(null); }} className="h-input" />
            </label>
            <label className="h-field">
              Fin
              <input type="time" value={endTime} onChange={(e) => { setEndTime(e.target.value); setSimulation(null); }} className="h-input" />
            </label>
          </div>
          <label className="h-field">
            Asistentes declarados (incluye residente)
            <input type="number" min={1} value={attendees} onChange={(e) => { setAttendees(e.target.value); setSimulation(null); }} className="h-input" />
          </label>

          <button
            type="button"
            className="h-btn-outline"
            onClick={() => void handleSimulate()}
            disabled={selectedAmenityIds.length === 0 || !personId}
          >
            <Sparkles size={14} /> Simular reglas y cobros
          </button>

          {simulation && (
            <div
              style={{
                padding: '14px',
                borderRadius: '14px',
                background: simulation.ok ? '#edf5ef' : '#fae9e6',
                border: `1px solid ${simulation.ok ? '#cde4d4' : '#f0cac3'}`,
                fontSize: '13px',
              }}
            >
              {simulation.ok ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#39866b', fontWeight: 700 }}>
                    <Check size={15} /> Reserva válida
                  </div>
                  <div style={{ marginTop: '8px' }}>
                    Estado inicial: <StatusBadge status={simulation.initialStatus ?? 'CONFIRMED'} />
                  </div>
                  {simulation.charges?.map((c, idx) => (
                    <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', marginTop: '6px' }}>
                      <span>{c.description}</span>
                      <Money cents={c.amountCents} />
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', paddingTop: '8px', borderTop: '1px solid #cde4d4', fontWeight: 700 }}>
                    <span>Total</span>
                    <Money cents={simulation.totalCents ?? 0} />
                  </div>
                </>
              ) : (
                <div style={{ color: '#b7544d' }}>
                  <strong>Rechazada ({simulation.code}):</strong> {simulation.message}
                </div>
              )}
            </div>
          )}

          {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}

          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" disabled={!simulation?.ok || saving} className="h-btn-dark">
              {saving ? 'Guardando…' : editingReservationId ? 'Guardar cambios' : 'Confirmar reserva'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={blockDrawerOpen}
        title="Bloqueo administrativo de área"
        subtitle="Impide nuevas reservas durante mantenimiento, limpieza profunda o eventos del edificio."
        onClose={() => setBlockDrawerOpen(false)}
        width={460}
      >
        <form onSubmit={handleCreateAdminBlock} style={{ display: 'grid', gap: '14px' }}>
          <div style={{ display: 'grid', gap: '6px' }}>
            <span style={{ fontSize: '12.5px', fontWeight: 600 }}>Áreas a bloquear</span>
            {amenities.map((a) => {
              const checked = blockAmenityIds.includes(a.id);
              return (
                <label key={a.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setBlockAmenityIds((prev) =>
                        checked ? prev.filter((id) => id !== a.id) : [...prev, a.id],
                      )
                    }
                  />
                  {a.name}
                </label>
              );
            })}
          </div>
          <label className="h-field">
            Fecha
            <input type="date" required value={blockDate} onChange={(e) => setBlockDate(e.target.value)} className="h-input" />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <label className="h-field">
              Inicio
              <input type="time" required value={blockStart} onChange={(e) => setBlockStart(e.target.value)} className="h-input" />
            </label>
            <label className="h-field">
              Fin
              <input type="time" required value={blockEnd} onChange={(e) => setBlockEnd(e.target.value)} className="h-input" />
            </label>
          </div>
          <label className="h-field">
            Motivo del bloqueo
            <input required value={blockReason} onChange={(e) => setBlockReason(e.target.value)} placeholder="ej. Mantenimiento programado" className="h-input" />
          </label>
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setBlockDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" disabled={saving || blockAmenityIds.length === 0} className="h-btn-dark">
              {saving ? 'Bloqueando…' : 'Crear bloqueo'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={cancelTarget !== null}
        title="Cancelar reserva"
        subtitle={
          cancelTarget
            ? `${cancelTarget.amenities.map((a) => a.amenity.name).join(' + ')} · ${cancelTarget.unit ? `Depto. ${cancelTarget.unit.number}` : 'Bloqueo admin'}`
            : ''
        }
        onClose={() => setCancelTarget(null)}
        width={440}
      >
        <form onSubmit={handleConfirmCancel} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Motivo obligatorio de cancelación
            <input required value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} placeholder="ej. Cambio de planes del residente" className="h-input" />
          </label>
          {cancelTarget?.unit && (
            <>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                <input type="checkbox" checked={cancelWaiveFee} onChange={(e) => setCancelWaiveFee(e.target.checked)} />
                Condonar cargo por cancelación tardía (si aplica)
              </label>
              {cancelWaiveFee && (
                <label className="h-field">
                  Motivo de condonación (queda en auditoría)
                  <input required value={cancelWaiveReason} onChange={(e) => setCancelWaiveReason(e.target.value)} placeholder="ej. Fuerza mayor justificada" className="h-input" />
                </label>
              )}
            </>
          )}
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={() => setCancelTarget(null)}>
              Volver
            </button>
            <button type="submit" disabled={saving} className="h-btn-danger">
              {saving ? 'Cancelando…' : 'Confirmar cancelación'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <QrTicketDrawer
        reservationId={ticketReservationId}
        onClose={() => {
          setTicketReservationId(null);
          void loadData();
        }}
      />
    </section>
  );
}

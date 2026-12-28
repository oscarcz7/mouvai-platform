'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Ban, Car, Clock, LogIn, LogOut, Plus, QrCode, Search, Shield, UserPlus, XCircle } from 'lucide-react';
import { Money, StatusBadge } from '@mouvai/ui';
import {
  HabitatDrawer,
  HabitatToast,
  ModuleHero,
  SearchableSelect,
  TablePagination,
  usePagination,
} from '../../../components/habitat-ui';
import { useDashboard } from '../../../lib/dashboard-context';
import { formatTimeInZone } from '../../../lib/zoned-time';
import { QrScannerDrawer } from './qr-scanner-drawer';
import { VisitPassDrawer } from './visit-pass-drawer';

interface ParkingLive {
  minutesParked: number;
  freeMinutes: number;
  remainingFreeMinutes: number;
  overtimeMinutes: number;
  billedHoursSoFar: number;
  overtimeCentsSoFar: number;
  alertLevel: 'OK' | 'WARNING' | 'OVERTIME';
  alert: boolean;
}

interface ParkingSpot {
  spot: number;
  occupied: boolean;
  visitId: string | null;
  visitorName: string | null;
  plate: string | null;
  checkInAt: string | null;
  /** Computed by the API (ParkingConfig): live minutes, overtime so far and alert flag. */
  parking: ParkingLive | null;
}

interface ParkingStatus {
  configured: boolean;
  totalSpots: number;
  freeMinutes: number | null;
  overtimeFeeCentsPerHour: number | null;
  alertMarginMinutes: number | null;
  spots: ParkingSpot[];
}

interface VisitRow {
  id: string;
  visitorName: string;
  nationalId: string;
  plate: string | null;
  needsParking: boolean;
  parkingSpot: number | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  overtimeCents: number;
  cancelledAt?: string | null;
  /** V1: still inside after the configured hours ("salida vencida"). */
  exitOverdue?: boolean;
  parking: ParkingLive | null;
}

interface BlacklistEntry {
  id: string;
  nationalIdMask: string;
  reason: string;
}

interface UnitOption {
  id: string;
  number: string;
}

interface ActiveReservationOption {
  id: string;
  startsAt: string;
  endsAt: string;
  status: string;
  unit?: { id: string; number: string } | null;
  amenities: Array<{ amenity: { name: string } }>;
}

const REFRESH_MS = 60_000;

function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export default function GaritaConsolePage() {
  const { me, tenantId, tenantTimezone, apiFetch } = useDashboard();
  const isAdmin = me.role === 'ADMIN' || me.role === 'SUPERADMIN';
  const [blacklistOpen, setBlacklistOpen] = useState(false);
  const [blacklist, setBlacklist] = useState<BlacklistEntry[]>([]);
  const [blNationalId, setBlNationalId] = useState('');
  const [blReason, setBlReason] = useState('');
  const [parkingStatus, setParkingStatus] = useState<ParkingStatus | null>(null);
  const [visits, setVisits] = useState<VisitRow[]>([]);
  const [units, setUnits] = useState<UnitOption[]>([]);
  const [activeReservations, setActiveReservations] = useState<ActiveReservationOption[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [passVisitId, setPassVisitId] = useState<string | null>(null);
  const [undeclaredOpen, setUndeclaredOpen] = useState(false);
  const [undeclaredReservationId, setUndeclaredReservationId] = useState('');
  const [undeclaredCount, setUndeclaredCount] = useState('1');
  // F13: one key per opened form; a retry/double tap with the same key never charges twice.
  const [undeclaredKey, setUndeclaredKey] = useState('');
  const [undeclaredQuote, setUndeclaredQuote] = useState<{ unitCents: number; totalCents: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const [hostUnitId, setHostUnitId] = useState('');
  const [visitorName, setVisitorName] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [plate, setPlate] = useState('');
  const [needsParking, setNeedsParking] = useState(true);
  const [immediateCheckIn, setImmediateCheckIn] = useState(true);

  const loadLive = useCallback(async () => {
    if (!tenantId) return;
    try {
      const [pk, vis, res] = await Promise.all([
        apiFetch<ParkingStatus>('/visits/parking-status'),
        apiFetch<VisitRow[]>('/visits'),
        apiFetch<ActiveReservationOption[]>('/reservations').catch(() => []),
      ]);
      setParkingStatus(pk);
      setVisits(vis);
      setActiveReservations(res.filter((r) => r.status === 'CONFIRMED' && r.unit));
      setLastUpdated(new Date());
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'No se pudo actualizar la consola de garita.');
    }
  }, [apiFetch, tenantId]);

  const loadUnits = useCallback(async () => {
    if (!tenantId) return;
    try {
      const un = await apiFetch<UnitOption[]>('/cadastre/units');
      setUnits(un);
      setHostUnitId((prev) => prev || un[0]?.id || '');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'No se pudieron cargar las unidades.');
    }
  }, [apiFetch, tenantId]);

  useEffect(() => {
    if (!undeclaredOpen) return;
    const count = Math.max(1, parseInt(undeclaredCount, 10) || 1);
    let active = true;
    apiFetch<{ unitCents: number; totalCents: number }>(`/visits/undeclared-guests/quote?count=${count}`)
      .then((q) => {
        if (active) setUndeclaredQuote(q);
      })
      .catch(() => {
        if (active) setUndeclaredQuote(null);
      });
    return () => {
      active = false;
    };
  }, [undeclaredOpen, undeclaredCount, apiFetch]);

  useEffect(() => {
    void loadUnits();
  }, [loadUnits]);

  useEffect(() => {
    void loadLive();
    const timer = setInterval(() => void loadLive(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [loadLive]);

  async function runAction(key: string, action: () => Promise<void>) {
    setBusy(key);
    setActionError(null);
    try {
      await action();
      await loadLive();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'No se pudo completar la operación.');
    } finally {
      setBusy(null);
    }
  }

  async function handleRegister(e: FormEvent) {
    e.preventDefault();
    await runAction('register', async () => {
      const payload = {
        hostUnitId,
        visitorName,
        nationalId,
        ...(plate ? { plate } : {}),
        needsParking,
        expectedAt: new Date().toISOString(),
      };
      // V7: one atomic call; if the check-in is refused nothing is left half-registered.
      const created = immediateCheckIn
        ? await apiFetch<{ id: string }>('/visits/register-and-check-in', {
            method: 'POST',
            body: { ...payload, skipParking: !needsParking },
          })
        : await apiFetch<{ id: string }>('/visits', { method: 'POST', body: payload });
      setVisitorName('');
      setNationalId('');
      setPlate('');
      setDrawerOpen(false);
      if (!immediateCheckIn && created?.id) {
        setPassVisitId(created.id);
      }
      setToast(
        immediateCheckIn
          ? 'Visita registrada y marcada como ingresada.'
          : 'Visita pre-registrada. Ya puedes compartir su pase QR.',
      );
    });
  }

  async function handleUndeclaredGuests(e: FormEvent) {
    e.preventDefault();
    const res = activeReservations.find((r) => r.id === undeclaredReservationId);
    if (!res?.unit) {
      setActionError('Selecciona una reserva confirmada con departamento asociado.');
      return;
    }
    const count = Math.max(1, parseInt(undeclaredCount, 10) || 1);
    await runAction('undeclared', async () => {
      const result = await apiFetch<{ chargedCents?: number; duplicated?: boolean }>('/visits/undeclared-guests', {
        method: 'POST',
        body: {
          unitId: res.unit!.id,
          reservationId: res.id,
          count,
          idempotencyKey: undeclaredKey || undefined,
        },
      });
      setUndeclaredOpen(false);
      setUndeclaredCount('1');
      if (result?.duplicated) {
        setToast('Este cargo ya estaba registrado; no se cobró de nuevo.');
        return;
      }
      const dollars = result?.chargedCents ? ` ($${(result.chargedCents / 100).toFixed(2)})` : '';
      setToast(
        `Se registró el cargo por ${count} invitado(s) no declarado(s) al Depto. ${res.unit!.number}${dollars}.`,
      );
    });
  }

  async function handleCheckIn(id: string, skipParking = false) {
    if (busy !== null) return;
    await runAction(`in:${id}`, async () => {
      await apiFetch(`/visits/${id}/check-in`, { method: 'POST', body: skipParking ? { skipParking: true } : {} });
    });
  }

  async function handleCheckOut(id: string) {
    if (busy !== null) return;
    await runAction(`out:${id}`, async () => {
      const res = await apiFetch<{ overtimeCapped?: boolean; fullOvertimeCents?: number }>(
        `/visits/${id}/check-out`,
        { method: 'POST', body: {} },
      );
      if (res?.overtimeCapped) {
        const full = res.fullOvertimeCents ? ` (cálculo completo $${(res.fullOvertimeCents / 100).toFixed(2)})` : '';
        setToast(`Salida registrada. El cobro de exceso se topó al máximo configurado${full}; un administrador puede ajustarlo.`);
      }
    });
  }

  async function handleCancel(id: string) {
    if (busy !== null || !window.confirm('¿Cancelar esta visita? Su pase QR dejará de funcionar.')) return;
    await runAction(`cancel:${id}`, async () => {
      await apiFetch(`/visits/${id}/cancel`, { method: 'POST', body: {} });
      setToast('Visita cancelada.');
    });
  }

  async function loadBlacklist() {
    try {
      setBlacklist(await apiFetch<BlacklistEntry[]>('/visits/blacklist'));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'No se pudo cargar la lista de no admitidos.');
    }
  }

  async function handleAddBlacklist(e: FormEvent) {
    e.preventDefault();
    await runAction('blacklist', async () => {
      await apiFetch('/visits/blacklist', { method: 'POST', body: { nationalId: blNationalId, reason: blReason } });
      setBlNationalId('');
      setBlReason('');
      await loadBlacklist();
      setToast('Persona agregada a la lista de no admitidos.');
    });
  }

  async function handleRemoveBlacklist(id: string) {
    if (!window.confirm('¿Quitar a esta persona de la lista de no admitidos?')) return;
    await runAction(`bl:${id}`, async () => {
      await apiFetch(`/visits/blacklist/${id}`, { method: 'DELETE' });
      await loadBlacklist();
    });
  }

  const spots = parkingStatus?.spots ?? [];
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredVisits = normalizedQuery
    ? visits.filter(
        (v) =>
          v.visitorName.toLowerCase().includes(normalizedQuery) ||
          v.nationalId.toLowerCase().includes(normalizedQuery) ||
          (v.plate ?? '').toLowerCase().includes(normalizedQuery),
      )
    : visits;
  const visitsPager = usePagination(filteredVisits, {
    resetKey: `${normalizedQuery}|${tenantId ?? ''}`,
  });
  const description =
    parkingStatus?.configured && parkingStatus.freeMinutes !== null
      ? `Modo tablet táctil: valida pases QR de visitas y reservas, y controla parqueaderos (alerta ${parkingStatus.alertMarginMinutes ?? 0} min antes de vencer los ${formatMinutes(parkingStatus.freeMinutes)} gratis).`
      : 'Modo tablet táctil: valida pases QR de visitas y reservas, y registra ingresos en recepción.';

  return (
    <section className="internal-page" style={{ fontSize: '15px' }}>
      <ModuleHero
        eyebrow="CONTROL DE ACCESO Y PARQUEADEROS"
        title="Consola de garita"
        description={description}
        icon={Shield}
        actions={
          <>
            <button
              type="button"
              className="h-btn-outline"
              style={{ minHeight: '44px', padding: '0 16px', fontSize: '14px' }}
              onClick={() => {
                setActionError(null);
                setUndeclaredReservationId(activeReservations[0]?.id ?? '');
                setUndeclaredCount('1');
                setUndeclaredKey(newIdempotencyKey());
                setUndeclaredOpen(true);
              }}
            >
              <UserPlus size={16} /> Invitado extra
            </button>
            {isAdmin && (
              <button
                type="button"
                className="h-btn-outline"
                style={{ minHeight: '44px', padding: '0 16px', fontSize: '14px' }}
                onClick={() => {
                  setActionError(null);
                  setBlacklistOpen(true);
                  void loadBlacklist();
                }}
              >
                <Ban size={16} /> No admitidos
              </button>
            )}
            <button
              type="button"
              className="h-btn-primary"
              style={{ minHeight: '44px', padding: '0 18px', fontSize: '14px' }}
              onClick={() => setScannerOpen(true)}
            >
              <QrCode size={16} /> Escanear QR
            </button>
            <button
              type="button"
              className="h-btn-dark"
              style={{ minHeight: '44px', padding: '0 20px', fontSize: '14px' }}
              onClick={() => {
                setActionError(null);
                setImmediateCheckIn(true);
                setDrawerOpen(true);
              }}
            >
              <Plus size={16} /> Registrar visita
            </button>
          </>
        }
      />

      {loadError && (
        <div className="h-notice h-notice-err" role="alert">
          <span>{loadError}</span>
          <button type="button" className="h-btn-outline" onClick={() => void loadLive()}>
            Reintentar
          </button>
        </div>
      )}
      {toast && <HabitatToast type="ok" text={toast} onClose={() => setToast(null)} />}
      {actionError && <HabitatToast type="err" text={actionError} onClose={() => setActionError(null)} />}
      {lastUpdated && (
        <p style={{ margin: 0, fontSize: '12px', color: 'var(--muted-foreground)' }}>
          Actualizado {formatTimeInZone(lastUpdated, tenantTimezone)} · se refresca cada minuto
        </p>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '14px' }}>
        {spots.map((s) => {
          const live = s.occupied ? s.parking : null;
          const isOver = live?.alertLevel === 'OVERTIME';
          const isWarn = live?.alertLevel === 'WARNING';
          const accent = isOver ? '#b7544d' : isWarn ? '#99771f' : s.occupied ? 'var(--primary)' : 'var(--border)';

          return (
            <article
              key={s.spot}
              className="h-panel"
              style={{
                border: `2px solid ${accent}`,
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '16px' }}>
                  <Car size={16} /> Puesto #{s.spot}
                </strong>
                <StatusBadge status={s.occupied ? 'OCCUPIED' : 'AVAILABLE'} />
              </div>
              <p style={{ margin: '4px 0 0', fontSize: '15px', fontWeight: s.occupied ? 600 : 400, color: s.occupied ? 'var(--foreground)' : 'var(--muted-foreground)' }}>
                {s.occupied ? `${s.visitorName ?? 'Visita'} · ${s.plate ?? 'Sin placa'}` : 'Disponible'}
              </p>
              {live && (
                <>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '20px', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: accent }}>
                    <Clock size={16} /> {formatMinutes(live.minutesParked)}
                  </div>
                  <small style={{ color: accent, fontSize: '12.5px' }}>
                    {isOver ? (
                      <>
                        Exceso {formatMinutes(live.overtimeMinutes)} · <Money cents={live.overtimeCentsSoFar} /> hasta ahora
                      </>
                    ) : (
                      `Quedan ${formatMinutes(live.remainingFreeMinutes)} gratis`
                    )}
                  </small>
                </>
              )}
              {s.occupied && s.visitId && (
                <button
                  type="button"
                  className="h-btn-danger"
                  style={{ marginTop: '6px', minHeight: '44px', width: '100%' }}
                  disabled={busy !== null}
                  onClick={() => void handleCheckOut(s.visitId!)}
                >
                  <LogOut size={15} /> {busy === `out:${s.visitId}` ? 'Registrando…' : 'Registrar salida'}
                </button>
              )}
            </article>
          );
        })}
      </div>

      <div className="h-table-wrap">
        <div style={{ padding: '16px 20px 10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px' }}>
            <h2 style={{ margin: 0, fontSize: '16px' }}>Visitas recientes</h2>
            <span style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
              {filteredVisits.length} de {visits.length} registros
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '0 1 280px', width: '100%' }}>
            <Search size={15} style={{ color: 'var(--muted-foreground)' }} />
            <input
              type="search"
              aria-label="Buscar visita por nombre, cédula o placa"
              placeholder="Buscar nombre, cédula o placa..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-input"
              style={{ minHeight: '38px' }}
            />
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Visitante</th>
              <th>Placa</th>
              <th>Puesto</th>
              <th>Exceso</th>
              <th style={{ textAlign: 'right' }}>Acción</th>
            </tr>
          </thead>
          <tbody>
            {filteredVisits.length === 0 ? (
              <tr>
                <td colSpan={5} style={{ textAlign: 'center', color: 'var(--muted-foreground)', padding: '24px' }}>
                  {visits.length === 0 ? 'No hay visitas registradas hoy.' : 'Ninguna visita coincide con la búsqueda.'}
                </td>
              </tr>
            ) : (
              visitsPager.items.map((v) => (
                <tr key={v.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>
                      {v.visitorName}
                      {v.exitOverdue && (
                        <span style={{ marginLeft: '8px', fontSize: '11px', color: '#b7544d', fontWeight: 700 }}>
                          SALIDA VENCIDA
                        </span>
                      )}
                      {v.cancelledAt && (
                        <span style={{ marginLeft: '8px', fontSize: '11px', color: '#64748b', fontWeight: 700 }}>
                          CANCELADA
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--muted-foreground)', fontFamily: 'monospace' }}>{v.nationalId}</div>
                  </td>
                  <td>{v.plate ?? '—'}</td>
                  <td>{v.parkingSpot ? `#${v.parkingSpot}` : '—'}</td>
                  <td>
                    {v.overtimeCents > 0 ? (
                      <Money cents={v.overtimeCents} />
                    ) : v.parking && v.parking.overtimeCentsSoFar > 0 ? (
                      <span style={{ color: '#b7544d' }}>
                        <Money cents={v.parking.overtimeCentsSoFar} /> (en curso)
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'flex-end' }}>
                      {!v.checkOutAt && !v.cancelledAt && (
                        <button
                          type="button"
                          className="h-btn-outline"
                          style={{ minHeight: '40px', padding: '0 12px' }}
                          title="Ver o compartir pase QR de visita"
                          onClick={() => setPassVisitId(v.id)}
                        >
                          <QrCode size={14} /> Pase QR
                        </button>
                      )}
                      {v.cancelledAt ? (
                        <StatusBadge status="CANCELLED" />
                      ) : !v.checkInAt ? (
                        <>
                          <button type="button" className="h-btn-success" style={{ minHeight: '40px' }} disabled={busy !== null} onClick={() => void handleCheckIn(v.id)}>
                            <LogIn size={15} /> Entrada
                          </button>
                          {v.needsParking && (
                            <button type="button" className="h-btn-outline" style={{ minHeight: '40px' }} disabled={busy !== null} title="Ingresar sin asignar parqueadero" onClick={() => void handleCheckIn(v.id, true)}>
                              Sin parqueo
                            </button>
                          )}
                          <button type="button" className="h-btn-outline" style={{ minHeight: '40px' }} disabled={busy !== null} title="Cancelar visita" onClick={() => void handleCancel(v.id)}>
                            <XCircle size={14} />
                          </button>
                        </>
                      ) : !v.checkOutAt ? (
                        <button type="button" className="h-btn-danger" style={{ minHeight: '40px' }} disabled={busy !== null} onClick={() => void handleCheckOut(v.id)}>
                          <LogOut size={15} /> Salida
                        </button>
                      ) : (
                        <StatusBadge status="COMPLETED" />
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <TablePagination {...visitsPager.props} itemLabel="visitas" />
      </div>

      <HabitatDrawer
        open={drawerOpen}
        title="Registrar visita"
        subtitle="Ingreso rápido en garita con asignación opcional de parqueadero de visitas."
        onClose={() => setDrawerOpen(false)}
        width={430}
      >
        <form onSubmit={handleRegister} style={{ display: 'grid', gap: '14px' }}>
          <label className="h-field">
            Unidad anfitriona
            <SearchableSelect
              value={hostUnitId}
              onChange={setHostUnitId}
              searchPlaceholder="Buscar unidad..."
              style={{ minHeight: '44px' }}
              options={units.map((u) => ({
                value: u.id,
                label: `Depto. ${u.number}`,
                keywords: u.number,
              }))}
            />
          </label>
          <label className="h-field">
            Nombre del visitante
            <input required value={visitorName} onChange={(e) => setVisitorName(e.target.value)} className="h-input" style={{ minHeight: '44px' }} />
          </label>
          <label className="h-field">
            Cédula / Pasaporte
            <input required value={nationalId} onChange={(e) => setNationalId(e.target.value)} className="h-input" style={{ minHeight: '44px' }} />
          </label>
          <label className="h-field">
            Placa (opcional)
            <input value={plate} onChange={(e) => setPlate(e.target.value)} className="h-input" style={{ minHeight: '44px' }} />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '14px' }}>
            <input type="checkbox" checked={needsParking} onChange={(e) => setNeedsParking(e.target.checked)} style={{ width: '18px', height: '18px' }} />
            Usa parqueadero de visitas
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '14px' }}>
            <input type="checkbox" checked={immediateCheckIn} onChange={(e) => setImmediateCheckIn(e.target.checked)} style={{ width: '18px', height: '18px' }} />
            Registrar entrada inmediata (1 clic)
          </label>
          {actionError && <HabitatToast type="err" text={actionError} onClose={() => setActionError(null)} />}
          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" style={{ minHeight: '44px' }} onClick={() => setDrawerOpen(false)}>
              Cancelar
            </button>
            <button type="submit" className="h-btn-dark" style={{ minHeight: '44px' }} disabled={busy === 'register'}>
              {busy === 'register'
                ? 'Guardando…'
                : immediateCheckIn
                  ? 'Registrar e ingresar'
                  : 'Guardar visita'}
            </button>
          </div>
        </form>
      </HabitatDrawer>

      <HabitatDrawer
        open={undeclaredOpen}
        title="Registrar invitados no declarados"
        subtitle="Aplica el cargo de invitado adicional al estado de cuenta de la unidad anfitriona de una reserva."
        onClose={() => setUndeclaredOpen(false)}
        width={440}
      >
        {activeReservations.length === 0 ? (
          <div style={{ display: 'grid', gap: '14px' }}>
            <p style={{ margin: 0, fontSize: '13.5px', color: 'var(--muted-foreground)' }}>
              No hay reservas confirmadas con departamento asociado en este momento.
            </p>
            <div className="h-drawer-footer">
              <button type="button" className="h-btn-outline" style={{ minHeight: '44px' }} onClick={() => setUndeclaredOpen(false)}>
                Cerrar
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleUndeclaredGuests} style={{ display: 'grid', gap: '14px' }}>
            <label className="h-field">
              Reserva confirmada
              <SearchableSelect
                value={undeclaredReservationId}
                onChange={setUndeclaredReservationId}
                searchPlaceholder="Buscar depto. o área..."
                style={{ minHeight: '44px' }}
                options={activeReservations.map((r) => {
                  const areas = r.amenities.map((a) => a.amenity.name).join(' + ');
                  const unitNum = r.unit?.number ?? '';
                  return {
                    value: r.id,
                    label: `Depto. ${unitNum} · ${areas}`,
                    keywords: `${unitNum} ${areas}`,
                  };
                })}
              />
            </label>
            <label className="h-field">
              Cantidad de invitados no declarados
              <input
                type="number"
                min={1}
                max={50}
                required
                value={undeclaredCount}
                onChange={(e) => setUndeclaredCount(e.target.value)}
                className="h-input"
                style={{ minHeight: '44px' }}
              />
            </label>
            {undeclaredQuote && (
              <p style={{ margin: 0, fontSize: '13.5px', fontWeight: 600 }}>
                Cargo a aplicar: ${(undeclaredQuote.totalCents / 100).toFixed(2)} (${(undeclaredQuote.unitCents / 100).toFixed(2)} por invitado)
              </p>
            )}
            {actionError && <HabitatToast type="err" text={actionError} onClose={() => setActionError(null)} />}
            <div className="h-drawer-footer">
              <button type="button" className="h-btn-outline" style={{ minHeight: '44px' }} onClick={() => setUndeclaredOpen(false)}>
                Cancelar
              </button>
              <button type="submit" className="h-btn-dark" style={{ minHeight: '44px' }} disabled={busy === 'undeclared'}>
                {busy === 'undeclared' ? 'Aplicando cargo…' : 'Registrar cargo'}
              </button>
            </div>
          </form>
        )}
      </HabitatDrawer>

      <HabitatDrawer
        open={blacklistOpen}
        title="Personas no admitidas"
        subtitle="Se compara la cédula al registrar una visita y al validar su QR. Solo se guarda un hash y la cédula enmascarada."
        onClose={() => setBlacklistOpen(false)}
        width={440}
      >
        <form onSubmit={handleAddBlacklist} style={{ display: 'grid', gap: '12px' }}>
          <label className="h-field">
            Cédula / Pasaporte
            <input required value={blNationalId} onChange={(e) => setBlNationalId(e.target.value)} className="h-input" style={{ minHeight: '44px' }} />
          </label>
          <label className="h-field">
            Motivo
            <input required minLength={3} value={blReason} onChange={(e) => setBlReason(e.target.value)} className="h-input" style={{ minHeight: '44px' }} />
          </label>
          {actionError && <HabitatToast type="err" text={actionError} onClose={() => setActionError(null)} />}
          <button type="submit" className="h-btn-dark" style={{ minHeight: '44px' }} disabled={busy === 'blacklist'}>
            {busy === 'blacklist' ? 'Guardando…' : 'Agregar a la lista'}
          </button>
        </form>
        <ul style={{ listStyle: 'none', padding: 0, margin: '16px 0 0', display: 'grid', gap: '8px' }}>
          {blacklist.length === 0 && (
            <li style={{ fontSize: '13px', color: 'var(--muted-foreground)' }}>No hay personas en la lista.</li>
          )}
          {blacklist.map((b) => (
            <li key={b.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13.5px' }}>
              <span>
                <strong style={{ fontFamily: 'monospace' }}>{b.nationalIdMask}</strong> · {b.reason}
              </span>
              <button type="button" className="h-btn-outline h-btn-sm" disabled={busy !== null} onClick={() => void handleRemoveBlacklist(b.id)}>
                Quitar
              </button>
            </li>
          ))}
        </ul>
      </HabitatDrawer>

      <QrScannerDrawer
        open={scannerOpen}
        tenantTimezone={tenantTimezone}
        apiFetch={apiFetch}
        onClose={() => setScannerOpen(false)}
        onRefreshBoard={loadLive}
        onRegisterUndeclared={(reservationId) => {
          setActionError(null);
          setUndeclaredReservationId(reservationId);
          setUndeclaredCount('1');
          setUndeclaredKey(newIdempotencyKey());
          setUndeclaredOpen(true);
        }}
      />

      <VisitPassDrawer
        visitId={passVisitId}
        apiFetch={apiFetch}
        onClose={() => setPassVisitId(null)}
      />
    </section>
  );
}

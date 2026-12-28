'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import jsQR from 'jsqr';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  DoorOpen,
  LogIn,
  LogOut,
  QrCode,
  RefreshCw,
  ShieldAlert,
  UserPlus,
} from 'lucide-react';
import { HabitatDrawer, HabitatToast } from '../../../components/habitat-ui';
import { formatDateTimeInZone } from '../../../lib/zoned-time';
import { useDashboard } from '../../../lib/dashboard-context';

interface VisitVerifyResult {
  kind: 'VISIT';
  valid: boolean;
  status:
    | 'VALID_PENDING'
    | 'CHECKED_IN_NOW'
    | 'ALREADY_CHECKED_IN'
    | 'ALREADY_CHECKED_OUT'
    | 'EXPIRED'
    | 'TOO_EARLY'
    | 'CANCELLED'
    | 'BLACKLISTED'
    | 'INVALID';
  message: string;
  visitId: string | null;
  visitorName: string | null;
  nationalId: string | null;
  unitNumber: string | null;
  plate: string | null;
  needsParking: boolean;
  parkingSpot: number | null;
  expectedAt: string | null;
  validUntil: string | null;
  checkInAt: string | null;
  checkOutAt: string | null;
  checkInError?: string;
  warning?: 'DUPLICATE_SCAN' | null;
}

interface ReservationVerifyResult {
  kind: 'RESERVATION';
  valid: boolean;
  status: 'GRANTED' | 'TOO_EARLY' | 'EXPIRED' | 'REVOKED' | 'NOT_FOUND';
  message: string;
  reservationId: string | null;
  unitNumber: string | null;
  personName: string | null;
  amenities: string[];
  declaredAttendees: number | null;
  startsAt: string | null;
  endsAt: string | null;
  validFrom: string | null;
  validTo: string | null;
  employeeNo: string | null;
  code: string | null;
  readers: Array<{ id: string; code: string; name: string; status: string }>;
  warning?: 'OVER_CAPACITY' | null;
  entriesCount?: number | null;
  entriesLimit?: number | null;
}

export type QrVerifyResult = VisitVerifyResult | ReservationVerifyResult;

interface QrScannerDrawerProps {
  open: boolean;
  tenantTimezone: string;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
  onRefreshBoard: () => Promise<void>;
  onRegisterUndeclared?: (reservationId: string) => void;
}

export function QrScannerDrawer({
  open,
  tenantTimezone,
  apiFetch,
  onClose,
  onRefreshBoard,
  onRegisterUndeclared,
}: QrScannerDrawerProps) {
  const { me } = useDashboard();
  const isAdmin = me.role === 'ADMIN' || me.role === 'SUPERADMIN';
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const verifyingRef = useRef(false);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [autoCheckIn, setAutoCheckIn] = useState(true);
  const [manualCode, setManualCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<QrVerifyResult | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  }, []);

  const verifyCode = useCallback(
    async (rawCode: string) => {
      const cleaned = rawCode.trim();
      if (!cleaned || verifyingRef.current) return;
      verifyingRef.current = true;
      setVerifying(true);
      setActionNotice(null);
      stopCamera();

      try {
        const res = await apiFetch<QrVerifyResult>('/access/verify', {
          method: 'POST',
          body: { code: cleaned, autoCheckIn },
        });
        setResult(res);
        setManualCode('');
        if (res.kind === 'VISIT' && res.status === 'CHECKED_IN_NOW') {
          await onRefreshBoard();
        }
      } catch (err) {
        // V10: the camera was stopped before the request; leave an explicit retry instead of a
        // permanent "Iniciando cámara…".
        const detail = err instanceof Error ? err.message : 'No se pudo validar el código QR.';
        setCameraError(`${detail} Revisa la conexión y reintenta.`);
        setActionNotice({ type: 'err', text: detail });
      } finally {
        verifyingRef.current = false;
        setVerifying(false);
      }
    },
    [apiFetch, autoCheckIn, onRefreshBoard, stopCamera],
  );

  const startCamera = useCallback(async () => {
    setCameraError(null);
    setResult(null);
    setActionNotice(null);

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        'Este navegador no permite abrir la cámara aquí (en celular requiere HTTPS). Puedes ingresar o pegar el código manualmente abajo.',
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);

      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        await video.play();
      }

      const scanFrame = () => {
        if (!streamRef.current || verifyingRef.current) return;
        const vid = videoRef.current;
        const canvas = canvasRef.current;
        if (vid && canvas && vid.readyState === vid.HAVE_ENOUGH_DATA && vid.videoWidth > 0) {
          canvas.width = vid.videoWidth;
          canvas.height = vid.videoHeight;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const decoded = jsQR(imgData.data, imgData.width, imgData.height, {
              inversionAttempts: 'dontInvert',
            });
            if (decoded?.data) {
              void verifyCode(decoded.data);
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(scanFrame);
      };

      rafRef.current = requestAnimationFrame(scanFrame);
    } catch (err) {
      stopCamera();
      const msg =
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Permiso de cámara denegado. Habilita el acceso a la cámara o ingresa el código manualmente.'
          : 'No se encontró cámara disponible en este dispositivo. Puedes ingresar el código o enlace manualmente abajo.';
      setCameraError(msg);
    }
  }, [stopCamera, verifyCode]);

  useEffect(() => {
    if (open) {
      void startCamera();
    } else {
      stopCamera();
      setResult(null);
      setActionNotice(null);
      setCameraError(null);
      setManualCode('');
    }
    return () => {
      stopCamera();
    };
  }, [open, startCamera, stopCamera]);

  useEffect(() => {
    if (!open || result || !cameraError) return;
    const onOnline = () => void startCamera();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [open, result, cameraError, startCamera]);

  async function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    if (!manualCode.trim()) return;
    await verifyCode(manualCode);
  }

  async function handleVisitCheckIn(
    visitId: string,
    extra: { skipParking?: boolean; overrideReason?: string } = {},
  ) {
    if (actionBusy) return;
    setActionBusy('checkin');
    setActionNotice(null);
    try {
      const updated = await apiFetch<{ parkingSpot?: number | null; checkInAt?: string | null }>(
        `/visits/${visitId}/check-in`,
        { method: 'POST', body: extra },
      );
      setResult((prev) =>
        prev && prev.kind === 'VISIT'
          ? {
              ...prev,
              valid: true,
              status: 'CHECKED_IN_NOW',
              message: updated.parkingSpot
                ? `Entrada registrada · Puesto de parqueadero #${updated.parkingSpot} asignado.`
                : 'Entrada registrada correctamente.',
              parkingSpot: updated.parkingSpot ?? prev.parkingSpot,
              checkInAt: updated.checkInAt ?? new Date().toISOString(),
              checkInError: undefined,
            }
          : prev,
      );
      await onRefreshBoard();
    } catch (err) {
      setActionNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo registrar la entrada.',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleEarlyOverride(visitId: string) {
    const reason = window.prompt('Motivo de la autorización de ingreso (mínimo 5 caracteres):')?.trim();
    if (!reason) return;
    await handleVisitCheckIn(visitId, { overrideReason: reason });
  }

  async function handleVisitCheckOut(visitId: string) {
    if (actionBusy) return;
    setActionBusy('checkout');
    setActionNotice(null);
    try {
      await apiFetch(`/visits/${visitId}/check-out`, { method: 'POST', body: {} });
      setResult((prev) =>
        prev && prev.kind === 'VISIT'
          ? {
              ...prev,
              valid: false,
              status: 'ALREADY_CHECKED_OUT',
              message: 'Salida registrada correctamente y puesto liberado.',
              checkOutAt: new Date().toISOString(),
            }
          : prev,
      );
      await onRefreshBoard();
    } catch (err) {
      setActionNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo registrar la salida.',
      });
    } finally {
      setActionBusy(null);
    }
  }

  async function handleOpenDoor(readerId: string, readerName: string) {
    setActionBusy(`door:${readerId}`);
    setActionNotice(null);
    try {
      const cmd = await apiFetch<{ id: string }>(`/access/readers/${readerId}/open`, {
        method: 'POST',
        body: { reason: 'Validación QR en garita' },
      });
      // La orden caduca a los 45 s: se espera el resultado real del lector antes de confirmar.
      setActionNotice({ type: 'ok', text: `Enviando orden de apertura a ${readerName}…` });
      const deadline = Date.now() + 50_000;
      let finalStatus = 'PENDING';
      let lastError: string | null = null;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = await apiFetch<{ status: string; lastError: string | null }>(`/access/commands/${cmd.id}`);
        finalStatus = st.status;
        lastError = st.lastError;
        if (st.status === 'ACKED' || st.status === 'FAILED' || st.status === 'EXPIRED') break;
      }
      if (finalStatus === 'ACKED') {
        setActionNotice({ type: 'ok', text: `Puerta abierta: ${readerName}.` });
      } else {
        setActionNotice({
          type: 'err',
          text:
            finalStatus === 'EXPIRED'
              ? `La orden a ${readerName} venció sin ejecutarse (¿gateway sin conexión?). Reintenta o abre manualmente.`
              : `No se confirmó la apertura de ${readerName}${lastError ? `: ${lastError}` : '.'}`,
        });
      }
    } catch (err) {
      setActionNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo abrir la puerta.',
      });
    } finally {
      setActionBusy(null);
    }
  }

  return (
    <HabitatDrawer
      open={open}
      title="Validar código QR"
      subtitle="Escanea pases de visitas o reservas de áreas comunales con la cámara del celular o tablet."
      onClose={onClose}
      width={480}
    >
      <div style={{ display: 'grid', gap: '16px' }}>
        {actionNotice && (
          <HabitatToast
            type={actionNotice.type}
            text={actionNotice.text}
            onClose={() => setActionNotice(null)}
          />
        )}

        {/* Auto check-in toggle for visits */}
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            padding: '10px 14px',
            borderRadius: '14px',
            background: '#faf8f5',
            border: '1px solid var(--border)',
            fontSize: '13px',
            fontWeight: 500,
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={autoCheckIn}
            onChange={(e) => setAutoCheckIn(e.target.checked)}
            style={{ width: '17px', height: '17px' }}
          />
          <span>Registrar entrada automática al escanear un pase de visita</span>
        </label>

        {/* Scan Result View */}
        {result ? (
          <div
            style={{
              borderRadius: '20px',
              padding: '20px',
              border: `2px solid ${result.valid ? '#2e8555' : '#c94a42'}`,
              background: result.valid ? '#edf7f1' : '#fdf0ee',
              display: 'grid',
              gap: '12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              {result.valid ? (
                <CheckCircle2 size={28} color="#1f7a53" style={{ flex: 'none' }} />
              ) : (
                <ShieldAlert size={28} color="#b7544d" style={{ flex: 'none' }} />
              )}
              <div>
                <div
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    letterSpacing: '0.07em',
                    textTransform: 'uppercase',
                    color: result.valid ? '#1f7a53' : '#b7544d',
                  }}
                >
                  {result.kind === 'VISIT' ? 'PASE DE VISITA' : 'RESERVA DE ÁREA COMUNAL'}
                </div>
                <div style={{ fontSize: '17px', fontWeight: 700, color: 'var(--foreground)' }}>
                  {result.message}
                </div>
              </div>
            </div>

            {result.kind === 'VISIT' && result.visitorName && (
              <div
                style={{
                  background: '#ffffff',
                  borderRadius: '14px',
                  padding: '12px 14px',
                  display: 'grid',
                  gap: '6px',
                  fontSize: '13.5px',
                }}
              >
                <div>
                  <strong>Visitante:</strong> {result.visitorName}{' '}
                  {result.nationalId ? `(${result.nationalId})` : ''}
                </div>
                {result.unitNumber && (
                  <div>
                    <strong>Unidad anfitriona:</strong> {result.unitNumber}
                  </div>
                )}
                {result.plate && (
                  <div>
                    <strong>Placa:</strong> {result.plate}
                  </div>
                )}
                <div>
                  <strong>Parqueadero:</strong>{' '}
                  {result.parkingSpot
                    ? `Puesto #${result.parkingSpot} asignado`
                    : result.needsParking
                      ? 'Solicitado (sin puesto asignado aún)'
                      : 'No requiere'}
                </div>
                {result.checkInAt && (
                  <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
                    Ingreso: {formatDateTimeInZone(result.checkInAt, tenantTimezone)}
                  </div>
                )}
                {result.warning === 'DUPLICATE_SCAN' && (
                  <div style={{ fontSize: '13px', color: '#b7544d', fontWeight: 700 }}>
                    ADVERTENCIA: este pase ya fue utilizado. Verifica la identidad antes de permitir otro ingreso.
                  </div>
                )}
                {result.checkInError && (
                  <div style={{ fontSize: '12.5px', color: '#b7544d', fontWeight: 600 }}>
                    Aviso: {result.checkInError}
                  </div>
                )}
              </div>
            )}

            {result.kind === 'RESERVATION' && result.reservationId && (
              <div
                style={{
                  background: '#ffffff',
                  borderRadius: '14px',
                  padding: '12px 14px',
                  display: 'grid',
                  gap: '6px',
                  fontSize: '13.5px',
                }}
              >
                <div>
                  <strong>Área(s):</strong> {result.amenities.join(' + ') || 'Área comunal'}
                </div>
                <div>
                  <strong>Unidad / Titular:</strong>{' '}
                  {result.unitNumber ? `Unidad ${result.unitNumber}` : 'Administración'}
                  {result.personName ? ` · ${result.personName}` : ''}
                </div>
                {result.declaredAttendees !== null && (
                  <div>
                    <strong>Asistentes autorizados:</strong> {result.declaredAttendees} persona(s)
                  </div>
                )}
                {result.startsAt && result.endsAt && (
                  <div style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
                    Horario: {formatDateTimeInZone(result.startsAt, tenantTimezone)} –{' '}
                    {formatDateTimeInZone(result.endsAt, tenantTimezone, { timeStyle: 'short' })}
                  </div>
                )}
              </div>
            )}

            {/* Quick contextual actions */}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {result.kind === 'VISIT' && result.visitId && result.status === 'VALID_PENDING' && (
                <button
                  type="button"
                  className="h-btn-success"
                  style={{ minHeight: '42px', flex: '1 1 auto' }}
                  disabled={actionBusy !== null}
                  onClick={() => void handleVisitCheckIn(result.visitId!)}
                >
                  <LogIn size={15} /> {actionBusy === 'checkin' ? 'Registrando…' : 'Registrar entrada'}
                </button>
              )}

              {result.kind === 'VISIT' && result.visitId && result.checkInError && (
                <button
                  type="button"
                  className="h-btn-outline"
                  style={{ minHeight: '42px', flex: '1 1 auto' }}
                  disabled={actionBusy !== null}
                  onClick={() => void handleVisitCheckIn(result.visitId!, { skipParking: true })}
                >
                  <LogIn size={15} /> Ingresar sin parqueadero
                </button>
              )}

              {result.kind === 'VISIT' && result.visitId && result.status === 'TOO_EARLY' && isAdmin && (
                <button
                  type="button"
                  className="h-btn-outline"
                  style={{ minHeight: '42px', flex: '1 1 auto' }}
                  disabled={actionBusy !== null}
                  onClick={() => void handleEarlyOverride(result.visitId!)}
                >
                  <LogIn size={15} /> Autorizar ingreso anticipado
                </button>
              )}

              {result.kind === 'VISIT' &&
                result.visitId &&
                (result.status === 'ALREADY_CHECKED_IN' || result.status === 'CHECKED_IN_NOW') && (
                  <button
                    type="button"
                    className="h-btn-danger"
                    style={{ minHeight: '42px', flex: '1 1 auto' }}
                    disabled={actionBusy !== null}
                    onClick={() => void handleVisitCheckOut(result.visitId!)}
                  >
                    <LogOut size={15} /> {actionBusy === 'checkout' ? 'Registrando…' : 'Registrar salida'}
                  </button>
                )}

              {result.kind === 'RESERVATION' &&
                result.valid &&
                result.readers.map((reader) => (
                  <button
                    key={reader.id}
                    type="button"
                    className="h-btn-success"
                    style={{ minHeight: '42px', flex: '1 1 auto' }}
                    disabled={actionBusy !== null}
                    onClick={() => void handleOpenDoor(reader.id, reader.name)}
                  >
                    <DoorOpen size={15} /> Abrir {reader.name}
                  </button>
                ))}

              {result.kind === 'RESERVATION' &&
                result.valid &&
                result.reservationId &&
                onRegisterUndeclared && (
                  <button
                    type="button"
                    className="h-btn-outline"
                    style={{ minHeight: '42px', flex: '1 1 auto' }}
                    onClick={() => {
                      onClose();
                      onRegisterUndeclared(result.reservationId!);
                    }}
                  >
                    <UserPlus size={15} /> Invitado extra
                  </button>
                )}

              <button
                type="button"
                className="h-btn-dark"
                style={{ minHeight: '42px', flex: '1 1 100%' }}
                onClick={() => void startCamera()}
              >
                <RefreshCw size={14} /> Escanear siguiente QR
              </button>
            </div>
          </div>
        ) : (
          /* Live Camera Viewfinder */
          <div style={{ display: 'grid', gap: '10px' }}>
            <div
              style={{
                position: 'relative',
                width: '100%',
                aspectRatio: '4 / 3',
                borderRadius: '18px',
                overflow: 'hidden',
                background: '#1c1917',
                border: '1px solid var(--border)',
                display: 'grid',
                placeItems: 'center',
              }}
            >
              <video
                ref={videoRef}
                playsInline
                muted
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover',
                  display: cameraActive ? 'block' : 'none',
                }}
              />
              <canvas ref={canvasRef} style={{ display: 'none' }} />

              {cameraActive ? (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    width: '62%',
                    aspectRatio: '1 / 1',
                    borderRadius: '18px',
                    border: '3px solid rgba(255, 255, 255, 0.85)',
                    boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.35)',
                    pointerEvents: 'none',
                  }}
                />
              ) : (
                <div style={{ textAlign: 'center', padding: '20px', color: '#e7e5e4', display: 'grid', gap: '10px', justifyItems: 'center' }}>
                  {cameraError ? <CameraOff size={32} color="#f87171" /> : <Camera size={32} color="#d6d3d1" />}
                  <div style={{ fontSize: '13px', maxWidth: '300px', lineHeight: 1.45 }}>
                    {cameraError ?? (verifying ? 'Validando código QR…' : 'Iniciando cámara…')}
                  </div>
                  {cameraError && (
                    <button
                      type="button"
                      className="h-btn-outline h-btn-sm"
                      onClick={() => void startCamera()}
                    >
                      <RefreshCw size={13} /> Reintentar cámara
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Manual code or URL fallback (works on desktop, broken screens, or USB scanners) */}
        <form
          onSubmit={handleManualSubmit}
          style={{
            display: 'grid',
            gap: '8px',
            paddingTop: '10px',
            borderTop: '1px solid var(--border)',
          }}
        >
          <label className="h-field">
            Validación manual (código numérico, ID lector o enlace del pase)
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                placeholder="Ej. 4829103847 o pegar enlace..."
                className="h-input"
                style={{ minHeight: '42px', flex: 1 }}
              />
              <button
                type="submit"
                className="h-btn-dark"
                style={{ minHeight: '42px' }}
                disabled={verifying || !manualCode.trim()}
              >
                <QrCode size={15} /> {verifying ? 'Validando…' : 'Validar'}
              </button>
            </div>
          </label>
        </form>

        <div className="h-drawer-footer">
          <button type="button" className="h-btn-outline" style={{ minHeight: '42px' }} onClick={onClose}>
            Cerrar
          </button>
        </div>
      </div>
    </HabitatDrawer>
  );
}

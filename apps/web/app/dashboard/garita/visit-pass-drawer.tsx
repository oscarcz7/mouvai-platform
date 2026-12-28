'use client';

import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, MessageCircle, QrCode } from 'lucide-react';
import { HabitatDrawer, HabitatToast } from '../../../components/habitat-ui';
import { formatDateTimeInZone } from '../../../lib/zoned-time';

export interface VisitPassData {
  visitId: string;
  tenantName: string;
  tenantLogoUrl?: string | null;
  timezone: string;
  unitNumber: string | null;
  visitorName: string;
  nationalId: string;
  plate: string | null;
  needsParking: boolean;
  parkingSpot: number | null;
  expectedAt: string;
  validUntil: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  status: 'PENDING' | 'TOO_EARLY' | 'CHECKED_IN' | 'CHECKED_OUT' | 'EXPIRED' | 'CANCELLED';
  qrDataUrl: string;
  passToken: string;
  passUrl: string;
  whatsappMessage: string;
  whatsappUrl: string;
}

const VISIT_STATUS_LABELS: Record<VisitPassData['status'], { label: string; bg: string; color: string }> = {
  PENDING: { label: 'Listo para ingresar', bg: '#e8f5ee', color: '#1f7a53' },
  CHECKED_IN: { label: 'Dentro del edificio', bg: '#e0f2fe', color: '#0369a1' },
  CHECKED_OUT: { label: 'Salida registrada', bg: '#f1f5f9', color: '#475569' },
  EXPIRED: { label: 'Expirado', bg: '#fee2e2', color: '#991b1b' },
  TOO_EARLY: { label: 'Aún no vigente', bg: '#fef3c7', color: '#92400e' },
  CANCELLED: { label: 'Cancelado', bg: '#fee2e2', color: '#991b1b' },
};

interface VisitPassDrawerProps {
  visitId: string | null;
  apiFetch: <T = unknown>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;
  onClose: () => void;
}

export function VisitPassDrawer({ visitId, apiFetch, onClose }: VisitPassDrawerProps) {
  const [pass, setPass] = useState<VisitPassData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadPass = useCallback(async () => {
    if (!visitId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<VisitPassData>(`/visits/${visitId}/pass`);
      setPass(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo generar el pase de visita.');
    } finally {
      setLoading(false);
    }
  }, [apiFetch, visitId]);

  useEffect(() => {
    if (!visitId) {
      setPass(null);
      setCopied(false);
      return;
    }
    void loadPass();
  }, [visitId, loadPass]);

  async function handleCopyLink() {
    if (!pass) return;
    try {
      await navigator.clipboard.writeText(pass.passUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('No se pudo copiar al portapapeles.');
    }
  }

  return (
    <HabitatDrawer
      open={visitId !== null}
      title="Pase QR de visita"
      subtitle="Comparte este enlace o QR con el residente/visitante para agilizar su entrada en garita."
      onClose={onClose}
      width={440}
    >
      {error && <HabitatToast type="err" text={error} onClose={() => setError(null)} />}
      {loading && !pass ? (
        <p style={{ color: 'var(--muted-foreground)', fontSize: '13.5px' }}>Generando pase QR…</p>
      ) : pass ? (
        <div style={{ display: 'grid', gap: '16px', marginTop: error ? '12px' : 0 }}>
          <div
            style={{
              padding: '16px',
              borderRadius: '18px',
              background: '#faf8f5',
              border: '1px solid var(--border)',
              display: 'grid',
              gap: '10px',
              justifyItems: 'center',
              textAlign: 'center',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  padding: '4px 10px',
                  borderRadius: '999px',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  background: VISIT_STATUS_LABELS[pass.status].bg,
                  color: VISIT_STATUS_LABELS[pass.status].color,
                }}
              >
                <QrCode size={12} /> {VISIT_STATUS_LABELS[pass.status].label}
              </span>
              {pass.unitNumber && (
                <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--muted-foreground)' }}>
                  Unidad {pass.unitNumber}
                </span>
              )}
            </div>

            <div style={{ fontSize: '17px', fontWeight: 700 }}>{pass.visitorName}</div>
            <div style={{ fontSize: '12.5px', color: 'var(--muted-foreground)' }}>
              Cédula {pass.nationalId}
              {pass.plate ? ` · Placa ${pass.plate}` : ''}
              {pass.parkingSpot ? ` · Puesto #${pass.parkingSpot}` : pass.needsParking ? ' · Con parqueadero' : ''}
            </div>

            <div
              style={{
                background: '#ffffff',
                padding: '12px',
                borderRadius: '16px',
                border: '1px solid var(--border)',
                marginTop: '4px',
              }}
            >
              <img
                src={pass.qrDataUrl}
                alt={`QR de visita para ${pass.visitorName}`}
                style={{ width: '210px', height: '210px', display: 'block' }}
              />
            </div>

            <div style={{ fontSize: '12px', color: 'var(--muted-foreground)' }}>
              Prevista: {formatDateTimeInZone(pass.expectedAt, pass.timezone)}
            </div>
          </div>

          <div style={{ display: 'grid', gap: '8px' }}>
            <a
              href={pass.whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="h-btn-success"
              style={{ width: '100%', minHeight: '42px' }}
            >
              <MessageCircle size={15} /> Compartir por WhatsApp
            </a>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <button
                type="button"
                className="h-btn-outline"
                style={{ minHeight: '40px' }}
                onClick={() => void handleCopyLink()}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? 'Enlace copiado' : 'Copiar enlace'}
              </button>
              <a
                href={pass.passUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-btn-outline"
                style={{ minHeight: '40px' }}
              >
                <ExternalLink size={14} /> Ver pase
              </a>
            </div>
          </div>

          <div className="h-drawer-footer">
            <button type="button" className="h-btn-outline" onClick={onClose}>
              Cerrar
            </button>
          </div>
        </div>
      ) : null}
    </HabitatDrawer>
  );
}

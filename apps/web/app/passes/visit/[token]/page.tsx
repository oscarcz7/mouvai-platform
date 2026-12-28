'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { CalendarDays, Car, CheckCircle2, Clock, QrCode, ShieldAlert, User } from 'lucide-react';

const API_URL = process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:4000';

interface PublicVisitPassData {
  tenantName: string;
  tenantLogoUrl?: string | null;
  timezone: string;
  unitNumber: string | null;
  visitorName: string | null;
  nationalId: string | null;
  plate: string | null;
  needsParking: boolean;
  parkingSpot: number | null;
  expectedAt: string;
  validUntil: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  status: 'PENDING' | 'TOO_EARLY' | 'CHECKED_IN' | 'CHECKED_OUT' | 'EXPIRED' | 'CANCELLED';
  isExpired: boolean;
  isCancelled?: boolean;
  qrDataUrl: string | null;
}

const STATUS_BANNER: Record<
  PublicVisitPassData['status'],
  { label: string; bg: string; color: string; hint: string }
> = {
  PENDING: {
    label: 'Pase listo para ingresar',
    bg: '#e8f5ee',
    color: '#1f7a53',
    hint: 'Muestra este código QR en garita para registrar tu ingreso.',
  },
  TOO_EARLY: {
    label: 'Pase aún no vigente',
    bg: '#fef3c7',
    color: '#92400e',
    hint: 'Tu pase es válido desde poco antes de la hora prevista. Presenta este QR a tu llegada.',
  },
  CANCELLED: {
    label: 'Visita cancelada',
    bg: '#fee2e2',
    color: '#991b1b',
    hint: 'Esta visita fue cancelada. Solicita al residente un nuevo registro.',
  },
  CHECKED_IN: {
    label: 'Ingreso registrado',
    bg: '#e0f2fe',
    color: '#0369a1',
    hint: 'Tu ingreso ya fue registrado en garita. Puedes mostrar este QR al salir si te lo solicitan.',
  },
  CHECKED_OUT: {
    label: 'Visita finalizada',
    bg: '#f1f5f9',
    color: '#475569',
    hint: 'La salida de esta visita ya fue registrada.',
  },
  EXPIRED: {
    label: 'Pase expirado',
    bg: '#fee2e2',
    color: '#991b1b',
    hint: 'Este pase ya no está vigente. Solicita al residente un nuevo registro de visita.',
  },
};

export default function PublicVisitPassPage() {
  const params = useParams<{ token: string }>();
  const token = params?.token;
  const [pass, setPass] = useState<PublicVisitPassData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    fetch(`${API_URL}/visits/passes/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as PublicVisitPassData & { message?: string };
        if (!res.ok) throw new Error(data.message ?? 'Pase de visita no disponible.');
        setPass(data);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'No se pudo cargar el pase de visita.');
      });
  }, [token]);

  if (error) {
    return (
      <main
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: '24px',
          background: '#f1f5f9',
        }}
      >
        <div
          style={{
            maxWidth: '420px',
            width: '100%',
            background: '#fff',
            borderRadius: '20px',
            padding: '28px',
            textAlign: 'center',
            boxShadow: '0 12px 32px rgba(15, 23, 42, 0.08)',
          }}
        >
          <ShieldAlert size={36} color="#dc2626" style={{ margin: '0 auto 12px' }} />
          <h1 style={{ fontSize: '19px', fontWeight: 700, margin: 0 }}>Pase no válido</h1>
          <p style={{ color: '#64748b', fontSize: '14px', marginTop: '8px' }}>{error}</p>
        </div>
      </main>
    );
  }

  if (!pass) {
    return (
      <main
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          background: '#f1f5f9',
          color: '#475569',
        }}
      >
        Cargando tu pase de visita…
      </main>
    );
  }

  const tz = pass.timezone || 'America/Guayaquil';
  const dateText = new Date(pass.expectedAt).toLocaleDateString('es-EC', {
    timeZone: tz,
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const timeText = new Date(pass.expectedAt).toLocaleTimeString('es-EC', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const statusInfo = STATUS_BANNER[pass.status];

  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: '20px',
        background: 'linear-gradient(160deg, #1f1c18 0%, #312b24 52%, #473e34 100%)',
      }}
    >
      <article
        style={{
          width: '100%',
          maxWidth: '430px',
          background: '#ffffff',
          borderRadius: '24px',
          overflow: 'hidden',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.35)',
        }}
      >
        <header
          style={{
            background: '#28251f',
            color: '#ffffff',
            padding: '22px 24px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '12px',
          }}
        >
          <div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '11.5px',
                letterSpacing: '0.09em',
                color: '#d6c7b8',
                fontWeight: 600,
              }}
            >
              <QrCode size={14} /> PASE DIGITAL DE VISITA
            </div>
            <h1 style={{ fontSize: '22px', fontWeight: 700, margin: '6px 0 2px' }}>
              {pass.visitorName ?? 'Pase de visita'}
            </h1>
            <div style={{ fontSize: '13px', color: '#e5ddd4' }}>
              {pass.tenantName}
              {pass.unitNumber ? ` · Unidad ${pass.unitNumber}` : ''}
            </div>
          </div>
          {pass.tenantLogoUrl && (
            <img
              src={pass.tenantLogoUrl}
              alt={pass.tenantName}
              style={{
                width: '48px',
                height: '48px',
                borderRadius: '12px',
                objectFit: 'cover',
                background: '#ffffff',
                border: '1px solid rgba(255,255,255,0.2)',
                flexShrink: 0,
              }}
            />
          )}
        </header>

        <section style={{ padding: '20px 24px', display: 'grid', gap: '12px', fontSize: '14px', color: '#1e293b' }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              padding: '6px 12px',
              borderRadius: '999px',
              background: statusInfo.bg,
              color: statusInfo.color,
              fontSize: '12.5px',
              fontWeight: 600,
              width: 'fit-content',
            }}
          >
            <CheckCircle2 size={14} /> {statusInfo.label}
          </div>

          {pass.nationalId && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <User size={16} color="#64748b" />
              <span>
                Documento: <strong style={{ fontFamily: 'monospace' }}>{pass.nationalId}</strong>
              </span>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <CalendarDays size={16} color="#64748b" />
            <span style={{ textTransform: 'capitalize', fontWeight: 600 }}>{dateText}</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Clock size={16} color="#64748b" />
            <span>
              Hora prevista: <strong>{timeText}</strong>
            </span>
          </div>

          {(pass.plate || pass.needsParking || pass.parkingSpot) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Car size={16} color="#64748b" />
              <span>
                {pass.plate ? `Placa ${pass.plate}` : 'Vehículo'}
                {pass.parkingSpot
                  ? ` · Puesto asignado #${pass.parkingSpot}`
                  : pass.needsParking
                    ? ' · Solicita parqueadero de visitas'
                    : ''}
              </span>
            </div>
          )}
        </section>

        <section
          style={{
            borderTop: '1px dashed #cbd5e1',
            padding: '24px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '10px',
            background: '#faf8f5',
          }}
        >
          {pass.qrDataUrl ? (
            <>
              <div
                style={{
                  background: '#ffffff',
                  padding: '12px',
                  borderRadius: '16px',
                  border: '1px solid #e2e8f0',
                }}
              >
                <img
                  src={pass.qrDataUrl}
                  alt="Código QR de acceso para visita"
                  style={{ width: '240px', height: '240px', display: 'block' }}
                />
              </div>
              <p style={{ margin: '4px 0 0', fontSize: '12.5px', color: '#475569', textAlign: 'center' }}>
                {statusInfo.hint}
              </p>
            </>
          ) : (
            <p style={{ margin: 0, fontSize: '13.5px', color: '#475569', textAlign: 'center' }}>
              {statusInfo.hint}
            </p>
          )}
        </section>
      </article>
    </main>
  );
}

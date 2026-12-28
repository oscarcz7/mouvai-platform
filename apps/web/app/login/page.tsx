'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Building2 } from 'lucide-react';
import { PLATFORM_NAME } from '../../lib/brand';
import { ApiClientError, authApi } from '../../lib/api/auth';
import { setStoredAccessToken } from '../../lib/api/session';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [needsTotp, setNeedsTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const expired = params.get('expired');
    if (expired === 'idle') {
      setNotice('Tu sesión se cerró por inactividad. Inicia sesión nuevamente.');
    } else if (expired) {
      setNotice('Tu sesión ha expirado. Inicia sesión nuevamente.');
    }
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await authApi.login({
        email,
        password,
        ...(needsTotp && !useRecovery && totpCode ? { totpCode } : {}),
        ...(needsTotp && useRecovery && recoveryCode ? { recoveryCode: recoveryCode.trim() } : {}),
      });

      if (res.requires2faSetup && res.setupToken) {
        sessionStorage.setItem('mouvai_setup_token', res.setupToken);
        router.push('/setup-2fa');
        return;
      }

      if (res.accessToken && res.user) {
        setStoredAccessToken(res.accessToken);
        if (res.user.tenants[0]) {
          sessionStorage.setItem('mouvai_tenant_id', res.user.tenants[0].id);
        }
        router.push(res.user.role === 'GUARD' ? '/dashboard/garita' : '/dashboard');
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'TOTP_REQUIRED') {
        setNeedsTotp(true);
        setError(null);
      } else if (err instanceof ApiClientError) {
        setError(err.message);
      } else {
        setError('No se pudo conectar con el servidor.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '22px' }}>
          <span className="brand-symbol">
            <Building2 size={20} />
          </span>
          <span style={{ fontSize: '22px', fontWeight: 700, letterSpacing: '-1px' }}>
            {PLATFORM_NAME}<span className="brand-period">.</span>
          </span>
        </div>

        <h1 style={{ margin: '0 0 6px', fontSize: '22px', letterSpacing: '-0.5px' }}>Iniciar sesión</h1>
        <p style={{ margin: '0 0 22px', fontSize: '13px', color: 'var(--color-text-muted)' }}>
          Plataforma de Gestión Residencial — Acceso interno
        </p>

        {notice && (
          <div
            role="status"
            style={{
              padding: '10px 12px',
              marginBottom: '16px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--color-warning-bg, rgba(217, 119, 6, 0.12))',
              color: 'var(--color-warning, #b45309)',
              fontSize: '13px',
              fontWeight: 500,
            }}
          >
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '14px' }}>
          <label htmlFor="login-email" style={{ display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 500 }}>
            Correo electrónico
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="usuario@ejemplo.com"
              style={{
                padding: '11px 13px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-bg)',
                color: 'var(--color-text)',
              }}
            />
          </label>

          <label htmlFor="login-password" style={{ display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 500 }}>
            Contraseña
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{
                padding: '11px 13px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--color-border)',
                backgroundColor: 'var(--color-bg)',
                color: 'var(--color-text)',
              }}
            />
          </label>

          {needsTotp && (
            <div style={{ display: 'grid', gap: '8px' }}>
              {!useRecovery ? (
                <label htmlFor="login-totp" style={{ display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 500 }}>
                  Código de verificación (6 dígitos)
                  <input
                    id="login-totp"
                    name="totpCode"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    autoFocus
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="000000"
                    style={{
                      padding: '11px 13px',
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--color-primary)',
                      backgroundColor: 'var(--color-bg)',
                      color: 'var(--color-text)',
                      letterSpacing: '4px',
                    }}
                  />
                  <span style={{ fontSize: '12px', fontWeight: 400, color: 'var(--color-text-muted)' }}>
                    Credenciales verificadas. Ingresa el código de tu aplicación autenticadora para entrar.
                  </span>
                </label>
              ) : (
                <label htmlFor="login-recovery" style={{ display: 'grid', gap: '6px', fontSize: '13px', fontWeight: 500 }}>
                  Código de recuperación 2FA
                  <input
                    id="login-recovery"
                    name="recoveryCode"
                    type="text"
                    autoComplete="off"
                    required
                    autoFocus
                    value={recoveryCode}
                    onChange={(e) => setRecoveryCode(e.target.value)}
                    placeholder="XXXX-XXXX"
                    style={{
                      padding: '11px 13px',
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--color-primary)',
                      backgroundColor: 'var(--color-bg)',
                      color: 'var(--color-text)',
                      fontFamily: 'monospace',
                      letterSpacing: '2px',
                    }}
                  />
                  <span style={{ fontSize: '12px', fontWeight: 400, color: 'var(--color-text-muted)' }}>
                    Usa uno de tus códigos de recuperación de un solo uso guardados al activar 2FA.
                  </span>
                </label>
              )}
              <button
                type="button"
                onClick={() => {
                  setUseRecovery((prev) => !prev);
                  setError(null);
                }}
                style={{
                  justifySelf: 'start',
                  padding: 0,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--color-primary)',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textDecoration: 'underline',
                }}
              >
                {useRecovery ? 'Usar código de la app autenticadora' : '¿Perdiste el autenticador? Usar código de recuperación'}
              </button>
            </div>
          )}

          {error && (
            <div
              role="alert"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--color-danger-bg)',
                color: 'var(--color-danger)',
                fontSize: '13px',
                fontWeight: 500,
              }}
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            style={{
              padding: '12px 16px',
              borderRadius: '999px',
              border: 'none',
              backgroundColor: 'var(--color-dark)',
              color: '#ffffff',
              fontWeight: 600,
              cursor: 'pointer',
              marginTop: '4px',
            }}
          >
            {loading ? 'Verificando...' : needsTotp ? 'Verificar y entrar' : 'Continuar'}
          </button>
        </form>

        <div style={{ marginTop: '18px', fontSize: '13px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <a
            href={process.env['NEXT_PUBLIC_SITE_URL'] ?? 'http://localhost:3001'}
            style={{ color: 'var(--color-text-muted)', textDecoration: 'none', fontWeight: 500 }}
          >
            ← Volver al sitio
          </a>
          <Link href="/forgot-password" style={{ color: 'var(--color-primary)', textDecoration: 'none', fontWeight: 500 }}>
            ¿Olvidaste tu contraseña?
          </Link>
        </div>
      </section>
    </main>
  );
}

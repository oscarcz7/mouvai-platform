# Variables de entorno (Render + Vercel + Neon)

Ninguna variable con secreto se versiona. `render.yaml` declara los nombres; los valores se cargan en el panel de cada plataforma.
En producción la API **no arranca** si falta o es débil alguno de los marcados con (*): lo valida `assertRequiredSecrets()` al iniciar y lista los problemas sin mostrar valores.

## API (Render)

| Variable | Obligatoria | Notas |
| --- | --- | --- |
| `NODE_ENV` | sí | `production` |
| `DATABASE_URL` (*) | sí | Neon, rol `mouvai_app` (NOBYPASSRLS), `?sslmode=require`. Para colas y reconexión tras el autosuspend usa la cadena directa o `connect_timeout=15`. |
| `DATABASE_MIGRATION_URL` | sí en Render (preDeploy) | Rol dueño, conexión directa (sin `-pooler`). |
| `JWT_SECRET` (*) | sí | `openssl rand -hex 32`, mínimo 16 caracteres, no el valor de ejemplo. |
| `FIELD_ENCRYPTION_KEY` (*) | sí | `openssl rand -base64 32` (32 bytes). No se puede rotar sin re-cifrar datos: guardar copia segura. |
| `PASS_SIGNING_SECRET` (*) | sí | `openssl rand -hex 32`. Firma de pases y QR. |
| `DOCUMENT_DOWNLOAD_SECRET` (*) | sí | `openssl rand -hex 32`. Distinto de los demás. |
| `GATEWAY_API_TOKEN` | no en prod | Cada edificio usa su propio token de gateway. |
| `WEB_URL`, `PUBLIC_WEB_URL` | sí | URL pública del web (CORS y enlaces). |
| `WORKER_ENABLED` | no | `true` por defecto. `false` deja la instancia solo encolando (separar worker). |
| `PGBOSS_POOL_MAX` | no | Pool de pg-boss (5 por defecto). |
| `DB_CONNECT_ATTEMPTS` | no | Reintentos de conexión inicial mientras Neon despierta (5 por defecto). |
| `PROOF_STORAGE_DRIVER` | no | `db` (único hoy). |
| `SENTRY_DSN` | recomendado | |
| `WA_*`, `ANTHROPIC_API_KEY` | si usa WhatsApp/IA | Ver `docs/guia-setup-meta-whatsapp.md`. |
| `COOKIE_SAME_SITE` | sí | `lax` con dominio propio; `none` con `onrender.com`. |

## Web (Vercel)

`NEXT_PUBLIC_API_URL` (URL pública de la API; entra en el CSP en build) y `NEXT_PUBLIC_PLATFORM_NAME`. Ajustes del monorepo en `apps/web/vercel.json`; Root Directory `apps/web`, Node 22.x.

## CI/CD (GitHub, Settings → Secrets and variables)

| Nombre | Tipo | Uso |
| --- | --- | --- |
| `RENDER_DEPLOY_HOOK_URL` | secret | Deploy hook de Render (no lo imprimas). |
| `API_BASE_URL` | variable | URL pública de la API, para verificar `/health` tras desplegar. |
| `NEON_API_KEY`, `NEON_PROJECT_ID` | secret / variable | Rama de respaldo antes de migrar (`infra/scripts/neon-branch.sh`). |

## Gateway del edificio (`.env` del equipo en el edificio, no en Render)

Plantilla completa: `apps/gateway/packaging/.env.example`. Guía: `docs/guia-prueba-gateway-edificio.md`.

| Variable | Obligatoria | Notas |
| --- | --- | --- |
| `GATEWAY_API_URL` | sí | URL pública de la API; `https://` obligatorio (http solo localhost). |
| `GATEWAY_API_TOKEN` | sí | Token por edificio (Acceso → Rotar token del Edge Gateway). |
| `GATEWAY_MODE` | sí | `hikvision` en producción; `fake` para pruebas sin lector. |
| `HIKVISION_USER`, `HIKVISION_PASS` | en `hikvision` | Usuario ISAPI dedicado, no `admin`. |
| `GATEWAY_READERS_FILE` / `GATEWAY_READER_ALLOWLIST` | en `hikvision` | Lectores permitidos (IP, puerto, código, huella TLS). |
| `GATEWAY_ALLOW_REMOTE_OPEN` | no | `false` por defecto; `true` habilita "Abrir puerta" desde la nube. |
| `GATEWAY_EVENTS_ENABLED`, `GATEWAY_EVENTS_POLL_MS`, `GATEWAY_STATE_FILE` | no | Envío de eventos de acceso con cola local y cursor. |
| `GATEWAY_FAKE_SCAN_FILE` | no | Solo `fake`: archivo JSONL; cada línea simula un escaneo. |

## Pruebas locales (`pnpm smoke:e2e`, `pnpm demo:seed`)

El smoke lee `DATABASE_URL` y `DATABASE_MIGRATION_URL` del entorno o de `.env` (solo esas dos) y se niega a correr si no apuntan a `localhost`. Genera secretos efímeros para la API hija y no le pasa `ANTHROPIC_API_KEY` ni `WA_ACCESS_TOKEN`: no llama a servicios externos.

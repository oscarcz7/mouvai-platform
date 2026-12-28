# Checklist de producción (Vercel + Render + Neon)

Marca cada casilla en orden. Detalle paso a paso: `docs/guia-despliegue-piloto.md`. Variables: `docs/variables-entorno.md`. Operación: `docs/runbook-produccion.md`. Gateway en el edificio: `docs/guia-prueba-gateway-edificio.md`.

> Regla: **nunca** pegues secretos en chats, tickets ni commits. Cada valor se carga directo en el panel de la plataforma y se guarda una copia en el gestor de contraseñas.

## 0. Antes de tocar producción (en tu computadora)

- [ ] `pnpm typecheck && pnpm test && pnpm test:int && pnpm build` en verde.
- [ ] `pnpm smoke:e2e` termina en `SMOKE E2E: TODO OK` (API real + Postgres local + gateway fake).
- [ ] Secretos generados (solo tú los ves; mínimo 16 caracteres y distintos entre sí):
  - `JWT_SECRET`: `openssl rand -hex 32`
  - `PASS_SIGNING_SECRET`: `openssl rand -hex 32`
  - `DOCUMENT_DOWNLOAD_SECRET`: `openssl rand -hex 32`
  - `FIELD_ENCRYPTION_KEY`: `openssl rand -base64 32` (**no se puede rotar sin re-cifrar**; guarda copia fuera de las plataformas)
  - `WA_VERIFY_TOKEN`: `openssl rand -hex 24`

## 1. Neon (base de datos)

- [ ] Proyecto en la misma región que Render (US East / Virginia).
- [ ] Rol de la app creado **por SQL** (no con el botón *Add role*): `CREATE ROLE mouvai_app LOGIN PASSWORD '...' NOBYPASSRLS;` con los `GRANT` del paso 1.2 de la guía piloto.
- [ ] Verificación obligatoria: `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='mouvai_app';` → `f | f`. Si sale `true`, la seguridad por edificio **no** funciona: no continúes.
- [ ] Extensiones: `pgcrypto`, `btree_gist` (anti doble reserva), `vector` si se usa el manual con búsqueda semántica. Esquema `pgboss` con permisos para `mouvai_app`.
- [ ] Dos cadenas de conexión guardadas: **directa** del dueño (`DATABASE_MIGRATION_URL`, sin `-pooler`, `?sslmode=require`) y de la app (`DATABASE_URL`, rol `mouvai_app`, `?sslmode=require&connection_limit=5&pool_timeout=20&connect_timeout=15`).
- [ ] **Backups y PITR**: revisa la ventana de restauración de tu plan (el plan Free es corta). Crea una rama manual `pre-go-live-AAAAMMDD` justo antes de la primera migración y antes de cada despliegue con migraciones (el workflow `deploy-render.yml` la crea sola si cargas `NEON_API_KEY` y `NEON_PROJECT_ID`). Ensaya una restauración una vez (`docs/runbook-produccion.md` §8.2).
- [ ] Migraciones aplicadas con el rol dueño: `DATABASE_URL="<directa-dueño>" ./node_modules/.bin/prisma migrate deploy --schema=prisma/schema.prisma` (Render lo hace en cada despliegue con `preDeployCommand`).

## 2. Render (API)

- [ ] Servicio creado desde `render.yaml` (Blueprint). **Plan Starter (always-on)**: el plan Free se duerme y detiene colas, crons (alícuotas, expiraciones, vigilancia del gateway) y reintentos de WhatsApp. Si por ahora usas Free, configura un monitor externo que llame a `/health` cada 10 minutos y asume que los crons se retrasan.
- [ ] `healthCheckPath` = `/health`. `WORKER_ENABLED=true` (una sola instancia).
- [ ] Variables (panel *Environment*; `sync: false` en el blueprint las pide):

| Variable | Valor |
| --- | --- |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | cadena de `mouvai_app` |
| `DATABASE_MIGRATION_URL` | cadena directa del dueño |
| `JWT_SECRET`, `PASS_SIGNING_SECRET`, `DOCUMENT_DOWNLOAD_SECRET`, `FIELD_ENCRYPTION_KEY` | los generados en el paso 0 |
| `WEB_URL`, `PUBLIC_WEB_URL` | URL pública del web (sin barra final); `WEB_URL` admite varias separadas por coma |
| `COOKIE_SAME_SITE` | `lax` con dominio propio (mismo sitio), `none` si web y API están en dominios distintos |
| `SENTRY_DSN` | DSN del proyecto de Sentry |
| `WA_PHONE_NUMBER_ID`/`WA_WABA_ID`, `WA_ACCESS_TOKEN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN` | de Meta (sección 5) |
| `ANTHROPIC_API_KEY`, `WA_AGENT_MODEL`, `WA_EXTRACT_MODEL` | solo si usas el bot |

- [ ] La API **no arranca** si falta o es débil un secreto crítico (lo valida al iniciar y lo dice en el log sin mostrar valores). Si el despliegue falla por eso, es lo esperado: corrige la variable.
- [ ] Deploy hook en GitHub: secreto `RENDER_DEPLOY_HOOK_URL` y variable `API_BASE_URL`.
- [ ] Primer despliegue verde y `GET <API>/ready` → `{"status":"ready","database":"ok"}`.

## 3. Vercel (web)

- [ ] Proyecto con Root Directory `apps/web`, Node 22.x (ajustes en `apps/web/vercel.json`).
- [ ] Variables: `NEXT_PUBLIC_API_URL` = URL pública de la API (entra al CSP en el **build**: si cambia, vuelve a desplegar) y `NEXT_PUBLIC_PLATFORM_NAME`.
- [ ] El navegador solo guarda la sesión en memoria y una cookie `httpOnly` de refresco: prueba login, recargar (F5) y que la sesión se mantenga.

## 4. Dominios

- [ ] Dominio del web en Vercel y de la API en Render (recomendado: mismo dominio raíz, p. ej. `app.tudominio.com` y `api.tudominio.com`, para poder usar `COOKIE_SAME_SITE=lax`).
- [ ] DNS propagado y certificado HTTPS activo en ambos.
- [ ] Actualiza `WEB_URL`/`PUBLIC_WEB_URL` (Render) y `NEXT_PUBLIC_API_URL` (Vercel) con las URLs finales y redespliega ambos.
- [ ] `PUBLIC_WEB_URL` correcto: es la base de los enlaces `/passes/...` que reciben residentes y visitas.

## 5. Meta / WhatsApp (solo si el edificio usa el bot)

Guía completa: `docs/guia-setup-meta-whatsapp.md`.

- [ ] App de producción de Meta y usuario del sistema con token **sin vencimiento** (no el token de prueba de 24 h).
- [ ] Webhook: URL `https://<API>/webhooks/whatsapp`, token de verificación = `WA_VERIFY_TOKEN`, suscrito al campo `messages`. Meta debe poder verificar la URL (la API tiene que estar arriba).
- [ ] `WA_APP_SECRET` = *App Secret* de esa app (firma de cada mensaje).
- [ ] Plantillas de utilidad aprobadas (`es`): fuera de la ventana de 24 h solo se puede escribir con plantilla. Aprobación: 2 a 7 días hábiles, inícialo antes.
- [ ] El número de cada edificio se asocia en la base (`tenants.whatsapp_phone_number_id`), no en variables.
- [ ] Prueba: desde un WhatsApp registrado en el catastro escribe "Hola"; el bot responde. Revisa en Meta → Webhooks que los envíos den 200.

## 6. Usuarios y datos del edificio

- [ ] Edificio real: `pnpm --filter @mouvai/api seed` (idempotente) con `DATABASE_URL` directa del dueño, y catastro real (`docs/runbook-produccion.md` §5).
- [ ] Primer SUPERADMIN: `staff:create -- --email ... --name "..." --role SUPERADMIN` (la contraseña temporal sale **una vez** en consola). Luego `ADMIN`, `ACCOUNTANT` y `GUARD` con `--tenant <código>`.
- [ ] Cada usuario configura 2FA en su primer ingreso (obligatoria) y guarda sus códigos de recuperación.
- [ ] Segregación: el Contador aprueba comprobantes; quien los sube no los aprueba. Prueba con dos usuarios.
- [ ] **No** cargues el edificio `demo` ni `smoke-*` en producción (`demo:seed` rechaza `NODE_ENV=production`).

## 7. Monitoreo y alertas

- [ ] Sentry recibe eventos (provoca un error controlado en staging).
- [ ] Monitor externo (UptimeRobot o Better Stack) a `GET <API>/health` cada 5 min (cada 10 si estás en plan Free) y a `GET <API>/ready`; alerta por correo/WhatsApp al responsable.
- [ ] Alertas internas: el sistema registra `GATEWAY_OFFLINE_ALERT` cuando el gateway lleva más de 10 minutos sin heartbeat y `GATEWAY_REVOKE_FAILED_FINAL` si no se puede revocar una credencial. Revisa la auditoría semanalmente.
- [ ] Logs de Render sin PII: busca `wa.enqueue_failed`, `queue.enqueue_dropped`, `billing.notify_failed`.

## 8. Pruebas de humo contra la URL real

Solo lectura, sin credenciales (no crea datos):

```bash
bash infra/scripts/post-deploy-smoke.sh https://<API> https://<WEB>
```
Debe terminar en `Smoke post-deploy: TODO OK` (verifica `/health`, `/ready`, rutas protegidas, webhook, pase inválido, cabeceras de seguridad y CORS).

Pruebas manuales con usuarios reales (15 min):

- [ ] Login con 2FA del SUPERADMIN y del ADMIN del edificio; recargar mantiene la sesión.
- [ ] Reserva de punta a punta en una unidad de prueba de administración: simular, crear, subir comprobante, aprobar como Contador, abrir el ticket (`/passes/...` en el celular con QR) y luego **cancelarla**.
- [ ] Visita: registrar, check-in, check-out desde Garita.
- [ ] Mensaje de WhatsApp real recibido y respondido.

## 9. Gateway del edificio apuntando a la API pública

- [ ] Token del gateway por edificio: Acceso → **Rotar token del Edge Gateway** (lo ve el Administrador una sola vez).
- [ ] En el equipo del edificio, `.env`: `GATEWAY_API_URL=https://<API>` (https obligatorio), `GATEWAY_API_TOKEN=ngw_...`, `GATEWAY_MODE=hikvision`, usuario ISAPI y `GATEWAY_READERS_FILE` (ver `apps/gateway/readers.json`).
- [ ] El token compartido `GATEWAY_API_TOKEN` de la API **no se usa en producción** (cada edificio tiene el suyo).
- [ ] Sigue `docs/guia-prueba-gateway-edificio.md` hasta firmar el checklist de aceptación.

## 10. Plan de vuelta atrás

- [ ] Rollback de código en Render (*Deploys → Rollback*); las migraciones son aditivas.
- [ ] Rollback de datos con la rama de Neon `pre-migrate-*` o PITR (`docs/runbook-produccion.md` §8.2).
- [ ] El gateway caído no rompe nada: los QR ya cargados siguen abriendo sin internet.

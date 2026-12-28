# Runbook de puesta en producción

Pasos que Terraform y el pipeline **no** hacen solos. Se ejecutan en orden la primera vez que se levanta un ambiente (stg o prd). Validado el 2026-11-27 con las imágenes de producción contra una base vacía.

## 1. Infraestructura base

1. `infra/bootstrap`: `terraform apply`. Configurar en GitHub las variables `GCP_WIF_PROVIDER`, `GCP_DEPLOYER_SA` (staging) y `GCP_DEPLOYER_SA_PRD` (producción). Dar a cada cuenta de servicio `roles/run.developer`, `roles/artifactregistry.writer` y `roles/iam.serviceAccountUser` **solo** en su proyecto.
2. En GitHub, el environment `production` debe exigir revisores, y los tags `v*` deben ser tags protegidos.
3. `infra/envs/<env>`: `terraform apply` (crea Cloud SQL, bucket, Secret Manager y los servicios de Cloud Run).
4. Cargar los valores de los secretos en Secret Manager:

| Secreto | Valor |
| --- | --- |
| `DATABASE_URL` | `postgresql://noah_app:<clave>@localhost/noah?host=/cloudsql/<connection_name>` |
| `DATABASE_MIGRATION_URL` | igual que la anterior, pero con el usuario `noah_owner` |
| `JWT_SECRET` | `openssl rand -hex 32` |
| `FIELD_ENCRYPTION_KEY` | `openssl rand -base64 32`. **No se puede rotar** sin volver a cifrar los datos. Guardar copia segura fuera de GCP. |
| `PASS_SIGNING_SECRET` | `openssl rand -hex 32` |
| `GATEWAY_API_TOKEN` | cualquier valor aleatorio. En producción **no se usa**: cada edificio tiene su propio token. |
| `SENTRY_DSN` | DSN del proyecto en Sentry |
| `WA_ACCESS_TOKEN` | Token del usuario del sistema `noah-platform-bot` con vencimiento *Nunca* (no el de API Setup, que vence en 24 h) |
| `WA_APP_SECRET` | App Secret de la app de producción (Configuración de la app → Básica) |
| `WA_VERIFY_TOKEN` | Cadena aleatoria (`openssl rand -hex 24`); debe coincidir con la configuración del webhook en Meta |

Variables normales del API: `WA_WABA_ID` (identificador de la cuenta de mensajes). El número de cada edificio no va en variables: se guarda en `tenants.whatsapp_phone_number_id`.

## 2. Roles de base de datos (Cloud SQL)

La aplicación **debe** conectarse con un rol sin `BYPASSRLS` que no sea dueño de las tablas. Si no, la Row-Level Security no protege nada. Conectado como el usuario administrador de Cloud SQL:

```sql
CREATE ROLE noah_owner LOGIN PASSWORD '<clave-owner>';
CREATE ROLE noah_app   LOGIN PASSWORD '<clave-app>' NOBYPASSRLS;
GRANT ALL ON DATABASE noah TO noah_owner;
ALTER SCHEMA public OWNER TO noah_owner;
GRANT CONNECT ON DATABASE noah TO noah_app;
GRANT USAGE ON SCHEMA public TO noah_app;
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION noah_app;
-- Conectado como noah_owner:
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
ALTER DEFAULT PRIVILEGES FOR ROLE noah_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO noah_app;
ALTER DEFAULT PRIVILEGES FOR ROLE noah_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO noah_app;
```

Los privilegios por defecto deben existir **antes** de la primera migración. Si las tablas ya se crearon sin ellos, la API responde `permission denied` (500 en el login). En ese caso, conectado como `noah_owner`:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO noah_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO noah_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs, staff_auth_audits FROM noah_app;
```

Verificación: `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='noah_app';` debe dar `f | f`.

## 2 bis. Canal de WhatsApp (solo si el edificio lo usa)

1. Crear la app de producción y el usuario del sistema dentro del portafolio de la empresa. No reutilizar la app de desarrollo.
2. Suscribir la app a la cuenta de WhatsApp de producción:
   `POST https://graph.facebook.com/<versión>/<WA_WABA_ID>/subscribed_apps` con el token del usuario del sistema.
3. En Meta → WhatsApp → Configuración → Webhook: URL `https://api.<dominio>/webhooks/whatsapp`, el verify token de Secret Manager, y suscribirse al campo `messages`.
4. Asignar el número al edificio:
   `UPDATE tenants SET whatsapp_phone_number_id = '<phone_number_id>' WHERE code = '<edificio>';`
5. Verificar que `GET /webhooks/whatsapp` con el token correcto responda el challenge, y que un mensaje de prueba aparezca en `wa_messages`.

## 3. Primer despliegue

1. Push a `main`: corre el CI, construye las imágenes, ejecuta el job `noah-api-migrate` (Prisma va dentro de la imagen) y despliega.
2. Producción: crear el tag `vX.Y.Z` sobre un commit de `main` y aprobar el environment `production`.

## 4. Tareas administrativas (CLI dentro de la imagen)

La imagen de la API incluye los scripts compilados. Se ejecutan con la imagen desplegada y [Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/sql-proxy) desde una máquina autorizada:

```bash
cloud-sql-proxy <connection_name> --port 6543 &
IMG=us-east1-docker.pkg.dev/<proyecto>/noah/api:<tag>
DB="postgresql://noah_app:<clave-app>@host.docker.internal:6543/noah"

# Primer SUPERADMIN (la contraseña temporal se muestra una sola vez; 2FA obligatoria al ingresar)
docker run --rm --add-host=host.docker.internal:host-gateway -e DATABASE_URL="$DB" \
  $IMG node dist/scripts/staff-cli.js create --email <correo> --name "<nombre>" --role SUPERADMIN

# Otros usuarios
docker run ... $IMG node dist/scripts/staff-cli.js create --email ... --role ADMIN --tenant noah
docker run ... $IMG node dist/scripts/staff-cli.js reset-2fa --email ...
docker run ... $IMG node dist/scripts/staff-cli.js reset-password --email ...

# Una vez, después del despliegue que introduce el HMAC de cédulas (requiere la misma clave)
docker run ... -e NODE_ENV=production -e FIELD_ENCRYPTION_KEY="<clave>" $IMG node dist/scripts/rehash-national-ids.js
```

## 5. Datos del edificio

El dashboard aún no tiene pantallas de importación. Se usan los scripts de la imagen, montando en `/seed` la carpeta local con los archivos (los scripts leen `../../seed` desde `/app`):

```bash
# Configuración del edificio (tipologías, áreas, combos, parámetros). Idempotente.
docker run --rm --add-host=host.docker.internal:host-gateway -e DATABASE_URL="$DB" \
  -v "$PWD/seed:/seed:ro" $IMG node dist/scripts/seed-noah.js

# Catastro real (personas, unidades, ocupaciones) desde el archivo privado seed/noah-rezzy-cadastre.json
docker run --rm --add-host=host.docker.internal:host-gateway -e DATABASE_URL="$DB" \
  -e NODE_ENV=production -e FIELD_ENCRYPTION_KEY="<clave>" \
  -v "$PWD/seed:/seed:ro" $IMG node dist/scripts/import-noah-rezzy.js
```

Alternativa por API (SUPERADMIN): `POST /tenants/import-config` y `POST /cadastre/import/preview` → `/cadastre/import/confirm`. El archivo con datos personales **nunca** se versiona; bórralo de la máquina al terminar.
3. **Revisar en el dashboard**:
   - Al menos 1 cuenta bancaria del edificio, alícuota por m² y día de vencimiento.
   - Parqueaderos de visitas.
   - Política de cancelación.

## 6. Gateway del edificio

1. En el dashboard (Acceso → Rotar token del gateway) generar el token del edificio.
2. Instalar en el mini PC con `apps/gateway/packaging/install-linux.sh`. Configurar `GATEWAY_API_TOKEN`, `GATEWAY_API_URL` (https), `GATEWAY_MODE=hikvision`, `HIKVISION_USER`, `HIKVISION_PASS` y `GATEWAY_READER_ALLOWLIST` (o `readers.json` con la huella TLS de cada lector).
3. Activar `GATEWAY_ALLOW_REMOTE_OPEN=true` solo si se quiere apertura remota.
4. Verificar en Acceso que los lectores aparecen en línea (heartbeat cada 60 s).

## 7. Verificación final

- `GET <api>/ready` devuelve `{"status":"ready","database":"ok"}`.
- Login con 2FA del SUPERADMIN y del ADMIN del edificio.
- Una reserva de prueba de punta a punta (simular, crear, aprobar el comprobante, recibir el QR) y luego cancelarla.
- Revisar que llegan eventos a Sentry, provocando un error controlado en stg.


## 8. Plataforma real: Vercel + Render + Neon (WS7)

> El despliegue real es web en Vercel, API en Render y BD en Neon. Las secciones 1-3 (GCP/Terraform/Cloud Run) son legado.
> Variables: `docs/variables-entorno.md`. Blueprint de la API: `render.yaml`. Web: `apps/web/vercel.json`.

### 8.1 Despliegue seguro con Neon

1. El workflow `deploy-render.yml` (tag `v*.*.*` o manual) corre el CI, crea una rama de respaldo de Neon
   (`infra/scripts/neon-branch.sh`, requiere `NEON_API_KEY` y `NEON_PROJECT_ID`; sin ellos avisa y sigue), dispara el deploy hook de Render y espera `/health` (`infra/scripts/wait-for-health.sh`).
2. Render ejecuta `prisma migrate deploy` como `preDeployCommand` usando `DATABASE_MIGRATION_URL` (rol dueño, conexión directa) como `DATABASE_URL` solo en ese paso; el proceso web usa `mouvai_app`. Si la migración falla, Render no cambia de versión.
3. Sin token de Neon: crea la rama a mano (Neon -> Branches -> Create branch desde `main`, nombre `pre-migrate-AAAAMMDD`) antes de migrar.

### 8.2 Rollback y restore

- **Código**: en Render -> Deploys -> *Rollback* al despliegue anterior. Las migraciones son aditivas, así que el código previo sigue funcionando con el esquema nuevo.
- **Datos (error de migración o de datos)**: Neon -> Branches -> restaurar `main` desde la rama `pre-migrate-*` o a un instante (PITR, ventana según el plan; el plan Free es corta). Después, repuntar `DATABASE_URL` si se usa una rama nueva y reiniciar la API.
- **Restore verificable en local**: `bash infra/scripts/restore-verify.sh <volcado.sql>` restaura en una base temporal del contenedor `mouvai-db` y comprueba tablas y migraciones; elimina la base temporal al terminar y no toca `mouvai`.

### 8.3 Colas y crons (pg-boss) en Render

- Render **Free se duerme** y entonces se detienen colas y crons. Producción requiere plan always-on (Starter, ya fijado en `render.yaml`) o, como mínimo, un monitor keep-alive a `/health` cada 10 minutos.
- Arranque en frío seguro: los jobs viven en la BD (schema `pgboss`) y se retoman al iniciar el worker; los crons usan `singletonKey` y son únicos por clúster; la conexión a Neon se reintenta mientras despierta.
- `WORKER_ENABLED=false` en una instancia la deja solo encolando; la instancia con `true` procesa colas y crons. Con una sola instancia déjalo en `true`.
- Si la cola no está iniciada, encolar **no se descarta en silencio**: se registra `queue.enqueue_dropped`. El webhook de Meta guarda el mensaje, encola con `singletonKey` y responde 200 rápido; si el encolado falla se registra `wa.enqueue_failed` (el mensaje queda guardado en `wa_messages`).

### 8.4 Neon: autosuspend, pool y latencia

- Autosuspend: la primera consulta tras inactividad tarda 1-5 s. La API reintenta la conexión inicial (`DB_CONNECT_ATTEMPTS`) y Prisma se reconecta solo en consultas posteriores.
- Pool: Prisma `?connection_limit=5&pool_timeout=20&connect_timeout=15` en `DATABASE_URL`; pg-boss usa `PGBOSS_POOL_MAX` (5). Mantén `connection_limit + PGBOSS_POOL_MAX` por debajo del límite de conexiones del plan.
- Región de Neon y de Render: la misma (us-east / Virginia) para minimizar latencia.

### 8.5 Anti doble reserva

Además de los locks y el motor de reglas, la BD rechaza solapes en áreas `EXCLUSIVE` con la restricción `reservation_amenity_slots_no_overlap` (extensión `btree_gist`, disponible en Neon). Cubre reservas activas de residentes (no `ADMIN_BLOCK` ni áreas `SHARED`); el buffer de rotación y la exclusión mutua padre/hijo siguen en el motor. Diagnóstico de solapes históricos antes de migrar en otra BD:

```sql
SELECT a.id, b.id, am.code FROM reservation_amenities x
JOIN reservation_amenities y ON y.amenity_id = x.amenity_id AND x.reservation_id < y.reservation_id
JOIN reservations a ON a.id = x.reservation_id JOIN reservations b ON b.id = y.reservation_id
JOIN amenities am ON am.id = x.amenity_id
WHERE am.mode = 'EXCLUSIVE'
  AND a.status IN ('PENDING_APPROVAL','PENDING_PAYMENT','IN_REVIEW','CONFIRMED')
  AND b.status IN ('PENDING_APPROVAL','PENDING_PAYMENT','IN_REVIEW','CONFIRMED')
  AND tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at);
```

La migración es tolerante: un solape histórico se omite con un aviso, no aborta.

### 8.6 Respaldos locales con PII (acción manual del dueño)

`noah/backups/*.sql` contiene datos personales. Ya quedó con permisos `600`. Para cifrarlo:
`BACKUP_PASSPHRASE='<frase de 16+ caracteres>' bash infra/scripts/encrypt-backup.sh ../backups/mouvai-AAAA-MM-DD.sql`.
El script genera `.sql.enc` (600), verifica que descifra y **no borra el original**; cuando guardes la copia cifrada y la frase en un gestor de contraseñas, elimina tú el `.sql`. No subas respaldos a git ni a la nube sin cifrar.

### 8.7 Almacenamiento de comprobantes

Los archivos de comprobantes pasan por la interfaz `ProofFileStorage` (`apps/api/src/common/storage/proof-file-storage.ts`). Hoy el driver `db` guarda en `payment_proof_files`. Para pasar a Vercel Blob o S3 compatible se implementa la interfaz y se agrega el driver a `createProofFileStorage`, sin tocar facturación.

## 9. Prueba real y puesta a punto (WS8)

- **Checklist de salida a producción** (Vercel + Render + Neon): `docs/checklist-produccion.md`.
- **Guía de instalación y prueba del gateway en el edificio**: `docs/guia-prueba-gateway-edificio.md`.
- **Smoke e2e local** (antes de cada despliegue importante): `pnpm smoke:e2e`. Levanta la API real compilada y un gateway en modo `fake` contra el Postgres local (solo `localhost`), crea un edificio aislado `smoke-xxxxxx`, recorre login + 2FA, reserva, comprobante, aprobación, credencial, QR, pull/ack, eventos del lector, apertura de puerta, revocación, visita y WhatsApp simulado, y borra lo creado. Opciones: `--keep` (conserva el edificio), `--verbose` (muestra logs), `--no-build` (omite `tsc`). Ejecútalo entre las 00:00 y las 22:30 hora de Guayaquil (la reserva de prueba no puede cruzar la medianoche).
- **Smoke post-deploy** contra la URL real (solo lectura): `bash infra/scripts/post-deploy-smoke.sh https://<API> https://<WEB>`.
- **Datos de demostración**: `pnpm demo:seed` crea (idempotente) el edificio `demo` con 2 unidades, 2 residentes, un lector y usuarios `admin@`, `accountant@` y `guard@demo.mouvai.test`; las contraseñas salen una sola vez (para restablecer: `pnpm --filter @mouvai/api staff:reset-password -- --email guard@demo.mouvai.test`). Rechaza `NODE_ENV=production` y cualquier código que no empiece por `demo` o `smoke-`.
- **Gateway sin hardware**: `GATEWAY_MODE=fake` + `GATEWAY_FAKE_SCAN_FILE=<archivo.jsonl>`; cada línea JSON agregada simula un escaneo en el lector.
- **Operación del gateway**: ver las alertas `GATEWAY_OFFLINE_ALERT` y `GATEWAY_REVOKE_FAILED_FINAL` en la auditoría; la recuperación manual de una revocación atascada es `POST /access/credentials/<id>/retry-revoke` (rol Administrador).

## Monitoreo sin GCP (UptimeRobot / Better Stack)

- `GET <API>/health`: liveness; responde 200 sin tocar la base. Úsalo como keep-alive y como monitor de disponibilidad.
- `GET <API>/ready`: readiness; verifica la BD y, con `WORKER_ENABLED=true`, que la cola (pg-boss) esté iniciada. Responde 503 con `{status:"not_ready", database|queue}` si falla.
- Configura dos monitores HTTP(S): `/health` cada 5 min (10 min en Free de Render) y `/ready` cada 5 min, con alerta por correo/WhatsApp al responsable tras 2 fallos consecutivos.
- Gateway: la API alerta internamente (`GATEWAY_OFFLINE_ALERT`) cuando el gateway lleva N minutos sin heartbeat y audita la recuperación; consulta `GET /access/health` (ADMIN) para ver el estado.
- Sentry: define `SENTRY_DSN` en Render; verifica con un error controlado en staging y confirma que el evento llega (sin PII en el mensaje).

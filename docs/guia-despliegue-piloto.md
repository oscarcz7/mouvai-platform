# Guía de despliegue piloto de mouvAI ($0/mes, sin tarjeta)

Guía paso a paso para desplegar **mouvAI** (`mouvai-platform`) bajo subdominios de `mouvpilatesstudio.com` en **Vercel + Render Free + Neon.tech Free**, **sin ingresar tarjeta de crédito** en ninguna plataforma de infraestructura y sin configurar correos todavía (`MAIL_DRIVER=console`).

---

## Arquitectura objetivo ($0 y sin tarjeta)

| Componente | Plataforma | URL sugerida | Tarjeta | Costo |
|---|---|---|---|---|
| **Base de datos** (PostgreSQL 16 + RLS) | [Neon.tech](https://neon.tech) (Free) | Conexión interna SSL | No | $0/mes |
| **Backend API** (`apps/api`, Docker) | [Render](https://render.com) (Free Web Service) | `https://api-mouvai.mouvpilatesstudio.com` *(o `https://mouvai-api.onrender.com`)* | No | $0/mes |
| **Frontend Web** (`apps/web`, Next.js) | [Vercel](https://vercel.com) (Hobby) | `https://mouvai.mouvpilatesstudio.com` | No | $0/mes |
| **Keep-alive opcional** *(evitar cold start)* | [UptimeRobot](https://uptimerobot.com) (Free) | Ping cada 10 min a `/health` | No | $0/mes |

> **Notas importantes:**
> - **Sin correo (`MAIL_DRIVER=console`):** los usuarios staff iniciales se crean por CLI (`staff:create`). Todo el resto del sistema (login, 2FA, reservas, QR, finanzas, garita, documentos IA y WhatsApp) funciona completo.
> - **Nunca uses el PostgreSQL gratis de Render:** caduca y se borra a los 30 días. Usa siempre **Neon.tech Free** (permanente).
> - **WhatsApp sin tarjeta:** en modo de pruebas (*Test Number* de Meta) puedes registrar hasta **5 números de WhatsApp reales** en lista blanca sin chip ni tarjeta. Solo si más adelante abres un número propio para todo el edificio (>5 personas), Meta pedirá método de pago en WhatsApp Manager.

---

## Paso 1 — Base de datos PostgreSQL en Neon (creada desde Vercel, 5 min)

- [ ] **1.1** Crea la base de datos desde tu panel de **[Vercel](https://vercel.com)** (sin tarjeta):
  - Pestaña superior **Storage** → **Create Database** → elige **Neon (Serverless Postgres)**.
  - Plan: **Free** · Región: **Washington, D.C. (`iad1` / US East 1)** *(la misma región que usarás en Render)*.
  - Nombre del recurso: **`mouvai-db`**.
  - Si Vercel te pregunta a qué proyecto conectarla, dale a **Skip / Connect later** *(quien se conecta directo a Postgres es la API en Render, no el frontend en Vercel)*.
  - Abre **Neon** (desde el botón *Open in Neon* en Vercel o recargando tu consola de Neon) y entra al proyecto **`mouvai-db`**.
- [ ] **1.2** **NO uses el botón `Add role` de la UI** *(Neon le da `neon_superuser` con `BYPASSRLS=true`, lo que desactivaría el aislamiento multi-edificio RLS)*. En cambio, entra a **SQL Editor** (menú izquierdo) en `neondb` como `neondb_owner`, reemplaza `<TU_CLAVE_SEGURA_APP>` por una contraseña aleatoria (generada con `openssl rand -hex 20`) y ejecuta:

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Rol de la aplicación sin BYPASSRLS (respeta estrictamente Row-Level Security)
CREATE ROLE mouvai_app LOGIN PASSWORD '<TU_CLAVE_SEGURA_APP>' NOBYPASSRLS;

GRANT CONNECT, CREATE ON DATABASE neondb TO mouvai_app;
GRANT USAGE ON SCHEMA public TO mouvai_app;
CREATE SCHEMA IF NOT EXISTS pgboss;
GRANT ALL ON SCHEMA pgboss TO mouvai_app;

ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mouvai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO mouvai_app;
```

- [ ] **1.3** Verifica en el mismo **SQL Editor** que RLS quede protegido (`rolbypassrls` debe salir `false`):
```sql
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = 'mouvai_app';
```

- [ ] **1.4** Corre las migraciones de Prisma desde tu Mac usando la cadena de conexión **directa** (sin `-pooler`) de **`neondb_owner`** *(copia el host desde el botón **Connect** en Neon, desactivando "Connection pooling")*:

```bash
cd /Users/oecz/Documents/personal/noah/mouvai-platform/apps/api
DATABASE_URL="postgresql://neondb_owner:<PASS_OWNER>@<HOST-DIRECTO-NEON>/neondb?sslmode=require" \
  ./node_modules/.bin/prisma migrate deploy --schema=prisma/schema.prisma
```

- [ ] **1.5** Carga el edificio piloto base (**NOAH**) y crea tu usuario **SuperAdmin** *(ambos con la misma `DATABASE_URL` directa de `neondb_owner`)*:
  ```bash
  cd /Users/oecz/Documents/personal/noah/mouvai-platform

  # 1) Crear el edificio piloto (tipologías, áreas y combos base)
  DATABASE_URL="postgresql://neondb_owner:<PASS_OWNER>@<HOST-DIRECTO-NEON>/neondb?sslmode=require" \
    pnpm --filter @mouvai/api seed

  # 2) Crear tu cuenta SuperAdmin (imprime tu contraseña temporal 1 sola vez en consola)
  DATABASE_URL="postgresql://neondb_owner:<PASS_OWNER>@<HOST-DIRECTO-NEON>/neondb?sslmode=require" \
    pnpm --filter @mouvai/api staff:create -- --email tu-correo@ejemplo.com --name "Oscar Catota" --role SUPERADMIN --tenant noah
  ```

---

## Paso 2 — Desplegar el Backend (`apps/api`) en Render Free (10 min)

`apps/api` ya incluye [apps/api/Dockerfile](../apps/api/Dockerfile) y lee automáticamente el `PORT` que inyecta Render.

- [ ] **2.1** Genera los 4 secretos criptográficos de producción en tu Mac y guárdalos aparte:

```bash
openssl rand -base64 32   # FIELD_ENCRYPTION_KEY (exactamente 32 bytes base64)
openssl rand -hex 32      # JWT_SECRET
openssl rand -hex 32      # PASS_SIGNING_SECRET
openssl rand -hex 24      # GATEWAY_API_TOKEN
```

- [ ] **2.2** Crea una cuenta gratis en [render.com](https://render.com) (iniciando con GitHub, sin tarjeta).
- [ ] **2.3** Clic en **New + → Web Service** y selecciona el repositorio **`oscarcz7/mouvai-platform`**:
  - **Name:** `mouvai-api`
  - **Language / Runtime:** `Docker`
  - **Branch:** `main`
  - **Region:** `Virginia (US East)` *(misma región que Neon)*
  - **Root Directory:** *(déjalo vacío — el Dockerfile copia `packages/` desde la raíz del monorepo)*
  - **Dockerfile Path:** `apps/api/Dockerfile`
  - **Docker Build Context Directory:** `.`
  - **Instance Type:** `Free ($0/month)`
  - En **Advanced → Health Check Path:** `/health`
- [ ] **2.4** En la sección **Environment Variables** de Render, agrega:

| Variable | Valor |
|---|---|
| `NODE_ENV` | `production` |
| `PLATFORM_NAME` | `mouvAI` |
| `APP_TIMEZONE_DEFAULT` | `America/Guayaquil` |
| `DATABASE_URL` | `postgresql://mouvai_app:<PASS_APP>@<HOST-NEON>/neondb?sslmode=require` |
| `JWT_SECRET` | *(generado en 2.1)* |
| `FIELD_ENCRYPTION_KEY` | *(generado en 2.1 — 32 bytes base64)* |
| `PASS_SIGNING_SECRET` | *(generado en 2.1)* |
| `GATEWAY_API_TOKEN` | *(generado en 2.1)* |
| `MAIL_DRIVER` | `console` |
| `WEB_URL` | `https://mouvai.mouvpilatesstudio.com` |
| `PUBLIC_WEB_URL` | `https://mouvai.mouvpilatesstudio.com` |
| `COOKIE_SAME_SITE` | `lax` *(si conectas `api-mouvai.mouvpilatesstudio.com`)* o `none` *(si usas `mouvai-api.onrender.com`)* |
| `ANTHROPIC_API_KEY` | *(tu API key de Anthropic)* |
| `WA_AGENT_MODEL` | `claude-haiku-4-5` |
| `WA_EXTRACT_MODEL` | `claude-sonnet-4-5` *(comprobantes, PDFs y onboarding; separado del chat)* |
| `WA_DEBOUNCE_SECONDS` | `3` |
| `WA_PHONE_NUMBER_ID` | *(de Meta / `.env`)* |
| `WA_WABA_ID` | *(de Meta / `.env`)* |
| `WA_ACCESS_TOKEN` | *(token de Meta — idealmente de System User permanente)* |
| `WA_APP_SECRET` | *(de Meta / `.env`)* |
| `WA_VERIFY_TOKEN` | *(de Meta / `.env`)* |

- [ ] **2.5** Clic en **Deploy Web Service** (el primer build Docker tarda ~3–5 min).
- [ ] **2.6** *(Recomendado — gratis)* Conecta el subdominio **`api-mouvai.mouvpilatesstudio.com`** en Render:
  - En tu servicio `mouvai-api` en Render → **Settings → Custom Domains → Add Custom Domain** → escribe `api-mouvai.mouvpilatesstudio.com`.
  - Render te mostrará un registro `CNAME` (apuntando a `mouvai-api.onrender.com`).
  - Ve a **Vercel → Domains → `mouvpilatesstudio.com` → DNS Records** y agrega ese `CNAME` (`Name: api-mouvai`, `Value: mouvai-api.onrender.com`).
  - En Render clic en **Verify** → SSL gratis automático en ~1–2 min.
  - *(Si prefieres saltarte este subdominio ahora, usa `https://mouvai-api.onrender.com` y asegúrate de tener `COOKIE_SAME_SITE=none`.)*
- [ ] **2.7** Verifica la API abriendo `https://<TU_API_URL>/health` → debe devolver `200 OK`.
- [ ] **2.8** *(Opcional recomendado para evitar el cold start de 40s en Render Free)*:
  - Crea cuenta gratis en [uptimerobot.com](https://uptimerobot.com) (sin tarjeta) y agrega un monitor HTTP(S) cada **10 minutos** hacia `https://<TU_API_URL>/health`. Así tu API se mantiene despierta y WhatsApp responde al instante.

---

## Paso 3 — Desplegar el Frontend (`apps/web`) en Vercel (5 min)

- [ ] **3.1** En [vercel.com](https://vercel.com) → **Add New… → Project** → importa el repositorio **`oscarcz7/mouvai-platform`**.
- [ ] **3.2** Configura los ajustes de Build del monorepo *(crítico — sin esto el build fallará al buscar `@mouvai/ui` y `@mouvai/domain`)*:
  - **Framework Preset:** `Next.js`
  - **Root Directory:** `apps/web`
  - **Node.js Version:** `22.x` *(Settings → General)*
  - **Install Command** *(Override)*:
    ```bash
    pnpm install --frozen-lockfile
    ```
  - **Build Command** *(Override — compila `@mouvai/domain` y `@mouvai/ui` antes de Next.js)*:
    ```bash
    cd ../.. && pnpm --filter @mouvai/web... build
    ```
  - **Output Directory:** `.next`
- [ ] **3.3** Configura estas **Environment Variables** en Vercel **antes** de hacer clic en *Deploy* (`apps/web/next.config.ts` incrusta `NEXT_PUBLIC_API_URL` en el CSP `connect-src` durante el build):

| Variable | Valor |
|---|---|
| `NEXT_PUBLIC_API_URL` | `https://api-mouvai.mouvpilatesstudio.com` *(o `https://mouvai-api.onrender.com`)* |
| `NEXT_PUBLIC_PLATFORM_NAME` | `mouvAI` |

- [ ] **3.4** Clic en **Deploy** y espera a que el build termine en verde.
- [ ] **3.5** Conecta el nuevo subdominio en Vercel:
  - **Project → Settings → Domains → Add** → escribe **`mouvai.mouvpilatesstudio.com`**.
  - Como tu DNS ya está en Vercel (`ns1.vercel-dns.com`), el registro y el certificado SSL se configuran automáticamente en <1 min sin afectar `www.mouvpilatesstudio.com` ni `app.mouvpilatesstudio.com`.

---

## Paso 4 — Conectar Meta WhatsApp Cloud API (10 min)

Ver referencia detallada en [guia-setup-meta-whatsapp.md](./guia-setup-meta-whatsapp.md).

- [ ] **4.1** En **Meta for Developers → tu App → WhatsApp → Configuración**:
  - **URL de devolución de llamada (Webhook):** `https://<TU_API_URL>/webhooks/whatsapp`
  - **Token de verificación:** el valor exacto de `WA_VERIFY_TOKEN`
  - Clic en **Verificar y guardar**.
  - En **Campos del webhook**, suscribe **`messages`**.
- [ ] **4.2** En tu panel `https://mouvai.mouvpilatesstudio.com`:
  - Inicia sesión con tu SuperAdmin y configura tu 2FA (Google Authenticator / Authy).
  - Ve a **Configuración → Edificio** y confirma que **WhatsApp Phone Number ID** coincide con `WA_PHONE_NUMBER_ID`.
  - Ve a **Catastro → Personas** y registra tu número de WhatsApp (`+593...`) vinculado a un departamento de prueba.
- [ ] **4.3** Pruebas sin tarjeta en Meta:
  - Mantén el **Test Number** de Meta Developers y agrega hasta **5 números reales** en la lista blanca (*Manage phone number list*) para probar reservas, saldos, comprobantes y reglamento desde celulares reales a $0.
  - Cuando quieras abrirlo a todo un edificio (>5 residentes), publica `/privacidad` y `/eliminacion-datos` en `www.mouvpilatesstudio.com`, agrega un chip prepago en tu WABA con Display Name **`Mouv AI`** y cambia la app a **Live**.

---

## Paso 5 — Checklist de verificación post-deploy (3 min)

- [ ] `GET https://<TU_API_URL>/health` devuelve `200 OK`.
- [ ] `https://mouvai.mouvpilatesstudio.com` permite login + 2FA y al recargar (F5) mantiene la sesión *(valida CORS y cookies)*.
- [ ] En **Documentos e IA**, sube un PDF/DOCX de reglamento y genera un borrador IA *(valida `ANTHROPIC_API_KEY`)*.
- [ ] Envía `"Hola, ¿qué áreas puedo reservar mañana?"` desde tu WhatsApp registrado → el bot responde con áreas y horarios reales del edificio *(valida Webhook + Claude + BD)*.
- [ ] Confirma una reserva de prueba y abre el enlace `/passes/...` en el celular → se ve el QR y el branding del edificio.

---

## Paso 6 — Edge Gateway en el edificio (lectores Hikvision)

> **Importante:** el Edge Gateway **NO bloquea** salir live ni hacer el piloto. Sin el gateway instalado en el edificio, todo el sistema (panel, finanzas, comprobantes, garita, bot WhatsApp, IA y pases QR digitales `/passes/...`) ya funciona al 100%; únicamente la sincronización física con las puertas Hikvision queda en cola (`PENDING`) hasta conectarlo.

Cuando instales el control físico de puertas en el edificio:

- [ ] **6.1** El software del gateway ya está construido y empaquetado en [apps/gateway](../apps/gateway) con instaladores para Windows, Linux y macOS ([apps/gateway/packaging/README.md](../apps/gateway/packaging/README.md)).
- [ ] **6.2** Requisitos en sitio:
  - Un equipo siempre encendido en la **misma red LAN** que los lectores Hikvision (PC Windows de garita/administración, o Mini-PC / Raspberry Pi).
  - Salida normal a Internet por HTTPS hacia `https://<TU_API_URL>` (**no requiere IP pública fija ni abrir puertos en el router del edificio**).
  - IPs locales fijas y usuario/clave ISAPI de cada lector Hikvision (ver [reunion-tecnico-hikvision.md](./reunion-tecnico-hikvision.md)).
- [ ] **6.3** Generar paquete e instalar en el equipo del edificio:
  ```bash
  cd /Users/oecz/Documents/personal/noah/mouvai-platform
  pnpm --filter @mouvai/gateway package
  ```
  - Copia el paquete al equipo del edificio, configura `.env` (`GATEWAY_API_URL=https://<TU_API_URL>`, `GATEWAY_API_TOKEN=<token del edificio: Acceso → Rotar token del Edge Gateway>`, `GATEWAY_MODE=hikvision`, `HIKVISION_USER/PASS`, `GATEWAY_READERS_FILE`) y `readers.json`. La guía detallada de instalación y prueba está en [guia-prueba-gateway-edificio.md](./guia-prueba-gateway-edificio.md).
  - Ejecuta `install-windows.ps1` (Windows) o `install-linux.sh` (Linux/Raspberry Pi) y verifica en **Acceso → Lectores** que aparezcan **En línea**.

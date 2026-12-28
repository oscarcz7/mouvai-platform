# Resultado del plan de mitigación — dic-2026

Rama `hardening/eval-2026-12` (sin commit aún). Plan: `docs/plan-mitigacion-2026-12.md`. Destino real: Vercel (web) + Render (API) + Neon (BD). GCP/Terraform es legado y no se tocó.

## Resultados de los gates (ejecutados al cierre)

| Comprobación | Resultado |
|---|---|
| `pnpm typecheck` | OK (10/10 tareas) |
| `pnpm test` | OK: api 395, gateway 42, rules 32, domain 8 |
| `pnpm test:int` | OK: 85 pruebas en 23 archivos (incluye `rls-coverage`) |
| `pnpm build` | OK (api, web, gateway) |
| `pnpm smoke:e2e` | OK: 22/22 pasos (API real + Postgres + gateway fake) |
| `pnpm ai:eval` (simulado) | OK: 33/33 |

Cambio de esta pasada: `/ready` ahora verifica también la cola pg-boss (503 si está caída con worker habilitado), con pruebas; guía de monitoreo en el runbook; plan con W1-W10 y O8 marcados.

## Tabla de estado

Leyenda: R = resuelto (código + prueba), M = mitigado, P = pendiente con motivo.

| Área | Ítems | Estado | Evidencia principal |
|---|---|---|---|
| Seguridad | S1-S7 | R | `common/security/secrets.ts`, `rate-limit.ts` (+ normalización de ruta), `body-limit.ts`, `upload-validation.ts`, `auth.jwt.spec.ts`; token solo en memoria en web |
| Finanzas | F1-F7, F9-F13 | R | `billing-ws2.int.spec.ts`, `payment-proof-checks.ts`, `payment-proof-upload.int.spec.ts`, `billing.scheduler.ts` |
| Finanzas | F8 | M | Aviso al residente al aprobar/rechazar con texto libre en ventana de 24 h (`payment-proof-notifier.service.ts`); plantillas Meta dependen de aprobación externa |
| Garita (acceso) | G1-G5, G7-G12 | R | `ws3-garita.int.spec.ts`, `open-door.spec.ts`, `garita-qr.*.spec.ts`; GUARD solo ve OPEN_DOOR de lectores de garita |
| Garita (gateway) | G6 | M | Lectura ISAPI con cursor/cola persistentes, anti-reenvío, fake-device (`apps/gateway`, 42 pruebas). Minor codes/paginación de AcsEvent marcados `TODO(isapi)`: solo verificables con el lector real |
| Visitas/parqueo | V1-V10 | R | `visits-ws4.int.spec.ts`, lista negra con RLS, anonimización diaria |
| WhatsApp | W1-W6, W8-W10 | R | `wa-policy.int.spec.ts`, `inbound.int.spec.ts`, migración `..0500_ws5_whatsapp_hardening` |
| WhatsApp | W7 | M | Confirmación ligada a la acción pendiente: hecho. Aviso de número no verificado: P (requiere decidir flujo OTP o marca del admin) |
| IA | A1-A6 | R | `ai:eval` 33/33 en CI, `tool-policy.ts`, `ai-models.ts`, `manual-evidence.ts`, métricas `wa_ai_metrics_daily`, ADR 0010 |
| Infra | O1-O7 | R | `render.yaml`, `vercel.json`, `.github/workflows/{deploy-render,security,docker-build}.yml`, dependabot, `infra/scripts/*`, migración EXCLUDE gist anti doble reserva |
| Infra | O8 | R | `/health`, `/ready` (BD + cola), alerta de gateway sin heartbeat, guía de monitoreo en el runbook. Verificar Sentry en staging (acción del dueño) |
| Puesta a punto | P1-P5 | R | `smoke-e2e.ts`, `guia-prueba-gateway-edificio.md`, `checklist-produccion.md`, `post-deploy-smoke.sh`, `seed-demo.ts` |
| n8n / modelo propio | Evaluación | R | No se usa n8n; orquestación propia en `messaging/`. Decisión modelo propio vs API en `docs/adr/0010-modelo-propio-vs-api.md` (por ahora API con tope de costo) |

## Pendientes con motivo

- O2 acciones de GitHub fijadas por tag mayor, no por SHA (sin red para verificar SHAs); Dependabot las actualiza.
- O2 `wait-for-health.sh` puede dar OK contra la versión anterior porque el deploy hook de Render responde de inmediato; la comprobación real es `post-deploy-smoke.sh`.
- O4 un mensaje de WhatsApp guardado cuyo encolado falló no se re-encola solo (queda en log `wa.enqueue_failed`).
- O5 la restricción de BD cubre solo solapes estrictos en áreas EXCLUSIVE; buffer, padre/hijo y bloqueos admin siguen en el motor de reglas.
- UI sin pantalla para: parámetros nuevos de configuración (WS2), reintento de revocaciones y `/access/health`; existen por API.
- EMERGENCY_ALERT solo deja auditoría y log (sin notificación a personal por WhatsApp).
- Límite de login por email cuenta también los logins exitosos (8 por 15 min); conviene contar solo fallos.
- Ingesta de eventos: un 4xx permanente descarta el lote completo (hasta 100); una `occurredAt` inválida podría dar 500 en vez de 422 (baja).
- `neon-branch.sh` solo probado sin token; Terraform no validado (no instalado, no modificado).

## Cómo validar cada área

1. Todo el repo: `pnpm typecheck && pnpm test && pnpm test:int && pnpm build` (requiere el Postgres local `mouvai-db`; no correr dos suites a la vez contra la misma BD).
2. Flujo extremo a extremo: `pnpm smoke:e2e` (crea y borra un edificio `smoke-*`).
3. IA: `pnpm ai:eval` (simulado); con `ANTHROPIC_API_KEY` en modo real.
4. Demo manual: `seed-demo.ts` (rechaza producción) y recorrer reserva, comprobante, aprobación, QR y visita.
5. Gateway en el edificio: seguir `docs/guia-prueba-gateway-edificio.md` (registrar lector, credencial, puerta, eventos). Para simular sin hardware: `GATEWAY_FAKE_SCAN_FILE` en modo fake.
6. Producción: `docs/checklist-produccion.md` y luego `infra/scripts/post-deploy-smoke.sh <URL>`; monitores a `/health` y `/ready` (runbook).

## Acciones manuales pendientes del dueño

- Crear en Render/Vercel los secretos obligatorios: `JWT_SECRET`, `FIELD_ENCRYPTION_KEY`, `DOCUMENT_DOWNLOAD_SECRET`, `PASS_SIGNING_SECRET` (sin ellos la API no arranca en producción, a propósito). Los de GCP Secret Manager ya no aplican.
- Deshabilitar `deploy-stg.yml` y `deploy-prd.yml` (GCP, legado) en GitHub Actions.
- `COOKIE_SAME_SITE`: `lax` solo con web y API bajo el mismo dominio raíz; con `onrender.com` + `vercel.app` usar `none`.
- Plan always-on de Render (Starter) o keep-alive; Free detiene colas y crons.
- Meta/WhatsApp: webhook y secretos; crear y aprobar plantillas y definir `WA_TEMPLATE_PAYMENT_UPDATE`, `WA_TEMPLATE_STAFF_REPLY`, `WA_TEMPLATE_HANDOFF_ENDED`, `WA_TEMPLATE_LANGUAGE`.
- Neon: rol `mouvai_app` sin BYPASSRLS, `NEON_API_KEY` para la rama previa a migrar, activar PITR; aplicar las 8 migraciones nuevas (`20261227000000`-`0700`).
- Backup local con PII (`noah/backups/*.sql`): permisos 600 y cifrar con el script de `infra/scripts`; no subirlo a ningún repo.
- Verificar Sentry (`SENTRY_DSN`) y configurar UptimeRobot/Better Stack.
- Prueba con el lector Hikvision real para cerrar los `TODO(isapi)` de G6.
- Decidir el flujo de verificación de número de WhatsApp (W7) y revisar el cambio de contrato V4 (un pase ya usado deja de responder `valid=true`).
- Hacer commit/PR de la rama (no se hizo ningún commit).

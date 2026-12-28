# Plan único de mitigación y mejora — evaluación dic-2026

Origen: evaluación de seguridad, WhatsApp, IA, finanzas, garita e infraestructura. Rama: `hardening/eval-2026-12`.
Regla de oro: **no romper nada**. Cada ítem lleva prueba (unitaria o de integración) y la suite completa debe quedar verde tras cada workstream.
Línea base antes de empezar: typecheck OK, 236 pruebas unitarias OK, 27 de integración OK (Postgres local `mouvai-db`).

Convenciones para todos los workstreams: leer `AGENTS.md` y la constitución; multi-tenant con `withTenant`/RLS; dinero en centavos; auditoría en acciones sensibles; sin PII en logs; mensajes al usuario en español; migraciones Prisma nuevas con timestamp posterior a la última existente, con RLS donde corresponda y `rls-coverage` verde; cambios retrocompatibles (columnas nuevas nullable o con default; no borrar datos).

## WS1 — Seguridad de aplicación
- S1 `DOCUMENT_DOWNLOAD_SECRET` sin fallback hardcodeado: error al arrancar en producción si falta; no caer a JWT. ✅
- S2 `PASS_SIGNING_SECRET` igual (error en producción si falta o es el valor por defecto). ✅
- S3 Rate limit compartido entre instancias (almacén en Postgres) + límite por email en `/auth/login` y por IP; mantener fallback en memoria en tests/dev. ✅
- S4 JWT: `algorithms: ['HS256']` en sign/verify; rechazar tokens scope `full` sin `sid`; actualizar `lastActivityAt` como máximo 1 vez por minuto. ✅
- S5 Web: access token solo en memoria (recuperar con `/auth/refresh` al cargar); CSP y cabeceras en Next; eliminar camino de cookie `mouvai_access` no usado si es seguro. ✅
- S6 Documentos y comprobantes: whitelist de mimeType (jpeg/png/webp/pdf), verificación de magic bytes, límite de body pequeño por defecto y 16 MB solo en rutas de carga. ✅
- S7 PII en `AccessEvent`: no guardar `visitorName` como `credentialCode`. ✅

## WS2 — Finanzas
- F1 `POST /billing/ledger-entries`: prohibir `PAYMENT` manual (o solo ACCOUNTANT/SUPERADMIN con recibo); `ADJUSTMENT` con motivo obligatorio, tope y rol restringido; rechazar `reference` con prefijos `RESERVATION:` y `MONTHLY_FEE:`. ✅
- F2 Segregación de funciones: guardar `submittedBy` en `PaymentProof`; no se puede aprobar el comprobante propio (SUPERADMIN con motivo auditado). ✅
- F3 Duplicados de comprobante: normalizar referencia (mayúsculas, alfanumérico, sin ceros iniciales), comparar fecha por día, excluir REJECTED, guardar `duplicateOfId`, mostrar marca en la UI de pendientes y exigir confirmación explícita para aprobar un posible duplicado; el flujo de WhatsApp también la calcula. ✅
- F4 Validar destinatario: extraer cuenta/beneficiario y comparar con `tenant.bankAccounts`; si no coincide, marcar el comprobante para revisión (no rechazo automático). ✅
- F5 Validación robusta de monto/fecha/referencia en el servicio (rango, fecha real) con `DomainError` 422, nunca 500; el bot pide otra foto. ✅
- F6 Comprobante y archivo en una sola transacción; error 413/422 si el archivo no se puede guardar; servir binario (no base64 en JSON) y auditar el acceso a la imagen. ✅
- F7 WhatsApp: encontrar reserva por monto/IN_REVIEW con saldo; si hay varias pendientes, preguntar a cuál; usar el cálculo de upfront compartido en los mensajes. ✅
- F8 Notificar al residente por WhatsApp al aprobar y rechazar (con motivo); al rechazar, renovar `holdExpiresAt` con ventana razonable; revertir a PENDING_PAYMENT solo si no quedan comprobantes pendientes. ✅
- F9 SLA de `IN_REVIEW`: alerta al personal y expiración configurable para evitar retención indefinida de horario. ✅
- F10 Pago aprobado sobre reserva expirada/cancelada: marcar y alertar al contador, sin perder el dinero registrado. ✅
- F11 Balance mensual: separar cobros de alícuotas vs reservas/manuales. ✅
- F12 Generación de alícuotas: limitar `billingMonth` (mes actual ±1), validar `dueDate` dentro del mes, anulación auditada de una corrida (nota de crédito); job programado mensual (pg-boss cron, idempotente). ✅
- F13 Multa de invitados no declarados: idempotency key y mostrar monto. ✅

## WS3 — Garita: acceso, QR, puerta y gateway
- G1 `OPEN_DOOR` con `expiresAt` (30–60 s); no reencolar desde PROCESSING; no entregar vencidos. ✅
- G2 Reintento con backoff de `REVOKE_CREDENTIAL` fallidos, estado definitivo tras N intentos y alerta; vía de recuperación manual. ✅
- G3 ACK tardío de UPSERT no pisa `REVOKE_PENDING`/`REVOKED`; no entregar UPSERT de credenciales en revocación. ✅
- G4 `pullGatewayCommands` atómico (`FOR UPDATE SKIP LOCKED`). ✅
- G5 Ingesta de eventos idempotente (clave natural/`externalEventId` única por tenant+lector). ✅
- G6 **El gateway debe enviar eventos reales de acceso a la API** (lectura de eventos ISAPI del lector con cursor persistente + reintento) y el `fake-device` debe simularlos para pruebas sin hardware. ✅
- G7 GUARD no ve `credential.code`/`credentialCode` ni el código completo en tickets (enmascarado). ✅
- G8 Pase de reserva: contar ingresos GRANTED contra `declaredAttendees`/`maxOpens` y avisar `OVER_CAPACITY`. ✅
- G9 Apertura de puerta: rechazar si lector OFFLINE; la UI espera el resultado del comando (polling corto); solo lectores marcados como de garita para GUARD. ✅
- G10 Auditoría en borrado de lector y revocación de sus credenciales; auditoría de pull/ack/heartbeat relevantes. ✅
- G11 Revocación con gateway caído: credenciales en el lector con vigencia propia (`validTo`) y alerta cuando el gateway lleva N minutos sin heartbeat. ✅
- G12 Pase público de visita: PII solo mientras sea vigente; rate limit en `/visits/passes/`; pase de reserva vencido responde "expirado" sin QR. ✅

## WS4 — Garita: visitas, parqueo e incidencias
- V1 Visitas abiertas viejas: estado "salida vencida", tope de cobro configurable, listado de abiertas y alerta; confirmación de admin para cobrar sobre el tope. ✅
- V2 Check-in sin parqueo (parámetro) o sin `ParkingConfig`: no bloquea el ingreso. ✅
- V3 Ventana de validez (`validFrom` con margen y `validUntil`) en `checkIn`; override auditado de ADMIN; `TOO_EARLY`. ✅
- V4 Re-escaneo de pase ya usado: advertencia visible, evento DENIED/DUPLICATE, no verde. ✅
- V5 Cancelar visita (estado CANCELLED) y pase público sin PII en estados terminales. ✅
- V6 Lista negra de visitantes (hash HMAC de cédula), consultada al registrar y al verificar QR. ✅
- V7 Endpoint único `registerAndCheckIn` transaccional y UI sin duplicados. ✅
- V8 Auditoría de `checkIn` (actor, puesto, canal). ✅
- V9 Retención/anonimización de visitas antiguas (job configurable, 90 días por defecto). ✅
- V10 UI del escáner: reintento tras error de red; incidencias: manejo de error, anti doble clic, notificación de emergencias; `UNDECLARED_GUEST` idempotente. ✅

## WS5 — WhatsApp: fiabilidad y seguridad
- W1 Reintentos explícitos en pg-boss (`retryLimit`, backoff, dead-letter); al agotar, mensaje de disculpa y escalar a humano. ✅
- W2 Estado "processing" antes de enviar a Meta para evitar respuestas duplicadas; envío y registro consistentes. ✅
- W3 Ventana de 24h y templates: cliente para templates, detección de ventana, usar template fuera de ventana (cuotas, recordatorios, avisos de pago). ✅
- W4 Rate limit por remitente y tope diario de costo/tokens por residente, con respuesta fija al exceder. ✅
- W5 Media: límite de tamaño y tipo antes de descargar. ✅
- W6 Handoff humano: aviso al personal, duración configurable, mensaje al residente, retoma del bot. ✅
- W7 Acciones sensibles: confirmación explícita ligada a la acción pendiente (no cualquier "ok"); identidad por teléfono con aviso de número no verificado. ✅
- W8 Quitar el fallback silencioso en memoria y los `catch {}` vacíos; `JSON.parse` del webhook protegido (200 a Meta en payload inválido firmado). ✅
- W9 `send_urgent_alert`: dedup y límite por residente. ✅
- W10 Mensajes de estado de Meta (entregado/fallido) registrados. ✅

## WS6 — Calidad de IA
- A1 `pnpm ai:eval` funcional con modo simulado (sin API key) y modo real; ampliar `casos.jsonl` (reservas, pagos, visitas, incidentes, emergencias, prompt injection, fuera de alcance); paso en CI con el modo simulado y opcional real. ✅
- A2 RAG del manual: búsqueda con ranking (OR/websearch + `ts_rank`, trigramas como respaldo), citas de fuente en la respuesta y "no sé" cuando no hay evidencia. ✅
- A3 Filtrar tools por rol y por intención; separar `WA_EXTRACT_MODEL`; IDs de modelo por entorno con valores por defecto vigentes. ✅
- A4 Observabilidad: latencia, costo estimado por conversación, errores de tools (sin PII); métricas agregadas por tenant/día. ✅
- A5 Defensa contra prompt injection en documentos del RAG (delimitación, instrucciones de sistema, sin ejecución de acciones desde contenido recuperado). ✅
- A6 Documento de decisión de modelo propio vs API con umbrales y costos (ADR). ✅

## WS7 — Plataforma, infra y operación (destino REAL: Vercel + Render + Neon; GCP/Terraform es legado)
> ACTUALIZACIÓN: el despliegue real es web en **Vercel**, API (Docker, `apps/api`) en **Render** y base de datos en **Neon** (ver `docs/guia-despliegue-piloto.md`). No se usa GCP: NO modifiques Terraform ni los workflows `deploy-*.yml` de GCP salvo marcarlos como legado en `infra/README.md`. Ignora cualquier mención a Cloud Run/Cloud SQL/Secret Manager/Terraform en otros ítems del plan.
- O1 Render/Vercel/Neon como código: `render.yaml` (blueprint de la API con healthCheckPath `/health`, variables requeridas sin valores, `WORKER_ENABLED`), `vercel.json`/ajustes de `apps/web` si hacen falta, y documentar variables obligatorias (incluye `DOCUMENT_DOWNLOAD_SECRET`, `PASS_SIGNING_SECRET`, `FIELD_ENCRYPTION_KEY`, `JWT_SECRET`). Verificación de arranque que falle en producción si falta un secreto crítico. ✅
- O2 CI en GitHub Actions: Dependabot, `pnpm audit`, CodeQL, gitleaks, build de la imagen Docker de la API y del web; acciones fijadas por SHA donde sea viable. Workflow de despliegue que dispare Render (deploy hook) y verifique `/health` tras desplegar; los workflows GCP quedan marcados como legado/deshabilitados sin borrarlos. ✅
- O3 Despliegue seguro con Neon: script/paso previo a `migrate deploy` que cree una rama o punto de restauración de Neon (API/CLI de Neon, con instrucciones si no hay token), runbook de rollback y restore (PITR/branch) en `docs/runbook-produccion.md`, y script de restore verificable en local. ✅
- O4 pg-boss y Render Free/Starter: la instancia Free de Render se duerme y detiene crons y colas; documentar que producción requiere plan always-on (Starter) o keep-alive, y hacer que el arranque en frío sea seguro (los jobs pendientes se retoman, `singletonKey` en crons, `WORKER_ENABLED` para separar worker). Encolar sin boss no descarta en silencio (log/error). Reintento seguro de webhooks de Meta ante cold start (responder 200 rápido y procesar en cola). ✅
- O5 Reservas: restricción `EXCLUDE USING gist` anti doble reserva (si los datos actuales lo permiten; Neon soporta btree_gist, verificar la extensión) y `buildEvaluationInput` acotado por fechas. ✅
- O6 Backup local con PII (`noah/backups/*.sql`): permisos 600 y script de cifrado en `infra/scripts`; instrucciones al dueño (acción manual). ✅
- O7 Índices/rendimiento para consultas añadidas y para Neon (autosuspend y latencia: pool, timeouts, reconexión tras suspensión); interfaz de storage para imágenes de comprobantes (implementación DB hoy, camino a Vercel Blob o S3 compatible mañana). ✅
- O8 Monitoreo sin GCP: `/health` y `/ready` (BD + cola), integración Sentry verificada, guía para UptimeRobot/Better Stack con alertas, y alerta interna cuando el gateway lleva N minutos sin heartbeat (si no se hizo en G11). ✅

## WS8 — Puesta a punto para prueba real y producción
- P1 Prueba extremo a extremo automatizada (script `pnpm smoke:e2e`) con API real + Postgres + gateway con `fake-device`: login/2FA, reserva, comprobante, aprobación, credencial, QR, pull/ack, ingesta de eventos, visita, check-in/out, WhatsApp simulado. ✅
- P2 Guía `docs/guia-prueba-gateway-edificio.md`: instalar gateway en el edificio con el lector Hikvision, registrar lector, prueba de credencial/puerta/eventos, checklist de aceptación, qué hacer si falla. ✅
- P3 Checklist de producción (`docs/checklist-produccion.md`) para Vercel + Render + Neon: variables y secretos en cada plataforma, rol `mouvai_app` sin BYPASSRLS en Neon, plan always-on de Render, dominios, Meta/WhatsApp (webhook y templates), usuarios staff, backups/PITR de Neon, monitoreo, pruebas de humo post-deploy contra la URL real y configuración del gateway apuntando a la URL pública de la API. ✅
- P4 Actualizar `docs/runbook-produccion.md`, `.env.example` y `GETTING_STARTED.md` con todo lo nuevo. ✅
- P5 Seed/demos: datos de prueba para ejercitar flujos sin tocar datos reales. ✅

## Verificación final
Typecheck, build (api, web, gateway), unit, integración y smoke e2e verdes; revisión adversarial del diff completo; crítico de completitud que mapea cada hallazgo original a "resuelto / mitigado / pendiente con motivo".

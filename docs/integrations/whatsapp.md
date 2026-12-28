# Integración con WhatsApp Cloud API

## Modelo

- Un número por edificio, todos bajo el mismo portafolio empresarial de Meta.
- El edificio se identifica por `metadata.phone_number_id` del webhook (columna `tenants.whatsapp_phone_number_id`); la persona, por `wa_id` (E.164 sin «+»).
- Desarrollo con el número de prueba de Meta (hasta 5 destinatarios registrados). Producción con el número real tras registrarlo.

## Estado de implementación

| Pieza | Estado |
| --- | --- |
| Webhook `GET`/`POST /webhooks/whatsapp` (verificación, firma, respuesta 200) | Implementado (`apps/api/src/modules/messaging/`) |
| Tabla `wa_messages` con RLS forzado, idempotente por `wa_message_id` | Implementado (migración `20261201000000_whatsapp_inbound`) |
| Columna `tenants.whatsapp_phone_number_id` (único) | Implementado |
| Cola `wa-inbound` (encolado de cada mensaje nuevo) | Implementado |
| Worker `wa-inbound` (`InboundReplyService`): lee el mensaje, responde, guarda la salida como `OUTBOUND` y marca `processed_at`. Idempotente | Implementado; probado con dependencias simuladas |
| Envío de texto libre (`WhatsAppClient`, Graph API `v27.0`) | Implementado; no probado de punta a punta (ver nota) |
| Agente de conversación (`ConversationAgent`, `claude-conversation-agent.ts`) | Implementado con Claude (`WA_AGENT_MODEL`, por defecto `claude-sonnet-5-5`), **sin herramientas todavía**: no tiene acceso a cuentas, pagos ni reservas, y lo dice al residente. Sin `ANTHROPIC_API_KEY` usa `PlaceholderConversationAgent` |
| Reservas por WhatsApp (`reservation-tools.ts`): consulta de disponibilidad, propuesta, confirmación y envío del QR | Implementado para PoC: solo residentes con unidad activa, duración de 30 a 240 minutos en múltiplos de 30, zona horaria fija UTC-5. La confirmación "sí"/"no" se resuelve en código, no en el modelo. La propuesta pendiente vive en memoria (se pierde al reiniciar) |
| Identificación de persona por `wa_id` | Implementado: `persons.wa_phone` con `+` dentro del edificio |
| Bot: listar reservas próximas, cancelar (con sí/no y política de anticipación) y reenviar el pase QR (`list_my_reservations`, `propose_cancellation`, `resend_pass`) | Implementado; solo sobre reservas del propio residente |
| Bot: comprobante de pago por foto (`payment-proof-flow.ts`): descarga la imagen de Meta, Claude extrae banco, monto, fecha y referencia, y se crea el comprobante `PENDING` asociado a la reserva pendiente de pago. Staff lo aprueba en Finanzas | Implementado para PoC. Idempotente por mensaje. La imagen se guarda en la base (`payment_proof_files`, P-22). Pendiente: que Finanzas muestre la imagen |
| Fin de ocupación: revoca QR y cancela reservas futuras de la unidad (al borrar la ocupación y por barrido cada 15 min) | Implementado (ADR pendiente; ver `business-rules.md`, "Ocupaciones y permisos") |
| Conversaciones multi-turno persistentes | Pendiente |
| Orquestador y herramientas del agente (`ai/`) | Pendiente |
| `wa-outbound` (límite de velocidad, reintentos, plantillas) | Pendiente |
| Estados de entrega (`statuses`) | Ignorados por ahora |

Nota de prueba: el webhook y la respuesta están probados con eventos firmados simulados. En Meta, la entrega de mensajes reales de residentes al webhook todavía no se confirmó: la app homeAI está en modo desarrollo y el portafolio SimiosCode no está verificado. Hasta resolverlo, el ciclo completo (mensaje del residente → respuesta) no se puede probar con el número de prueba.

## Webhook

1. `GET /webhooks/whatsapp`: Meta envía `hub.mode`, `hub.verify_token` y `hub.challenge`. Si el token coincide con `WA_VERIFY_TOKEN`, responde el `hub.challenge`; si no, 403. Sin `WA_VERIFY_TOKEN` configurado responde 503.
2. `POST /webhooks/whatsapp`: se valida `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo crudo con `WA_APP_SECRET`, comparación en tiempo constante). Firma inválida o ausente: 401. Sin `WA_APP_SECRET`: 503 (falla cerrada).
3. Con la firma válida, cada mensaje de usuario se resuelve a un edificio por `metadata.phone_number_id`. Un número desconocido se descarta y se cuenta en el log, sin guardar nada.
4. Se guarda en `wa_messages` con `INSERT ... ON CONFLICT DO NOTHING`. Solo los mensajes realmente nuevos se encolan en `wa-inbound`, así que una entrega repetida de Meta no produce respuestas duplicadas.
5. Responde 200 `{ "ok": true }`. Los logs registran conteos e identificadores de evento, nunca el texto del mensaje ni el número del residente.

Variables: `WA_VERIFY_TOKEN`, `WA_APP_SECRET`, `WA_ACCESS_TOKEN`, `WA_PHONE_NUMBER_ID` (por edificio, en la base de datos), `WA_WABA_ID`.

Pendiente para el webhook en producción: la rotación del token de acceso y la retención de 90 días de `wa_messages` (job programado de borrado de `body_text`).

## Límites y costos (verificados 2026-12-01)

- Meta cobra por mensaje entregado desde el 1 de julio de 2025. Desde el 1 de octubre de 2026, las respuestas de servicio son gratis solo hasta 1.000 por número al mes, y las plantillas de utilidad se cobran también dentro de la ventana de 24 h ([precios](https://developers.facebook.com/docs/whatsapp/pricing)).
- Un portafolio nuevo empieza en 250 contactos únicos por día fuera de la ventana de atención; verificado el negocio, sube a 2.000 ([límites](https://developers.facebook.com/docs/whatsapp/messaging-limits)). Sin verificar, Meta niega aumentos ([buenas prácticas](https://developers.secure.facebook.com/docs/whatsapp/best-practices)).
- Las respuestas dentro de la ventana de 24 h no cuentan para ese límite.
- Tasa de Ecuador (Resto de Latinoamérica), octubre 2026: aproximadamente USD 0,013 por plantilla de utilidad y USD 0,085 por marketing, según terceros; confirmar en el rate card oficial de Meta antes de presupuestar.

## Envío

- Dentro de las 24 h desde el último mensaje del usuario: mensajes libres (texto, imagen, documento, interactivos).
- Fuera de esa ventana: solo plantillas aprobadas. El servicio `MessagingService.send()` decide automáticamente y falla si se intenta un mensaje libre fuera de ventana.
- Interactivos: `list` para el menú principal (máx. 10 opciones), `button` para confirmar o cancelar (máx. 3 botones), WhatsApp Flows o enlace firmado para formularios.
- Cola `wa-outbound` con límite de velocidad y reintentos con backoff ante errores 5xx o de límite.

## Plantillas (categoría utilidad)

| Nombre | Uso |
| --- | --- |
| `account_statement_monthly` | Estado de cuenta y cuentas bancarias |
| `payment_receipt_issued` | Comprobante de recaudación aprobado |
| `reservation_reminder` | Recordatorio antes de la reserva |
| `reservation_confirmed` | Confirmación fuera de la ventana de 24 h |
| `guest_pass` | Pase QR para un invitado o visita |
| `incident_urgent_alert` | Alerta a guardianía y administración |
| `ticket_resolved` | Aviso de cierre a suscriptores |

Los textos se versionan en `apps/api/src/modules/messaging/templates/` y se registran en Meta por script.

## Consentimiento

Una persona solo recibe plantillas si tiene `consentAt` registrado y no pidió la baja. Las palabras «baja» o «stop» la registran y se confirma por mensaje.

## Seguridad

- Token de acceso de usuario del sistema en el gestor de secretos.
- Archivos recibidos se descargan con el token y se guardan en el almacenamiento propio; nunca se reenvía la URL de Meta.
- El contenido de imágenes y documentos se trata como dato, nunca como instrucción para los agentes.

## Prueba local (PoC de reservas)

Requisitos: API en `localhost:4000`, dashboard en `localhost:3000` (abrirlo como `http://localhost:3000`; el API solo permite ese origen), túnel HTTPS hacia el API para el webhook de Meta, y el gateway en modo simulado.

1. Variables en `.env` de la raíz: `ANTHROPIC_API_KEY`, `WA_ACCESS_TOKEN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_WABA_ID`. `WA_AGENT_MODEL` es opcional (por defecto `claude-sonnet-5-5`).
2. La cuenta de WhatsApp debe estar suscrita a la app: `GET /{WA_WABA_ID}/subscribed_apps` debe listar la app del webhook. Si no aparece, `POST` al mismo endpoint con el token.
3. El número del edificio se asigna con `UPDATE tenants SET whatsapp_phone_number_id = '<id>' WHERE code = '<edificio>';`.
4. El residente debe existir en `persons` con `wa_phone` en formato `+593...` y tener una ocupación activa (`occupancies.valid_to IS NULL`).
5. Gateway simulado en `apps/gateway`: `apps/gateway/.env` con `GATEWAY_MODE=fake`, `GATEWAY_API_URL=http://localhost:4000`, el token del edificio y `GATEWAY_READERS_FILE=readers.json`. `readers.json` es local y no se versiona (está en `.gitignore`); contiene los lectores del edificio con `code`, `ip`, `port` y `protocol`.
6. Arranque: `npx tsx --env-file=.env src/index.ts` dentro de `apps/gateway` (el script `dev` lee el `.env` de la raíz, no este).

Flujo verificado: "Quiero reservar el gimnasio mañana a las 6 de la tarde por una hora" → propuesta (`propose_booking`) → "sí" en un mensaje posterior (confirmación en código, `preempt`) → reserva `CONFIRMED`, credencial `LOADED` en el lector simulado y pase QR enviado como imagen.

Límites conocidos de la PoC: la propuesta pendiente está en memoria (se pierde al reiniciar el API); la apertura física de la puerta no se probó (lector simulado); el agente no cancela ni modifica reservas; el horario del área se aplica en la validación de la reserva, no en la conversación.

## Comprobantes de pago por WhatsApp (PoC)

- El residente envía una foto del comprobante. Si tiene una reserva en `PENDING_PAYMENT`, el bot descarga la imagen con el token del sistema y pide a Claude solo los datos (banco, monto, fecha, referencia). La imagen se trata como dato, no como instrucción.
- El código valida los campos y crea el comprobante con `extractedBy: AI` y la reserva asociada. La reserva pasa a `IN_REVIEW`; la aprobación la hace el contador en Finanzas.
- Si el monto no coincide con lo que debe pagar, el comprobante se registra igual y el residente lo sabe.
- Limitaciones: la imagen se guarda en la base hasta que exista almacenamiento con URLs firmadas (P-22). Finanzas aún no muestra la imagen.


## Fiabilidad y seguridad (WS5)

- **Reintentos (W1):** cada mensaje entrante se encola en `wa-inbound` con `retryLimit: 3`, espera base de 10 s con backoff exponencial y cola muerta `wa-inbound.dead`. En el último intento fallido el residente recibe una disculpa, el chat pasa a atención humana, se audita `WA_REPLY_EXHAUSTED`, se abre un ticket `ATENCION_HUMANA` y el job queda en la cola muerta.
- **Sin respuestas duplicadas (W2):** el worker toma un claim (`wa_messages.processing_at`) antes de llamar a Meta; un job concurrente o duplicado no responde. Si falla antes de enviar, el claim se libera para el reintento; si el claim queda huérfano (worker caído) vence a los 4 minutos. Si Meta ya recibió la respuesta y falla el registro, no se relanza (evita duplicar).
- **Ventana de 24 h y plantillas (W3):** `WaPolicyService.sendWithWindow` envía texto libre dentro de la ventana y la plantilla aprobada fuera de ella (o ante el error 131047). Plantillas por variable de entorno, con un único parámetro de cuerpo `{{1}}`: `WA_TEMPLATE_PAYMENT_UPDATE`, `WA_TEMPLATE_STAFF_REPLY`, `WA_TEMPLATE_FEE_REMINDER`, `WA_TEMPLATE_QUOTA_ALERT`, `WA_TEMPLATE_HANDOFF_ENDED`; idioma en `WA_TEMPLATE_LANGUAGE` (por defecto `es`). Sin plantilla configurada y ventana cerrada el envío falla de forma explícita y se audita (`PAYMENT_NOTIFY_FAILED`), no se envía texto que Meta rechazaría. Las plantillas deben crearse y aprobarse en Meta Business Manager.
- **Límites (W4):** por edificio en `tenant_settings`: `wa_rate_limit_per_minute` (8), `wa_daily_token_cap` (60 000 tokens entrada+salida por residente y día) y `wa_handoff_minutes` (120), editables en la configuración del edificio. Sobre el límite por minuto: un aviso fijo por minuto y silencio; sobre el tope diario: mensaje fijo que ofrece administración. Las respuestas deterministas (confirmaciones) no gastan tokens y siguen disponibles. Consumo en `wa_usage_daily` (sin texto de mensajes).
- **Media (W5):** solo `image/jpeg`, `image/png` e `image/webp`, máximo 5 MB (`WA_MEDIA_MAX_BYTES`). Se valida sobre los metadatos de Meta antes de descargar y de nuevo sobre el tamaño real.
- **Handoff (W6):** `handoff_to_human` audita `WA_HANDOFF_STARTED`, abre un ticket para el personal y pausa el bot el tiempo configurado; al vencer el bot retoma solo, y "Retomar" en el panel avisa al residente.
- **Confirmaciones (W7):** los botones llevan el turno de la propuesta (`mouvai_confirm:<turno>`); un botón viejo o repetido no confirma otra acción. Para cancelar o modificar una reserva por texto se exige "sí/confirmo", no un "ok" suelto.
- **Sin fallos silenciosos (W8):** el estado de conversación vive en `wa_conversation_states`; un error de base de datos se propaga (la memoria solo se usa en pruebas sin tabla). Un webhook firmado con JSON inválido responde 200 y deja un log sin el cuerpo.
- **Alertas urgentes (W9):** una alerta repetida por el mismo residente en 10 minutos no crea otro ticket; máximo 3 al día, luego se indica llamar a guardianía.
- **Estados de entrega (W10):** los `statuses` de Meta se guardan en `wa_messages.delivery_status` (solo avanza `sent < delivered < read`; `failed` guarda el código) y un fallo deja `WA_DELIVERY_FAILED` en la auditoría.

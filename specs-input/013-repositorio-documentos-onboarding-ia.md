# 013 · Repositorio documental por edificio y onboarding asistido por IA

## Para /speckit.specify

Queremos que dar de alta un edificio nuevo sea tan simple como crear el edificio, subir sus documentos (manual de áreas comunales, reglamento interno, tarifario, circulares) y su archivo de departamentos/propietarios, para que el sistema proponga automáticamente la configuración editable del edificio y el bot de WhatsApp sepa responder desde el primer minuto con base en esos documentos — sin perder el control determinístico de reservas, cobros y accesos (ADR-0003 y ADR-0009).

Historias:
1. Como Superadministrador o Administrador, quiero un repositorio de documentos de mi edificio donde pueda subir archivos (PDF, DOCX, Markdown o texto), ver la lista de documentos cargados, reemplazar una versión actualizada, activar/desactivar su uso por el bot, descargar el original y eliminar documentos obsoletos.
2. Como Residente en WhatsApp, quiero preguntar cualquier norma del reglamento de mi edificio (mascotas, mudanzas, ruidos, horarios de recepción, sanciones, uso de áreas) y recibir respuestas precisas basadas exclusivamente en los documentos vigentes de mi edificio, incluso si uso sinónimos distintos a la redacción literal del manual.
3. Como Superadministrador o Administrador, quiero subir el manual o reglamento de un edificio nuevo y ejecutar un análisis asistido por IA que extraiga un borrador estructurado de la configuración del edificio (datos generales, horarios de atención, tipologías, áreas comunales, horarios, tarifas, combos, garantía, parqueadero, políticas de reserva/cancelación/modificación y roles) junto con un listado claro de los parámetros que el documento no define.
4. Como Superadministrador o Administrador, quiero revisar, corregir y completar ese borrador en una pantalla visual (viendo qué proviene del documento y qué quedó como vacío pendiente) y aprobarlo con un botón para cargarlo de forma atómica al edificio.
5. Como Superadministrador o Administrador, quiero completar el alta del edificio en el mismo asistente subiendo el Excel/CSV de unidades, propietarios y ocupaciones con vista previa y confirmación.
6. Como Administrador, quiero poder definir instrucciones opcionales de tono o bienvenida para el bot de mi edificio, y ver/retomar desde el dashboard las conversaciones que el bot derivó a atención humana.

Criterios de aceptación:
- Un documento subido en el edificio A nunca es accesible ni buscable desde el edificio B (aislamiento estricto con `tenant_id` y RLS).
- Al subir o reemplazar un PDF/DOCX/MD/TXT, el texto se extrae e indexa automáticamente en menos de 1 minuto (o mediante job asíncrono con estado visible: `PROCESSING`, `READY`, `FAILED`) y el bot lo consulta inmediatamente sin reiniciar servidores ni correr scripts CLI.
- La descarga del archivo original usa URL firmada de corta duración (principio VIII) y al eliminar un documento se eliminan tanto sus fragmentos indexados como el archivo almacenado.
- La extracción IA de configuración nunca modifica directamente un edificio: siempre genera un borrador versionado (`DRAFT`) con los vacíos detectados (`missingFields[]`) que requiere aprobación explícita de `ADMIN` o `SUPERADMIN` antes de aplicarse, dejando registro en `audit_logs`.
- Aplicar un borrador aprobado valida toda la configuración contra los mismos esquemas estrictos de `importConfig` y `reservationPolicy`, actualiza el edificio en una transacción e invalida la caché del bot.
- Las instrucciones personalizadas del bot por edificio nunca pueden anular reglas de seguridad ni el flujo obligatorio de herramientas y confirmación (ADR-0003).
- El dashboard muestra los chats en estado de derivación humana (*handoff*) y permite al staff reactivar el bot manualmente antes de que expire la pausa.

Fuera de alcance: ejecución autónoma de reservas o cobros por el LLM sin pasar por `packages/rules`, entrenamiento o fine-tuning de modelos propios, OCR avanzado de planos arquitectónicos.

## Para /speckit.plan

Respetar la constitución (principios I, II, III, IV, VII y VIII), [ADR-0003](docs/adr/0003-llm-interpreta-codigo-decide.md), [ADR-0007](docs/adr/0007-colas-en-postgresql.md), [ADR-0009](docs/adr/0009-repositorio-documental-y-onboarding-asistido.md) y los skills `nestjs-module`, `prisma-multitenant`, `dashboard-ui` y `agentes-ia`.

- **Esquema (`apps/api/prisma/schema.prisma`, todo con `tenant_id` + RLS):**
  - `TenantDocument`: `id`, `tenantId`, `title`, `category` (`MANUAL | BYLAWS | TARIFF | CIRCULAR | OTHER`), `fileName`, `mimeType`, `sizeBytes`, `storageKey`, `version`, `status` (`PROCESSING | READY | FAILED`), `errorMessage`, `enabledForBot`, `chunkCount`, `uploadedBy`, `createdAt`, `updatedAt`.
  - Vincular `TenantManualChunk` a `documentId` (`ON DELETE CASCADE`) y agregar columna opcional `embedding vector(1536)` (usando `pgvector` ya presente en PostgreSQL) o interfaz de búsqueda híbrida (FTS español + similitud coseno cuando haya proveedor de embeddings configurado, con degradación limpia a FTS).
  - `OnboardingDraft`: `id`, `tenantId`, `sourceDocumentIds`, `status` (`EXTRACTING | READY_FOR_REVIEW | APPLIED | DISCARDED | FAILED`), `extractedConfig` (`Json`), `missingDecisions` (`Json`: lista de `{ fieldPath, question, suggestedDefault, reason }`), `reviewedBy`, `appliedAt`, `createdAt`.
  - `TenantSettings.botInstructions` (`String?`, acotado en longitud) para tono/saludo opcional del edificio.
- **Almacenamiento y extracción de texto (`apps/api/src/modules/documents`):**
  - Interfaz `DocumentStorage` (implementación Cloud Storage en producción con URLs firmadas de corta duración y almacenamiento local/DB para desarrollo/pruebas, según principio X).
  - Parseo de PDF (`pdf-parse` o equivalente liviano), DOCX (`mammoth`) y MD/TXT en job de `pg-boss` para no bloquear HTTP; reindexación transaccional en `ManualSearchService` e invalidación de caché del bot.
  - Endpoints: `GET /documents`, `POST /documents`, `POST /documents/:id/replace`, `PATCH /documents/:id` (`title`, `category`, `enabledForBot`), `GET /documents/:id/download-url`, `DELETE /documents/:id`.
- **Extractor IA de onboarding (`apps/api/src/modules/onboarding`):**
  - Interfaz `ConfigExtractor` con implementación Claude (salida estructurada validada con `zod` / DTOs contra el esquema exacto de `ImportBuildingConfigDto` + `reservationPolicy`) y fake determinístico para pruebas (principio X).
  - Contenido de documentos delimitado estrictamente como dato no confiable (protección contra *prompt injection*, principio IV).
  - Endpoints: `POST /onboarding/extract` (enqueued via `pg-boss` desde `documentIds`), `GET /onboarding/drafts`, `GET /onboarding/drafts/:id`, `PATCH /onboarding/drafts/:id` (ediciones del admin), `POST /onboarding/drafts/:id/apply` (reutiliza lógica transaccional de `TenantsService.importConfig` + auditoría).
- **Gestión de handoff WhatsApp (`apps/api/src/modules/messaging`):**
  - Endpoints `GET /messaging/handoffs` y `POST /messaging/handoffs/:waPhone/resume` para listar conversaciones pausadas y reactivar el bot.
  - Inyectar `TenantSettings.botInstructions` en una sección secundaria delimitada del prompt del sistema (nunca por encima de las reglas de herramientas/confirmación).
- **Dashboard (`apps/web`):**
  - Nueva pestaña/sección **«Documentos del edificio»** en `/dashboard/config` (o `/dashboard/documents`): subir, reemplazar, activar/desactivar para bot, descargar, ver estado de indexación y botón «Extraer reglas con IA».
  - **Asistente de alta de edificio** (3 pasos en `/dashboard/buildings/onboarding` o drawer guiado): 1) Datos base + subir manuales, 2) Revisar/editar borrador IA y completar vacíos resaltados, 3) Subir Excel/CSV de catastro (reutilizando `preview`/`confirm`) → resumen de edificio listo.
  - Panel en dashboard para ver y reactivar chats en *handoff*.

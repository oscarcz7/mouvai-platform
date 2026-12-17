# Plan técnico · 013-repositorio-documentos-onboarding-ia

- **Prisma + migración `20261217010000_tenant_documents_and_onboarding_drafts`:**
  - Tablas `tenant_documents` y `onboarding_drafts` con `tenant_id` y RLS forzado.
  - Columna `document_id` (nullable, `ON DELETE CASCADE`) en `tenant_manual_chunks`.
  - Columna `bot_instructions` en `tenant_settings`.
- **Módulo `documents` (`apps/api/src/modules/documents/`):**
  - Extractores de texto sin dependencias frágiles: UTF-8 (MD/TXT/CSV), DOCX (ZIP+XML vía `zlib`) y PDF (flujo local + respaldo Claude nativo PDF cuando `ANTHROPIC_API_KEY` está configurado).
  - Descarga con token firmado HMAC de corta duración (constitución VIII).
  - Reindexación automática en `tenant_manual_chunks` respetando `enabledForBot` e invalidación de caché del bot.
  - Endpoints: `GET /documents`, `POST /documents`, `POST /documents/:id/replace`, `PATCH /documents/:id`, `GET /documents/:id/download-url`, `GET /documents/download/:token`, `DELETE /documents/:id`.
- **Módulo `onboarding` (`apps/api/src/modules/onboarding/`):**
  - Interfaz `ConfigExtractor` con implementación Claude (protección contra *prompt injection*, salida JSON estructurada validada + `missingDecisions[]`) y heurística/fake determinístico para pruebas y modo sin API key (constitución X).
  - Endpoints: `POST /onboarding/extract`, `GET /onboarding/drafts`, `GET /onboarding/drafts/:id`, `PATCH /onboarding/drafts/:id`, `POST /onboarding/drafts/:id/apply` (reutiliza `TenantsService.importConfig` + auditoría).
- **Módulo `messaging`:**
  - Endpoints `GET /messaging/handoffs` y `POST /messaging/handoffs/:waId/resume` para ver y reactivar chats en derivación humana.
  - Inyección delimitada y segura de `TenantSettings.botInstructions` en `ConversationContextService`.
- **Dashboard (`apps/web`):**
  - Pestaña **Documentos** en `/dashboard/config` (subir/reemplazar/activar para bot/descargar/borrar + botón «Extraer reglas con IA»).
  - Pantalla/Asistente de revisión de borrador IA con vacíos detectados editables y botón «Aplicar al edificio», más campo `botInstructions` y panel de chats en *handoff*.

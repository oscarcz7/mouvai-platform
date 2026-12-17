# Tareas · 013-repositorio-documentos-onboarding-ia

1. [x] Crear rama `feat/013-repositorio-documentos-onboarding-ia` y documentos de especificación (`spec.md`, `plan.md`, `tasks.md`).
2. [x] Crear migración Prisma `20261217010000_tenant_documents_and_onboarding_drafts` (`tenant_documents`, `onboarding_drafts` con RLS, `document_id` en `tenant_manual_chunks`, `bot_instructions` en `tenant_settings`).
3. [x] Implementar módulo `documents` (extracción TXT/MD/DOCX/PDF, almacenamiento + URL firmada corta, indexación automática en `ManualSearchService`, pruebas unitarias).
4. [x] Implementar módulo `onboarding` (`ConfigExtractor` con Claude + respaldo determinístico, `extract`/`drafts`/`patch`/`apply`, pruebas unitarias).
5. [x] Exponer gestión de *handoffs* (`/messaging/handoffs`, `/resume`) e inyectar `botInstructions` en `ConversationContextService` / `CatalogService`.
6. [x] Construir UI en Dashboard (`apps/web`): pestaña Documentos, revisión/aplicación de borradores IA, instrucciones del bot y panel de *handoffs*.
7. [x] Ejecutar `typecheck` y todas las pruebas unitarias del monorepo y hacer commit.

# 012 · Paridad multi-edificio, editabilidad completa y onboarding sin CLI

## Para /speckit.specify

Hoy dar de alta o ajustar un segundo edificio requiere pasos manuales en base de datos o CLI, algunos parámetros guardados en el configurador no son respetados por el motor ni por WhatsApp, y varias pantallas arrastran valores y textos propios del Edificio NOAH. Necesitamos que cualquier edificio nuevo pueda crearse, configurarse y operarse completamente desde el dashboard, con paridad estricta entre panel web, bot de WhatsApp y lectores de acceso.

Historias:
1. Como Superadministrador, quiero crear un edificio nuevo (desde cero, clonando otro o importando una plantilla JSON) y configurar todos sus datos —incluido su número de WhatsApp, logo, políticas de cobro y administrador inicial— sin tocar SQL ni consola.
2. Como Superadministrador, quiero navegar directamente al configurador de cualquier edificio que seleccione para revisar o ajustar sus parámetros antes de entregarlo al administrador.
3. Como Administrador, quiero editar horarios diferenciados por día de la semana en cada área comunal sin que el formulario sobrescriba ni destruya horarios existentes.
4. Como Administrador, quiero editar tipologías, áreas, combos de limpieza, personas y ocupaciones existentes sin tener que eliminarlos y volverlos a crear (evitando cancelar reservas por error al corregir una ocupación).
5. Como Administrador, quiero cargar masivamente unidades, propietarios y ocupaciones desde un archivo CSV/Excel con vista previa de errores antes de confirmar.
6. Como Administrador, quiero que todos los parámetros que configuro (inicio de semana para frecuencias, tratamiento de limpieza al cancelar, redondeo de parqueadero, confirmación con cargo de limpieza, suspensión temporal de unidad y zona horaria del edificio) se apliquen de forma idéntica en el dashboard, el bot de WhatsApp y los lectores QR.
7. Como Residente (incluidos arrendatarios y huéspedes con fecha de salida definida), quiero reservar por WhatsApp respetando la duración máxima configurada para cada área, declarando asistentes y combos, en la zona horaria real de mi edificio.
8. Como Administrador de un edificio distinto a NOAH, quiero ver la marca/logo de mi edificio y etiquetas dinámicas acordes a mis parámetros configurados, sin textos ni valores fijos de NOAH ni mensajes de prueba PoC.

Criterios de aceptación:
- `frequencyWeekStart`, `cancellationPolicy.cleaningFeeHandling` y `ParkingConfig.rounding` producen efectos verificables con pruebas de aceptación y rechazo en `packages/rules` y servicios del backend.
- `Unit.suspendedUntil` existe en base de datos, es editable por administración (con auditoría) y activa la regla R03 al reservar.
- El aforo en áreas compartidas (`SHARED`) valida el pico simultáneo real y no rechaza reservas válidas cuyos solapamientos vecinos no coinciden entre sí.
- Editar un área con horarios por día desde `/dashboard/config` conserva y permite modificar cada día de la semana.
- `whatsappPhoneNumberId`, `confirmWithCleaningCharge` y `logoUrl` se editan desde API y dashboard, y `cloneTenant` / `importConfig` preservan `confirmWithCleaningCharge`.
- El bot de WhatsApp usa la zona horaria del edificio (nunca `-05:00` fijo), valida duración según el área (sin tope fijo de 240 min), permite reservar combos y declarar asistentes, reconoce residentes con `validTo >= ahora`, ejecuta toda lectura bajo RLS (`withTenant`) e invalida su caché de contexto al guardar cambios de catálogo o edificio.
- El Edge Gateway formatea `beginTime`/`endTime` usando la zona horaria del edificio.
- Un Superadministrador puede invitar al administrador del edificio, importar configuración JSON y abrir `/dashboard/config` del edificio desde el dashboard sin usar CLI.
- No quedan valores ni textos propios de NOAH ni leyendas de PoC/FakeDevice visibles en el dashboard o credenciales de otros edificios.

Fuera de alcance: nuevas modalidades de tarifa/turnos/cancelación por área (ver `006b-politicas-reserva.md`), repositorio documental y extracción IA de manuales (ver `013-repositorio-documentos-onboarding-ia.md`), soporte multimoneda/multilenguaje fuera de Ecuador.

## Para /speckit.plan

Respetar la constitución (especialmente principios I, II, III, V y VII) y los skills `reglas-reservas`, `nestjs-module`, `prisma-multitenant`, `dashboard-ui`, `whatsapp-canal` y `hikvision-gateway`.

- **Motor (`packages/rules`):**
  - Pasar `frequencyWeekStart` a `getLocalDateParts` / cálculo de semana en R08.
  - Soportar `rounding: 'CEIL_HOUR' | 'EXACT_MINUTE'` en `calculateParkingOvertime`.
  - Corregir R09 (`SHARED`) con algoritmo de barrido de eventos (*sweep line*) para calcular ocupación simultánea pico.
  - Incorporar `cleaningFeeHandling` (`NON_REFUNDABLE | REFUNDABLE | CREDIT`) en la lógica de cancelación.
- **Esquema y Backend (`apps/api`):**
  - Migración Prisma: columna `suspended_until` (nullable `timestamptz`) en `units`.
  - Exponer `whatsappPhoneNumberId` en `CreateTenantDto` / `UpdateTenantDto` / `ImportTenantInfoDto`.
  - Exponer `confirmWithCleaningCharge` en `UpsertSettingsDto`, `CatalogService.upsertSettings`, `ImportBuildingConfigDto`, `TenantsService.importConfig` y `TenantsService.cloneTenant`.
  - Añadir endpoints `PATCH` para `CleaningCombo`, `UnitType`, `Amenity`, `Person` y `Occupancy`; evitar borrados huérfanos en `deleteAmenity` (validar referencias en combos y lectores).
  - Llamar a `ConversationContextService.invalidate(tenantId)` desde `TenantsService.update` y mutaciones de `CatalogService`.
- **WhatsApp (`apps/api/src/modules/messaging`):**
  - Reemplazar `LOCAL_OFFSET = '-05:00'` y `America/Guayaquil` fijos en `claude-conversation-agent.ts`, `reservation-tools.ts`, `building-tools.ts` e `inbound-reply.service.ts` por `tenant.timezone`.
  - Eliminar límite fijo `30..240 min` y múltiplos de `30` en `reservation-tools.ts` (delegar validación al motor/catálogo); habilitar `amenityIds[]` (combos) y `declaredAttendees`.
  - Corregir consulta de ocupación en `inbound-reply.service.ts` para aceptar `validTo: null` o `validTo >= now` y soportar selección cuando un residente tiene múltiples unidades.
  - Envolver la lectura de `tenantSettings` en `propose_cancellation` dentro de `prisma.withTenant(ctx, ...)`.
  - Persistir confirmaciones pendientes de reserva/cancelación en `WaConversationState` (eliminando `PendingBookingStore` en memoria).
- **Gateway (`apps/gateway`):**
  - Recibir/configurar `timezone` por tenant/comando y pasarlo a `HikvisionIsapiDevice`; eliminar `'Reserva NOAH'` y sacar `readers.json` de NOAH a un ejemplo (`.example.json`).
- **Dashboard (`apps/web`):**
  - Habilitar editor de horarios por día (`all` o por día `MON..SUN`) en `/dashboard/config`.
  - Agregar `confirmWithCleaningCharge`, `whatsappPhoneNumberId`, `logoUrl` (renderizado en sidebar/login/pases) e importador JSON en `/dashboard/buildings`.
  - Permitir a `SUPERADMIN` seleccionar edificio y acceder a `/dashboard/config` desde la navegación; habilitar botón de invitación en `/dashboard/users` usando `authApi.inviteStaffUser`.
  - Conectar UI de importación CSV/Excel de catastro a `POST /cadastre/import/preview` y `confirm`, y agregar edición (`PATCH`) de personas y ocupaciones.
  - Eliminar textos y defaults de NOAH (`Horario (Ecuador)` → zona horaria del edificio, etiquetas dinámicas de anticipación, quitar horarios prellenados de NOAH y textos de `FakeDevice`/PoC).

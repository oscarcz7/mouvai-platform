# Tareas · 012-paridad-configuracion-onboarding

1. [x] Crear rama `feat/012-paridad-configuracion-onboarding` y documentos de especificación (`spec.md`, `plan.md`, `tasks.md`).
2. [x] Actualizar `packages/rules` (`frequencyWeekStart`, `ParkingConfig.rounding`, pico simultáneo R09 `SHARED`, `zonedLocalToUtc`, soporte de claves `MON`/`MONDAY`) y sus pruebas unitarias.
3. [x] Agregar migración `20261216000000_unit_suspended_until` en `units` y conectar `frequencyWeekStart`, `suspendedUntil`, `cleaningFeeHandling` y `ParkingConfig.rounding` en `apps/api`.
4. [x] Exponer en API `whatsappPhoneNumberId`, `confirmWithCleaningCharge` (incl. `importConfig` y `cloneTenant`), `PATCH` de combos/personas/ocupaciones, protección de `deleteAmenity` e invalidación de caché del bot.
5. [x] Corregir WhatsApp (`tenant.timezone`, duración sin tope 240 min, combos y `declaredAttendees`, `validTo >= now`, RLS en `propose_cancellation`). *(Nota: persistencia de `PendingBookingStore` en DB queda como mejora opcional para despliegue multi-réplica).*
6. [x] Actualizar Edge Gateway (`GATEWAY_TIMEZONE` configurable, eliminar `'Reserva NOAH'`).
7. [x] Actualizar Dashboard (`apps/web`): editor de horarios por día sin pérdida de datos, `whatsappPhoneNumberId`, `confirmWithCleaningCharge`, `logoUrl`, importador JSON, acceso `SUPERADMIN` a `/dashboard/config` y `/dashboard/cadastre`, invitación de admins en `/dashboard/users`, importación CSV, suspensión R03 y edición en `/dashboard/cadastre`, y limpieza de textos/defaults de NOAH y PoC.
8. [x] Ejecutar `typecheck` y pruebas unitarias en `packages/rules`, `apps/api`, `apps/gateway` y `apps/web`.


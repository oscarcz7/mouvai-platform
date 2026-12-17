# 006b · Políticas de reserva, tarifas, cancelación y modificación por área

## Para /speckit.specify

Cada edificio tiene formas distintas de regular sus áreas comunales: unos cobran por hora, otros por evento o limpieza, unos trabajan por turnos fijos y otros por rango libre, unos exigen aprobación previa o garantía distinta por área, y cada área puede tener sus propias reglas de duración mínima/máxima, topes diarios de usos u horas, cancelación tardía y modificación. Hoy el sistema solo soporta el molde del Edificio NOAH con una política de cancelación global y sin modificación controlada. Necesitamos un modelo de políticas por área común (con herencia desde valores por defecto del edificio) que aplique por igual en dashboard, WhatsApp y el addendum del manual.

Historias:
1. Como Administrador, quiero configurar por cada área los límites de uso: duración mínima y máxima, incrementos o turnos fijos, buffer entre reservas, horarios partidos (y cruce de medianoche si aplica), anticipación mínima y horizonte máximo de reserva, usos por periodo (con reglas combinables como 1/día y 3/semana), tope de horas por día/semana, tope de reservas futuras activas y alcance por unidad o por persona.
2. Como Administrador, quiero agrupar áreas que comparten cupo (por ejemplo, Hidromasaje 1 y 2) o declarar exclusión mutua entre un espacio completo y sus sub-espacios (Salón Completo vs Salón A/B), así como definir aforo propio para un combo.
3. Como Administrador, quiero elegir cómo cobra cada área: gratis, tarifa plana (limpieza/evento), por hora, por turno o por asistente; definir si requiere pago previo, si se carga a cuenta por pagar o si requiere aprobación manual de administración; y fijar garantía, cupo de invitados incluidos y recargo por invitado extra a nivel de área si difiere del valor general del edificio.
4. Como Administrador, quiero configurar por área la ventana de cancelación gratuita, el cargo por cancelación tardía y la política de reembolso/crédito, pudiendo condonar el cargo caso por caso con motivo obligatorio y registro en auditoría.
5. Como Administrador, quiero permitir que residentes y administradores modifiquen una reserva existente (conservando su identificador, pago y cargo ya registrados) dentro de la ventana y límite de cambios configurados por área, recalculando el monto y anexando la diferencia como cargo pendiente o crédito a favor según política del edificio.
6. Como Residente en WhatsApp, quiero poder modificar una reserva mía siguiendo exactamente las mismas reglas del dashboard, viendo antes el resumen de cambios y diferencia de costo para confirmar con botón.
7. Como Administrador, quiero configurar si un edificio aplica o no la restricción de propietario cuando existe arrendatario fijo, si un área específica exige estar al día en mora, y gestionar feriados o bloqueos administrativos desde el calendario.
8. Como Administrador, quiero generar automáticamente un resumen/addendum de políticas por área a partir de la configuración vigente para que el manual del edificio y el sistema nunca se desalineen.

Criterios de aceptación:
- Toda regla de área hereda los valores por defecto del edificio si no se sobreescribe en el área.
- Una única función pura en `packages/rules` resuelve la política efectiva de un área y evalúa creación, modificación y cancelación; el dashboard y WhatsApp producen el mismo resultado para las mismas entradas.
- Las reservas que violen duración mínima, paso/turno fijo, buffer, anticipación mínima/máxima, tope de horas/día, pool compartido o límite de reservas futuras son rechazadas con código estable y mensaje claro en español.
- Un área configurada con aprobación manual nace en `PENDING_APPROVAL`, bloquea el espacio y pasa a `CONFIRMED` o `REJECTED` por acción auditada de administración.
- Cancelar fuera de la ventana genera el cargo de cancelación tardía en la cuenta de la unidad; condonarlo exige rol `ADMIN`/`SUPERADMIN`, motivo obligatorio y auditoría.
- Modificar una reserva excluye la propia reserva del conteo de límites y disponibilidad, respeta ventana sobre la hora original y límite de cambios (`changeCount`), recalcula cargos y registra la diferencia en el libro de la unidad.
- La modificación desde WhatsApp exige confirmación explícita con botón y bloquea cambios fuera de ventana indicando la opción de cancelar.
- Las configuraciones existentes del Edificio NOAH siguen funcionando sin cambios disruptivos al aplicar la migración (compatibilidad hacia atrás).

Fuera de alcance: extracción automática de políticas desde PDFs por IA (ver `013-repositorio-documentos-onboarding-ia.md`), pasarela de cobro en línea con tarjeta.

## Para /speckit.plan

Respetar la constitución (principios II, III, IV, V, VI, VII y XI), `docs/politicas-reserva-por-area.md`, `docs/pending-decisions.md` (P-23 a P-29) y actualizar `docs/business-rules.md` en el mismo PR.

- **Esquema (`apps/api/prisma/schema.prisma`):**
  - Agregar `reservationPolicy` (`Json?`, validado con esquema estricto) en `Amenity` y `defaultReservationPolicy` (`Json?`) en `TenantSettings`. Estructura tipada en `@noah/domain`:
    - `schedule`: soporte de múltiples tramos diarios `{ open, close }[]`, `allowOvernight`, `bufferMinutes`, `fixedSlots?: { label, open, close }[]`, `durationStepMinutes`.
    - `limits`: `minDurationMinutes`, `maxDurationMinutes`, `minAdvanceMinutes`, `maxAdvanceDays`, `scope` (`UNIT | PERSON`), `frequencyRules[]` (`{ period, max }`), `maxHoursPerDay`, `maxActiveFuture`, `quotaPoolKey`, `exemptFromArrears`.
    - `pricing`: `model` (`FREE | FLAT | HOURLY | PER_SLOT | PER_ATTENDEE`), `unitAmountCents`, `paymentMode` (`PREPAID | POSTPAID_LEDGER | APPROVAL_REQUIRED`), `depositCents` (override opcional), `guestQuotaMode` (`UNIT_TYPE | FIXED | NONE`), `includedGuestsOverride`, `includeHostInQuota`, `extraGuestDeclaredCentsOverride`.
    - `cancel`: `minHoursBefore`, `feeCents`, `refundPolicy` (`NON_REFUNDABLE | REFUNDABLE | CREDIT`).
    - `modify`: `enabled`, `minHoursBefore`, `maxChangesPerReservation`, `priceDecreasePolicy` (`CREDIT | NO_REFUND`).
  - Agregar en `TenantSettings`: `demoteOwnerWithLongTermTenant Boolean @default(true)` (para parametrizar la regla de `resolveEffectiveRole`).
  - Agregar en `Amenity`: `parentAmenityId` o relación de exclusión mutua (`mutuallyExclusiveAmenityIds` / tabla puente) y en `CleaningCombo`: `capacityOverride Int?`.
  - Agregar en `Reservation`: `changeCount Int @default(0)`, estado `PENDING_APPROVAL` en `ReservationStatus`, y nuevos tipos en `LedgerEntryType`: `RENTAL_FEE`, `CANCELLATION_FEE`.
  - Tabla `TenantHoliday` (con `tenant_id` + RLS) para feriados y horarios especiales.
- **Motor (`packages/rules`):**
  - Implementar `resolveAmenityPolicy(tenantSettings, amenity)` y migrar `evaluateReservation`, más funciones puras `evaluateCancellation` y `evaluateModification`.
  - Mantener compatibilidad leyendo campos legacy (`maxDurationMinutes`, `frequency`, `advancePolicy`, `cleaningFeeCents`, `cancellationPolicy`) como respaldo cuando `reservationPolicy` no los sobreescriba.
  - Pruebas unitarias de aceptación y rechazo para cada nueva regla y código de rechazo en `@noah/domain`.
- **Servicios (`apps/api`):**
  - Actualizar `ReservationsService.create`, `update`, `cancel` (con parámetro `waiveFee` + `waiveReason` restringido a `ADMIN`/`SUPERADMIN`) y agregar `approve` / `reject` para `PENDING_APPROVAL`.
  - Recalcular diferencias de precio en `update()` mediante asientos de ajuste/crédito idempotentes en `reservation-ledger.ts`.
  - Endpoint `GET /catalog/policy-summary` que genera el addendum estructurado/Markdown de políticas del edificio a partir de `resolveAmenityPolicy`.
- **WhatsApp (`apps/api/src/modules/messaging`):**
  - Añadir herramientas `propose_modification` y `confirm_modification` reutilizando `ReservationsService.update` y confirmación con botón en `WaConversationState`.
  - Enriquecer `ConversationContextService` con la política resuelta de cada área (duración mín/máx, turnos, cancelación, modificación, tarifas).
- **Dashboard (`apps/web`):**
  - Rediseñar editor de área en `/dashboard/config` en secciones colapsables (Horarios/Turnos, Límites, Tarifas/Aprobación, Cancelación/Modificación) mostrando qué valores hereda del edificio.
  - Añadir gestión de feriados, bloqueos administrativos en `/dashboard/reservations`, bandeja de reservas `PENDING_APPROVAL`, opción de condonar cargo al cancelar y botón «Exportar addendum del manual».

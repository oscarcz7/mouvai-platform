# Tareas · 006b-politicas-reserva

1. [x] Crear rama `feat/006b-politicas-reserva` y documentos de especificación (`spec.md`, `plan.md`, `tasks.md`).
2. [x] Definir tipos `AmenityReservationPolicy`, códigos/mensajes de rechazo y `resolveEffectiveRole` parametrizable en `packages/domain`.
3. [x] Implementar `resolveAmenityPolicy`, ampliar `evaluateReservation` y crear `evaluateCancellation`, `evaluateModification` y `formatBuildingPolicyAddendum` en `packages/rules` con pruebas unitarias.
4. [x] Crear migración Prisma `20261217000000_per_area_reservation_policies` (`reservation_policy`, `default_reservation_policy`, `demote_owner_with_long_term_tenant`, `mutually_exclusive_amenity_ids`, `capacity_override`, `change_count`, `PENDING_APPROVAL`, `RENTAL_FEE`, `CANCELLATION_FEE`, `tenant_holidays` con RLS).
5. [x] Conectar políticas en `catalog`, `tenants`, `billing`, `reservations` (`cancel` con cargo/condonación, `update` con modificación y recálculo, `approve`/`reject`, feriados, `policy-summary`) y WhatsApp (`propose_modification` con confirmación por botón).
6. [x] Actualizar Dashboard (`/dashboard/config` y `/dashboard/reservations`) y `packages/ui` (`PENDING_APPROVAL`).
7. [x] Actualizar `docs/business-rules.md`, correr pruebas/typecheck en todo el monorepo y hacer commit.


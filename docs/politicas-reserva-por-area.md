# Políticas de reserva por área común

- **Estado:** Propuesta para aprobación
- **Relacionado:** [`docs/pending-decisions.md`](pending-decisions.md) (P-14, P-17, P-21, P-23–P-29), [ADR-0008](adr/0008-confirmacion-con-cargo-de-limpieza.md), [ADR-0003](adr/0003-llm-interpreta-codigo-decide.md), [ADR-0009](adr/0009-repositorio-documental-y-onboarding-asistido.md), spec 006 (reservas), [`specs-input/006b-politicas-reserva.md`](../specs-input/006b-politicas-reserva.md)

## Objetivo

Que la administración configure, por cada área común, las reglas de uso, cancelación, modificación y cargos. Las mismas reglas deben aplicarse en el dashboard, en el bot de WhatsApp y en el addendum del Manual de Uso del edificio.

## Estado actual

| Tema | Hoy | Dónde |
| --- | --- | --- |
| Ventana de cancelación | Global por tenant (`minHoursBefore`, 24 h) | `tenant_settings.cancellation_policy` |
| Tope de usos por día | Por área (`frequency {period, max}`), ya validado | `amenities.frequency` |
| Duración máxima | Por área | `amenities.max_duration_minutes` |
| Duración mínima | No existe | — |
| Tope de horas por día | No existe | — |
| Cargo por cancelación tardía | No existe (solo limpieza no reembolsable, global) | — |
| Modificar fecha u horario | Existe `PATCH /reservations/:id`; confirmado que no aplica ventana de cancelación ni de modificación sobre la hora original ni tope de cambios | `reservations.service.ts` |
| Modificación desde WhatsApp | No existe | `ai/agents/reservas.md` |

## Reglas propuestas

Todas las reglas se configuran **por área**. Si un área no define una regla, hereda el valor por defecto del tenant.

### 1. Límites de uso (por unidad)

- `maxPerDay`: número de reservas por unidad y por día. Configurable (2, 3, 4…). Reutiliza `frequency`.
- `maxHoursPerDay`: horas totales por unidad y por día. Configurable.
- `minDurationMinutes`: duración mínima. Valor inicial para GYM: **30 min**.
- `maxDurationMinutes`: duración máxima. Valor inicial para GYM: **120 min** (2 h).

Los límites se cuentan por **unidad**, no por persona.

### 2. Cancelación

- `cancel.minHoursBefore`: anticipación mínima. Cancelar antes de este plazo es gratis.
- `cancel.fee`: cargo por cancelación tardía. Monto fijo en centavos, configurable **por área** (puede ser 0).
- Si la administración decide no cobrar, se marca `waived` en la cancelación. Requiere rol ADMIN o SUPERADMIN, motivo obligatorio y queda en auditoría.
- El cargo se anexa a los **pagos pendientes de la unidad** (cuenta por pagar), no se cobra en el momento.

### 3. Modificación

- `modify.minHoursBefore`: anticipación mínima sobre la **hora original** para poder modificar. Valor inicial propuesto: igual a `cancel.minHoursBefore` (por confirmar).
- `modify.maxChangesPerReservation`: número máximo de modificaciones por reserva. Valor inicial propuesto: 1 (por confirmar).
- La modificación **conserva la misma reserva** (mismo id, mismo pago y cargo de limpieza ya registrados).
- Al modificar se **recalcula** el monto completo de la reserva. La diferencia se anexa a los pagos pendientes de la unidad. Si la nueva reserva cuesta menos, la diferencia es un crédito a favor de la unidad (regla pendiente de confirmar).
- Al revalidar disponibilidad y reglas, la propia reserva se excluye del conteo de `maxPerDay` y de `maxHoursPerDay`.
- Si la modificación está fuera de la ventana de modificación, el usuario solo puede cancelar (sujeto a la ventana de cancelación y al cargo).

### 4. Reglas de precedencia

1. Límites de uso (`limits`) se validan antes de crear o modificar.
2. Ventana de modificación (`modify`) y de cancelación (`cancel`) se validan sobre la hora original.
3. Cargos (`cancel.fee`) se calculan al cancelar; se anexan a la cuenta de la unidad.

## Cambios técnicos previstos

1. **Esquema:** columna JSON `reservation_policy` en `amenities` (migración). Incluye `cancel`, `modify`, `limits`. `maxPerDay` se mapea a `frequency` para no duplicar.
2. **Resolver único:** una función en `packages/rules` que devuelve la política efectiva de un área (área + herencia del tenant). La usan el servicio, el bot, el dashboard y la generación del texto del manual.
3. **Servicio:** `cancel()` aplica `cancel.fee` y `waived`. `update()` aplica `modify.*` y recalcula monto; la diferencia se registra como cargo pendiente.
4. **Bot WhatsApp:** agregar flujo de modificación con la misma herramienta de propuesta y confirmación que cancelar (ADR-0003: el LLM no decide, la regla sí).
5. **Auditoría:** cada cancelación con cargo, cargo condonado y modificación queda en `audit_logs` con motivo.

## Manual de uso (addendum)

El addendum se genera a partir de la política configurada, no a mano. Así el texto del manual y el sistema no se desalinean. Cada área tendrá una tabla: duración mínima y máxima, usos por día, horas por día, ventana y cargo por cancelación, ventana y límite de modificación.

## Decisiones confirmadas por la administración

| Tema | Decisión |
| --- | --- |
| Cargo por cancelación | Monto variable por área, configurable. Aplica solo fuera de la ventana de cancelación. |
| Condonar cargo | Permitido. La administración decide caso por caso, con motivo y auditoría. |
| Modificación | Recalcula el monto; la diferencia se anexa a los pagos pendientes de la unidad. |
| Límite de uso | Por unidad. |
| Usos por día en GYM | Parametrizable (2, 3 o 4 según la administración). |
| Duración GYM | Mínimo 30 min, máximo 2 h, configurables. |

## Preguntas abiertas

Ver la lista actualizada en [`docs/pending-decisions.md`](pending-decisions.md). Las principales:

1. Modificación: ¿ventana igual a la de cancelación o distinta?
2. Modificación: ¿límite de 1 cambio por reserva?
3. Modificación que baja el precio: ¿crédito a favor de la unidad o no se devuelve?
4. Montos concretos de cargo por cancelación por área (la administración los define).
5. `maxHoursPerDay` por área: ¿qué valor inicial para cada una?

Los valores provisionales de cada punto están en [`docs/pending-decisions.md`](pending-decisions.md), filas P-23 a P-29.

## Siguiente paso (según AGENTS.md)

1. Brief redactado en [`specs-input/006b-politicas-reserva.md`](../specs-input/006b-politicas-reserva.md) (ampliado para soportar cualquier edificio tras `012-paridad-configuracion-onboarding.md` y alimentar `013-repositorio-documentos-onboarding-ia.md`).
2. `/speckit.specify` → `/speckit.clarify` → `/speckit.plan` → `/speckit.tasks` → `/speckit.analyze` → `/speckit.implement`.
3. Al aprobarse las reglas, actualizar `docs/business-rules.md` en el mismo pull request (constitución XI). Ese archivo aún no tiene reglas de cancelación.

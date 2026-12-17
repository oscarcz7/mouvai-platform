# Spec 006b · Políticas de reserva, tarifas, cancelación y modificación por área

- **Rama:** `feat/006b-politicas-reserva`
- **Fase:** 1b (Motor de reglas adaptable multi-edificio)
- **Estado:** Aprobada para implementación
- **Origen:** [`specs-input/006b-politicas-reserva.md`](../../specs-input/006b-politicas-reserva.md) y [`docs/politicas-reserva-por-area.md`](../../docs/politicas-reserva-por-area.md)

## Objetivo

Desacoplar el motor de reservas del molde del Edificio NOAH mediante una política estructurada por área común (`reservationPolicy`, con herencia desde el edificio) resuelta por una única función pura en `packages/rules`, cubriendo tiempos/turnos/buffer, límites de uso/horas/pools, tarifas flexibles/aprobación manual, cancelación tardía con condonación auditada, modificación controlada (en dashboard y WhatsApp) y generación automática del addendum del manual.

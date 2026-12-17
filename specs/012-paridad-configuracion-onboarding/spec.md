# Spec 012 · Paridad multi-edificio, editabilidad completa y onboarding sin CLI

- **Rama:** `feat/012-paridad-configuracion-onboarding`
- **Fase:** 1b (Paridad multi-tenant y onboarding)
- **Estado:** Aprobada para implementación
- **Origen:** [`specs-input/012-paridad-configuracion-onboarding.md`](../../specs-input/012-paridad-configuracion-onboarding.md)

## Objetivo

Garantizar que cualquier edificio nuevo pueda darse de alta, configurarse y operarse completamente desde el dashboard sin SQL ni CLI, conectando los parámetros existentes hoy ignorados por el motor (`frequencyWeekStart`, `cleaningFeeHandling`, `ParkingConfig.rounding`, `Unit.suspendedUntil`), corrigiendo bugs de paridad en WhatsApp y Edge Gateway (`timezone`, duraciones, combos, ocupaciones con `validTo`, RLS, caché) y eliminando textos/valores quemados del Edificio NOAH.

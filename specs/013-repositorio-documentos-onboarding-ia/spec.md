# Spec 013 · Repositorio documental por edificio y onboarding asistido por IA

- **Rama:** `feat/013-repositorio-documentos-onboarding-ia`
- **Fase:** 3b (Repositorio documental y onboarding IA)
- **Estado:** Aprobada para implementación
- **Origen:** [`specs-input/013-repositorio-documentos-onboarding-ia.md`](../../specs-input/013-repositorio-documentos-onboarding-ia.md) y [`docs/adr/0009-repositorio-documental-y-onboarding-asistido.md`](../../docs/adr/0009-repositorio-documental-y-onboarding-asistido.md)

## Objetivo

Permitir que cada edificio cuente con su propio repositorio de documentos (manuales, reglamentos, tarifarios, circulares en PDF/DOCX/MD/TXT) indexado automáticamente para el bot de WhatsApp, y ofrecer un asistente de onboarding asistido por IA que extraiga desde esos documentos un borrador estructurado y editable de toda la configuración del edificio (`TenantSettings`, `UnitType`, `Amenity` + `reservationPolicy`, `CleaningCombo`, `ParkingConfig`) junto con los vacíos detectados, sin violar el ADR-0003.

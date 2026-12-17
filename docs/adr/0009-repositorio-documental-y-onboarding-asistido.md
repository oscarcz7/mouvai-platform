# ADR-0009: Repositorio documental por edificio y onboarding asistido por IA

- Estado: Propuesta
- Fecha: 2026-12-16

## Contexto
Al incorporar nuevos edificios a la plataforma, cada condominio trae su propio manual de áreas comunales, reglamento interno, tarifario, horarios, reglas de uso y catastro de unidades y residentes. Configurar cada edificio a mano mediante JSON/CLI o adaptar código por condominio no escala y viola el principio II de la constitución (*Configuración, no código*).

Al mismo tiempo, permitir que el LLM decida reservas, tarifas, multas o accesos QR leyendo PDFs directamente en tiempo de ejecución introduce alucinaciones, riesgo de *prompt injection* y falta de trazabilidad, lo que viola los principios III, IV y VII y el [ADR-0003](0003-llm-interpreta-codigo-decide.md).

## Decisión
Adoptar un modelo híbrido de **repositorio documental + configuración estructurada asistida por IA**, 100 % multi-tenant con RLS y operable desde el dashboard:

1. **Repositorio documental por edificio (conocimiento / RAG):**
   - Cada edificio dispone de un repositorio de archivos propios (manuales, reglamentos, tarifarios, circulares en PDF, DOCX, Markdown o texto plano).
   - Al subir, reemplazar o eliminar un documento desde el dashboard, el backend almacena el archivo original por tenant (con URL firmada de corta duración según principio VIII) y reindexa automáticamente su contenido en `tenant_manual_chunks` para consultas del bot (`search_manual`).
   - El bot responde dudas normativas e informativas directamente desde el repositorio del edificio sin cambios de código.

2. **Extracción asistida por IA hacia borrador editable (reglas operativas):**
   - Opcionalmente, a partir de uno o varios documentos del repositorio, un servicio de extracción IA propone un **borrador estructurado** de la configuración del edificio (`TenantSettings`, `UnitType`, `Amenity` con `reservationPolicy`, `AmenityAccessRule`, `CleaningCombo`, `ParkingConfig`) junto con una lista explícita de vacíos no especificados en el texto.
   - La IA nunca escribe reglas directamente en producción: el `SUPERADMIN` o `ADMIN` revisa, edita y aprueba el borrador en una pantalla visual antes de aplicarlo de forma transaccional y auditada.
   - Una vez aprobado, toda reserva, cobro, cancelación, modificación y emisión de QR se ejecuta de forma determinística en `packages/rules` y en los servicios del backend.

3. **Carga masiva de catastro desde el dashboard:**
   - Unidades, tipologías, personas y ocupaciones se cargan desde archivos CSV/Excel mediante el flujo existente de vista previa y confirmación (`POST /cadastre/import/preview` y `confirm`).

4. **Paridad y frescura entre canales:**
   - Todo cambio en configuración del edificio o su repositorio documental invalida la caché de contexto conversacional (`ConversationContextService.invalidate`) y se refleja de inmediato en dashboard, WhatsApp y Edge Gateway.

## Consecuencias
- Dar de alta un edificio nuevo pasa de requerir scripts CLI/SQL a un flujo guiado en minutos desde el dashboard.
- Se mantiene intacto el [ADR-0003](0003-llm-interpreta-codigo-decide.md): la IA interpreta documentos y redacta respuestas, mientras el código valida y ejecuta de forma determinística y auditable.
- Para que la extracción cubra edificios con formas distintas de operar, requiere primero:
  1. Cerrar las brechas de paridad y editabilidad multi-edificio (`specs-input/012-paridad-configuracion-onboarding.md`).
  2. Ampliar el motor con políticas parametrizables por área (`specs-input/006b-politicas-reserva.md`).
  3. Implementar el repositorio documental y el asistente de onboarding IA (`specs-input/013-repositorio-documentos-onboarding-ia.md`).

## Alternativas descartadas
- **Bot 100 % basado en PDFs sin motor determinístico:** inviable para reservas exclusivas, cobros en centavos, control de aforo, multas y apertura física de lectores Hikvision.
- **Onboarding únicamente mediante edición manual de JSON y scripts CLI:** propenso a errores y dependiente del equipo técnico para cada nuevo cliente.

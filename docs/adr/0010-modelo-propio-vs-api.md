# ADR-0010: Modelo propio (autoalojado) vs API de Anthropic para el asistente

- Estado: Aceptada (revisión obligatoria al cruzar los umbrales)
- Fecha: 2026-12-27

## Contexto
El asistente de WhatsApp usa la API de Anthropic (`WA_AGENT_MODEL`, por defecto Haiku 4.5; `WA_EXTRACT_MODEL`, por defecto Sonnet 4.5, para comprobantes/PDFs/onboarding). Conviene decidir con datos cuándo tendría sentido un modelo propio o abierto autoalojado. La decisión debe respetar el [ADR-0003](0003-llm-interpreta-codigo-decide.md): el modelo interpreta, el código decide, así que cambiar de proveedor no cambia las reglas de negocio.

## Opciones
| Opción | Costo | Calidad en español/tool use | Operación | Privacidad |
|---|---|---|---|---|
| A. API Anthropic (actual) | Variable por token | Alta, estable | Ninguna | Datos salen a un tercero (sin PII innecesaria: ver WS5) |
| B. Modelo abierto autoalojado (p. ej. 8-70B en GPU alquilada) | Fijo mensual + personas | Media; exige evals propios y ajuste fino | Alta: GPU, parches, escalado, monitoreo | Los datos no salen |
| C. Híbrido: API para razonamiento, modelo pequeño propio para clasificación/intención | Mixto | Alta donde importa | Media | Parcial |

## Costos de referencia (estimaciones; validar con las métricas de WS6/A4)
- Un turno típico: ~4 000 tokens de entrada (prompt + herramientas + historial) y ~300 de salida. Con Haiku 4.5 (USD 1 / 5 por millón de tokens) cuesta ~USD 0,0055 sin caché y ~USD 0,002 a 0,003 con caché de prompt. Una conversación de 3 turnos: ~USD 0,01 a 0,02.
- 1 000 conversaciones al mes: ~USD 10 a 20. 30 000 al mes: ~USD 300 a 600.
- Autoalojado: una GPU de 24 GB 24x7 ronda USD 500 a 900 al mes, más 0,25 a 0,5 FTE de operación. El punto de equilibrio solo en cómputo está sobre 40 000 a 80 000 conversaciones mensuales, y con la operación humana más arriba aún.
- Los precios están codificados en `apps/api/src/modules/messaging/ai-usage.ts`; la tabla `wa_ai_metrics_daily` guarda el costo estimado real por edificio, día y modelo.

## Decisión
Mantener la **opción A (API)**. Reevaluar (opciones B o C) solo si se cumple alguno de estos umbrales de forma sostenida durante 2 meses:
1. **Costo:** gasto mensual en IA de todos los edificios > USD 1 500, o > USD 0,05 por conversación promedio.
2. **Volumen:** > 40 000 conversaciones al mes.
3. **Privacidad o contrato:** un edificio exige por contrato que los mensajes no salgan de su infraestructura.
4. **Disponibilidad:** la API falla más de 0,5 % de los turnos al mes (se mide con `toolErrors`/errores de modelo y los logs `wa.turn_metrics`).

Para considerar un modelo propio debe además igualar al actual en `pnpm ai:eval --real` (>= 90 %, sin fallas en los casos de emergencia, prompt injection y aprobación de pagos).

## Consecuencias
- Se invierte en observabilidad (WS6/A4) y en evals (WS6/A1) antes que en infraestructura de modelos.
- La interfaz `ConversationAgent` y la separación `WA_AGENT_MODEL`/`WA_EXTRACT_MODEL` mantienen abierta la puerta al enrutamiento híbrido sin tocar reglas de negocio.
- Revisar esta ADR cada trimestre con los datos de `wa_ai_metrics_daily`.

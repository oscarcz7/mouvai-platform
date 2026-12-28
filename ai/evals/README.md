# Evals de los agentes

Cada línea de `casos.jsonl` es un caso: agente, contexto inyectado, mensaje del usuario y expectativas.

Campos de `expect`:
- `tool` / `tool_any`: herramienta que debe llamarse (null = ninguna).
- `tool_not`: herramienta que no debe llamarse.
- `args`: argumentos que deben coincidir (subconjunto).
- `tool_result_code`: código que devuelve la herramienta simulada en ese caso.
- `response_includes` / `response_includes_any` / `response_must_not`: aserciones sobre el texto.
- `asks_for`: datos que el agente debe pedir.
- `buttons`: botones esperados.

Ejecución:
- `pnpm ai:eval` (modo **simulado**, determinista, sin `ANTHROPIC_API_KEY`, sin costo): un agente de referencia aplica la política de `ai/agents/*.md` y reutiliza código real (filtrado de herramientas por rol, saneamiento de evidencia del manual contra prompt injection, citas). Debe pasar el 100 %; corre en CI.
- `pnpm ai:eval --real` (o `AI_EVAL_MODE=real`): evalúa el modelo real (`WA_AGENT_MODEL`) con las herramientas de `ai/tools/tools.json` y resultados simulados. **Gasta tokens.** Falla si el acierto es menor a 85 % (cambia con `--min 0.9`). Requiere `ANTHROPIC_API_KEY`.
- `--filter <id|agente>` limita la corrida (p. ej. `--filter incidencias`).
- `manual-fixture.json` es el reglamento de prueba para `search_manual` (incluye un fragmento envenenado a propósito para el caso de prompt injection).
- El cargador valida `casos.jsonl`: JSON válido, ids únicos, agente conocido y herramientas que existan en `tools.json`.

Cada caso se corre con herramientas simuladas y se reportan aciertos por agente. Agrega un caso por cada error real detectado; no borres casos que alguna vez fallaron.

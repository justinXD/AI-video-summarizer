# Evaluación de modelos (T-EVAL)

Compara Claude Haiku 4.5 y Sonnet 4.6 sobre la misma transcripción, a ciegas. El diseño completo está en la especificación `video-seminar-summarizer`.

## Requisitos

- Node.js 20+ y las dependencias `tsx`, `typescript`, `@types/node` y `@aws-sdk/client-bedrock-runtime`.
- Perfil local de AWS (`AWS_PROFILE`) con `bedrock:InvokeModel` sobre los perfiles `us.` de ambos modelos y acceso a los modelos habilitado en `us-east-1`.
- Variables opcionales `HAIKU_MODEL_ID` y `SONNET_MODEL_ID` si los IDs por defecto del script no coinciden con `aws bedrock list-inference-profiles --region us-east-1`.

## Procedimiento

1. Transcribe 1 o 2 seminarios una sola vez (`es-US`, sin diarización) y guarda el JSON en `evaluation/transcripts/`.
2. Antes de leer los resúmenes, escribe 15 a 20 hechos verificables en `evaluation/facts-<video>.yaml`:

   ```yaml
   - id: F01
     tipo: cifra # cifra | nombre | fecha | definicion | conclusion | accion
     hecho: "<hecho breve y verificable>"
     marca: "mm:ss"
   ```

3. Ejecuta:

   ```bash
   AWS_PROFILE=<PERFIL_LOCAL> npx tsx scripts/evaluate-models.ts \
     --transcript evaluation/transcripts/<video>.json \
     --config haiku-both,sonnet-both,haiku-map+sonnet-reduce \
     --runs 1 --out evaluation/out
   ```

   Opciones: `--max-chunk-chars` (por defecto 12000) y `--overlap` (segmentos repetidos entre fragmentos, por defecto 2).

4. Puntúa `A.md`, `B.md`, ... contra la lista de hechos: cubierto, parcial o ausente, y datos inventados. `cobertura = (cubiertos + 0.5 × parciales) / total`.
5. Abre `key.json` (modelo por etiqueta) y `usage.json` (tokens, duración y costo) solo al terminar de puntuar.
6. Regla: mantener Haiku si la cobertura es de al menos ~90 % y no hay datos falsos. Si no, probar Sonnet solo en la consolidación (`reduceModelId`) y luego en ambas fases.
7. Registra el resultado en este archivo sin contenido de los seminarios y borra `evaluation/`.

## Notas

- El script se ejecuta solo en local y no se empaqueta en las Lambdas. `evaluation/` está en `.gitignore`.
- No imprime contenido de transcripciones ni resúmenes; solo conteos, etiquetas y costo.
- Los precios por millón de tokens están como constantes en el script (Haiku $1 / $5, Sonnet $3 / $15, entrada / salida); verifícalos contra la tarifa vigente.
- El script reutiliza el código de producción de `src/lambdas/summarize-transcript/` (`parseTranscript`, `chunkSegments`, `summarizeSegments` con sus prompts y `AnthropicMessagesClient`, el adaptador de la Messages API (InvokeModel en bedrock-runtime)), por lo que evalúa exactamente lo que se despliega. La lógica propia está en `scripts/lib/` (adaptador `evaluation-adapter.ts`, costo en `cost.ts` y `cost-tracking-llm-client.ts`) y tiene pruebas unitarias.
- Los topes de salida de producción (`mapMaxOutputTokens` 4 000, `reduceMaxOutputTokens` 16 000) vienen de `SUMMARIZER_DEFAULTS`; un `max_tokens` en cualquier fase aborta la evaluación de ese video con `ModelResponseError`.
- Opciones de fragmentación (por defecto, las de producción): `--single-pass-tokens 6000`, `--chunk-tokens 5000`, `--overlap-tokens 400`.

## Resultado

_Pendiente de ejecutar._

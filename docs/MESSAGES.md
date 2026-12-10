# Contratos de mensajes

Describe los mensajes que intercambian los componentes del flujo. Todos los valores de los ejemplos son ficticios.

## Contenido
1. [Flujo de mensajes](#flujo-de-mensajes)
2. [Mensaje de la cola de trabajo (`VideoWorkMessage`)](#mensaje-de-la-cola-de-trabajo-videoworkmessage)
3. [Entrada de la state machine](#entrada-de-la-state-machine)
4. [Payloads de `CheckQueueDrained`](#payloads-de-checkqueuedrained)
5. [Mensaje de la DLQ de trabajo](#mensaje-de-la-dlq-de-trabajo)
6. [Resumen Markdown](#resumen-markdown)

## Flujo de mensajes

```mermaid
sequenceDiagram
    participant V as ValidateAndEnqueue
    participant Q as workQueue (SQS)
    participant P as EventBridge Pipe
    participant S as State machine
    participant C as CheckQueueDrained
    participant D as workDlq (SQS)
    participant E as EventBridge Scheduler
    V->>Q: VideoWorkMessage (JSON)
    Q->>P: mensaje (batchSize 1)
    P->>S: {messageId, video}
    S->>C: VIDEO_RESULT
    S-->>D: cuerpo original + atributos de error (si falla)
    E->>C: BATCH_CHECK (cierre de lote)
```

## Mensaje de la cola de trabajo (`VideoWorkMessage`)

Definido en `src/shared/video-work-message.ts`. Lo produce `ValidateAndEnqueue` (una unidad por video) y el cuerpo del mensaje SQS es este JSON. `validateVideoWorkMessage` devuelve la lista de problemas (vacía si es válido).

| Campo | Tipo | Regla |
|---|---|---|
| `schemaVersion` | número | Debe ser `1` (`VIDEO_WORK_MESSAGE_SCHEMA_VERSION`). |
| `batchId` | string | `^b-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$`. Lote abierto al que pertenece el video. |
| `bucket` | string | No vacío. Bucket de origen. |
| `key` | string | `^[A-Za-z0-9._\-/ ()]{1,900}\.mp4$` (sin distinguir mayúsculas) y sin `..`. |
| `etag` | string | No vacío. |
| `sizeBytes` | entero | Entre 1 y 2 147 483 648 (2 GiB, límite de Transcribe; `MAX_VIDEO_SIZE_BYTES`). |
| `jobName` | string | `^sum-[0-9a-f]{32}$`. Son los primeros 32 hex de `sha256("bucket/key/etag")` (`buildJobName`, `src/shared/naming.ts`). Es determinista: el mismo objeto y versión producen el mismo trabajo de Transcribe. |
| `summaryKey` | string | Exactamente `summaries/<key sin .mp4>.md` (`buildSummaryKey`). |
| `submittedAt` | string | Fecha ISO-8601 interpretable por `Date.parse`. |

Notas:
- `ValidateAndEnqueue` primero arma un `PendingVideoWorkMessage` (sin `batchId`) y agrega el lote al conocer el lote abierto.
- Cola: visibility timeout de 120 s, retención de 4 días. Los mensajes que SQS no logra entregar terminan en `workDlq` por la política de redrive de SQS.

Ejemplo:

```json
{
  "schemaVersion": 1,
  "batchId": "b-20250115T143000Z-3fa9",
  "bucket": "video-summarizer-source-example",
  "key": "seminarios/2025/introduccion-a-ia.mp4",
  "etag": "9b2cf535f27731c974343645a3985328",
  "sizeBytes": 734003200,
  "jobName": "sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4",
  "summaryKey": "summaries/seminarios/2025/introduccion-a-ia.md",
  "submittedAt": "2025-01-15T14:30:12.481Z"
}
```

## Entrada de la state machine

El Pipe (`lib/constructs/queue-pipe.ts`) transforma el mensaje SQS con `PIPE_INPUT_TEMPLATE` y arranca una ejecución por mensaje (`FIRE_AND_FORGET`):

```
{"messageId": "<$.messageId>", "video": <$.body>}
```

| Campo | Descripción |
|---|---|
| `messageId` | Identificador del mensaje SQS. |
| `video` | El `VideoWorkMessage` completo, como objeto JSON (no como string). |

Como el Pipe borra el mensaje de la cola al iniciar la ejecución, el primer estado (`MarkPending`) usa `video.batchId` y `video.jobName` de esta entrada para devolver el video a `PENDING` en `batch-state` y renovar la actividad del lote (ver `docs/ARCHITECTURE.md`, sección 4). El contrato del mensaje no cambia.

```json
{
  "messageId": "6f1c2a4e-8d3b-4a57-9c0e-1b2d3e4f5a6b",
  "video": {
    "schemaVersion": 1,
    "batchId": "b-20250115T143000Z-3fa9",
    "bucket": "video-summarizer-source-example",
    "key": "seminarios/2025/introduccion-a-ia.mp4",
    "etag": "9b2cf535f27731c974343645a3985328",
    "sizeBytes": 734003200,
    "jobName": "sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4",
    "summaryKey": "summaries/seminarios/2025/introduccion-a-ia.md",
    "submittedAt": "2025-01-15T14:30:12.481Z"
  }
}
```

Supuesto pendiente de verificar en la prueba de integración (tarea 14.2): el Pipe entrega un `body` JSON válido como objeto. Si llegara como string, la ejecución fallaría en `$states.input.video.jobName`.

Entrada que la state machine pasa a `SummarizeTranscript`: `{ "video": <VideoWorkMessage>, "transcriptKey": "transcripts/<jobName>.json" }`.

## Payloads de `CheckQueueDrained`

Contrato en `src/lambdas/check-queue-drained/check-input.ts`. `parseCheckInput` valida el evento; ante un valor inválido lanza `InvalidCheckInputError` (no reintentable) y su mensaje no reproduce el valor recibido.

### `VIDEO_RESULT` (desde la state machine)

| Campo | Tipo | Regla |
|---|---|---|
| `mode` | string | `"VIDEO_RESULT"`. |
| `batchId` | string | `^[A-Za-z0-9_.-]{1,40}$`. |
| `jobName` | string | `^sum-[0-9a-f]{32}$`. |
| `outcome` | string | `"SUCCEEDED"` o `"FAILED"`. |
| `errorName` | string | Opcional; solo con `FAILED`. `^[A-Za-z][A-Za-z0-9_.:-]{0,99}$`. Solo el nombre, nunca el detalle. Si no cumple el patrón, la state machine envía `UnknownError`. |
| `queueUrl` | string | URL `https` de la cola de trabajo, hasta 2048 caracteres. |
| `recheckCount` | entero | Entre 0 y `maxRechecks` (por defecto 6). |

Efecto sobre el estado del video: `PENDING` pasa a `SUCCEEDED` o `FAILED`; un `SUCCEEDED` posterior a un `FAILED` (reintento desde la DLQ) lo cambia a `SUCCEEDED` y elimina `errorName`. `SUCCEEDED` es terminal y un `FAILED` repetido no cambia nada. En un lote `CLOSED` solo se actualiza el video (sin correo adicional). `errorName` solo se persiste con `FAILED`.


Éxito:

```json
{
  "mode": "VIDEO_RESULT",
  "batchId": "b-20250115T143000Z-3fa9",
  "jobName": "sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4",
  "queueUrl": "https://sqs.us-east-1.amazonaws.com/111122223333/video-summarizer-work",
  "recheckCount": 0,
  "outcome": "SUCCEEDED"
}
```

Fallo (agrega `errorName`):

```json
{
  "mode": "VIDEO_RESULT",
  "batchId": "b-20250115T143000Z-3fa9",
  "jobName": "sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4",
  "queueUrl": "https://sqs.us-east-1.amazonaws.com/111122223333/video-summarizer-work",
  "recheckCount": 0,
  "outcome": "FAILED",
  "errorName": "TranscriptionFailed"
}
```

### `BATCH_CHECK` (desde EventBridge Scheduler)

Lo programa `src/shared/batch-close-scheduler.ts` como schedule de una sola vez (se borra al completarse). Los campos de `mode`, `batchId` y `queueUrl` siguen las mismas reglas.

| Campo | Tipo | Regla |
|---|---|---|
| `mode` | string | `"BATCH_CHECK"`. |
| `batchId` | string | Igual que arriba. |
| `checkCount` | entero | Entre 0 y `maxRechecks`; limita las reprogramaciones. |
| `queueUrl` | string | Igual que arriba. |

```json
{
  "mode": "BATCH_CHECK",
  "batchId": "b-20250115T143000Z-3fa9",
  "checkCount": 1,
  "queueUrl": "https://sqs.us-east-1.amazonaws.com/111122223333/video-summarizer-work"
}
```

### Salida (`CheckOutput`)

| Campo | Tipo | Descripción |
|---|---|---|
| `isBatchComplete` | booleano | No quedan pendientes y el lote está en reposo. |
| `notificationSent` | booleano | `true` solo en la ejecución que cerró el lote. |
| `recheckAfterSeconds` | número | 0 = no reintentar (solo en `VIDEO_RESULT`). La state machine espera ese tiempo si `recheckCount < maxRechecks`. |
| `pending` | objeto | `PendingWork` (ver `service.ts`). |

## Mensaje de la DLQ de trabajo

Cuando un video falla (`TranscriptionFailed`, `TranscriptionTimeout` o un error de una tarea), el estado `RecordFailure` envía a `workDlq`:

- **Cuerpo**: el `VideoWorkMessage` original serializado (`$string($video)`), de modo que un redrive lo reenvíe tal cual a la cola de trabajo. Como llega por `sqs:SendMessage` y no por la redrive policy, el movimiento requiere `--destination-arn <workQueue-arn>` (sin él falla con `CouldNotDetermineMessageSource`; ver `docs/OPERATIONS.md`, sección 6.1).
- **Atributos de mensaje** (todos `String`):

| Atributo | Valor |
|---|---|
| `ErrorName` | Nombre del error. `UnknownError` si está vacío. |
| `ErrorCause` | Causa, truncada a 1000 caracteres (`ERROR_CAUSE_MAX_LENGTH`). `No cause reported` si está vacía. |
| `ExecutionId` | ARN de la ejecución (`$states.context.Execution.Id`). |

La DLQ retiene los mensajes 14 días. Los mensajes que SQS mueve a la DLQ por redrive (el Pipe no pudo entregarlos) no llevan estos atributos.

Ejemplo (cuerpo y atributos):

```json
{
  "MessageBody": "{\"schemaVersion\":1,\"batchId\":\"b-20250115T143000Z-3fa9\",\"bucket\":\"video-summarizer-source-example\",\"key\":\"seminarios/2025/introduccion-a-ia.mp4\",\"etag\":\"9b2cf535f27731c974343645a3985328\",\"sizeBytes\":734003200,\"jobName\":\"sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4\",\"summaryKey\":\"summaries/seminarios/2025/introduccion-a-ia.md\",\"submittedAt\":\"2025-01-15T14:30:12.481Z\"}",
  "MessageAttributes": {
    "ErrorName": { "DataType": "String", "StringValue": "TranscriptionTimeout" },
    "ErrorCause": {
      "DataType": "String",
      "StringValue": "Transcription still running after 90 polling attempts"
    },
    "ExecutionId": {
      "DataType": "String",
      "StringValue": "arn:aws:states:us-east-1:111122223333:execution:VideoStateMachine:6f1c2a4e-8d3b-4a57-9c0e-1b2d3e4f5a6b"
    }
  }
}
```

Al terminar, la ejecución termina en `Failed` con `Error = errorName` y `Cause` (truncada a 1000 caracteres).

## Resumen Markdown

Se escribe en `summaryKey` del bucket de destino con `Content-Type: text/markdown; charset=utf-8`. El documento lo compone `formatSummaryDocument` (`summary-formatter.ts`): front matter, una línea en blanco y el Markdown generado por `summarizer.ts`; termina con un único salto de línea.

### Front matter

Los valores son cadenas YAML entre comillas dobles (se serializan con `JSON.stringify`, así un valor no puede inyectar claves nuevas). No incluye bucket, ETag, ARN, cuenta ni rutas internas.

| Clave | Contenido |
|---|---|
| `source` | Clave del video de origen. |
| `jobName` | `sum-<32 hex>`. |
| `batchId` | Identificador del lote. |
| `generatedAt` | Fecha ISO-8601 de generación. |
| `language` | Siempre `"es"`. |

### Cuerpo

El Markdown debe empezar con un encabezado de nivel 1 (`# `); si no, `formatSummaryDocument` lanza `RangeError` y el resumidor lanza `ModelResponseError` cuando la respuesta no tiene ese encabezado o fue truncada por el límite de tokens. Secciones, en español:

1. `# <Título del seminario>`
2. `## Resumen ejecutivo`
3. `## Temas tratados`, con subsecciones `### <Tema> (mm:ss–mm:ss)`
4. `## Datos, cifras y definiciones clave`
5. `## Decisiones, conclusiones y recomendaciones`
6. `## Preguntas y respuestas`
7. `## Puntos pendientes o acciones`

Ejemplo:

```markdown
---
source: "seminarios/2025/introduccion-a-ia.mp4"
jobName: "sum-4c1f0a9e7b2d5a63c8e1f07d92ab35e4"
batchId: "b-20250115T143000Z-3fa9"
generatedAt: "2025-01-15T14:52:40.120Z"
language: "es"
---

# Introducción a la inteligencia artificial

## Resumen ejecutivo
El seminario presenta los conceptos básicos del aprendizaje automático y sus usos en la empresa.

## Temas tratados
### Qué es el aprendizaje automático (00:45–12:10)
- Se define como modelos que aprenden patrones a partir de datos.

### Casos de uso (12:10–31:00)
- Clasificación de documentos y asistentes de atención al cliente.

## Datos, cifras y definiciones clave
- Modelo: función ajustada con datos de entrenamiento.

## Decisiones, conclusiones y recomendaciones
- Comenzar con un piloto acotado y medir resultados.

## Preguntas y respuestas
- **P:** ¿Se necesitan muchos datos? **R:** Depende de la tarea; se recomienda empezar con pocos.

## Puntos pendientes o acciones
- Definir el caso de uso del piloto.
```

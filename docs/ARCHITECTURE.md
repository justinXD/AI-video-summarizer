# Arquitectura: Video Seminar Summarizer

Flujo serverless en AWS que convierte videos MP4 de seminarios (40 a ~70 min) en resúmenes Markdown en español. Este documento describe lo que implementan `lib/` y `src/`. El diseño completo está en `.kiro/specs/video-seminar-summarizer/design.md`.

Documentos relacionados:

- [OPERATIONS.md](./OPERATIONS.md): despliegue, operación, reproceso de fallas y alarmas.
- [MESSAGES.md](./MESSAGES.md): contratos de mensajes, eventos y correos.
- [COSTS.md](./COSTS.md): estimación y control de costos.
- [MODEL-EVALUATION.md](./MODEL-EVALUATION.md): validación de calidad del modelo.
- [LAMBDAS-CONSTRUCT.md](./LAMBDAS-CONSTRUCT.md): detalle del construct `Lambdas`.

## Tabla de contenidos

1. [Resumen](#1-resumen)
2. [Componentes](#2-componentes)
3. [Flujo de datos](#3-flujo-de-datos)
4. [Máquina de estados](#4-máquina-de-estados)
5. [Cierre de lote y notificaciones](#5-cierre-de-lote-y-notificaciones)
6. [Modelo de datos](#6-modelo-de-datos)
7. [Decisiones de diseño](#7-decisiones-de-diseño)
8. [Seguridad](#8-seguridad)
9. [Estructura del repositorio](#9-estructura-del-repositorio)
10. [Limitaciones conocidas](#10-limitaciones-conocidas)

## 1. Resumen

- Un solo entorno y un solo stack (`VideoSummarizerStack`) en `us-east-1`, sin stages.
- Estilo: serverless orientado a eventos con orquestación explícita (Step Functions). Dentro de cada Lambda hay capas: `handler` (composición y E/S), `service` (decisiones) y adaptadores de AWS detrás de puertos (interfaces) inyectados, de modo que la lógica se prueba sin AWS.
- Tecnologías: AWS CDK (TypeScript), Lambdas `nodejs24.x` (arm64, TypeScript sin transpilar, ejecutado con el type stripping nativo de Node 24), S3, SQS, EventBridge Pipes, Step Functions Standard, Transcribe, Bedrock (Messages API de Anthropic vía InvokeModel en bedrock-runtime), DynamoDB, SNS, EventBridge Scheduler, KMS, CloudWatch.
- Invocación del modelo: `AnthropicMessagesClient` (`src/lambdas/summarize-transcript/anthropic-messages-client.ts`) usa la Messages API de Anthropic con `InvokeModel` (sin streaming) en el endpoint `bedrock-runtime` y `anthropic_version: "bedrock-2023-05-31"`. Se eligió `bedrock-runtime` frente a `bedrock-mantle` porque mantiene IAM/SigV4 y la acción `bedrock:InvokeModel` (política mínima de `lib/bedrock-policy.ts` sin cambios), no requiere API keys ni secretos, y conserva el perfil de inferencia `us.` (bedrock-mantle usa IDs sin prefijo de región y la acción `bedrock-mantle:CreateInference`).
- Un lote es el conjunto de videos subidos sin pausa mayor al período de reposo (600 s por defecto). Cada lote produce a lo sumo un correo de finalización.

## 2. Componentes

```mermaid
graph TD
    U[Usuario] -->|sube videos .mp4| SRC[(S3 source)]
    SRC -->|ObjectCreated| VAL[Lambda ValidateAndEnqueue]
    VAL -->|HeadObject| DST[(S3 summaries)]
    VAL -->|PENDING, SKIPPED, REJECTED| DDB[(DynamoDB batch-state)]
    VAL -->|SendMessage por video| Q[[SQS workQueue]]
    VAL -->|CreateSchedule si nada se encoló| SCH[EventBridge Scheduler<br/>grupo video-summarizer-batch-close]
    VAL -.->|fallos async| VDLQ[[SQS validatorDlq]]
    SCH -->|Invoke BATCH_CHECK| CHK
    SCH -.->|entrega fallida| VDLQ
    Q -->|maxReceiveCount 3| WDLQ[[SQS workDlq]]
    Q --> PIPE[EventBridge Pipe<br/>batchSize 1, FIRE_AND_FORGET]
    PIPE -->|StartExecution| SFN{{Step Functions Standard}}
    SFN -->|StartTranscriptionJob, GetTranscriptionJob| TR[Amazon Transcribe]
    SRC -->|lee mp4| TR
    TR -->|escribe JSON| TRB[(S3 transcripts<br/>expira a 30 días)]
    SFN --> SUM[Lambda SummarizeTranscript]
    SUM -->|lee| TRB
    SUM -->|Messages API: InvokeModel| BR[Amazon Bedrock<br/>perfil us.]
    SUM -->|PutObject If-None-Match| DST
    SFN --> CHK[Lambda CheckQueueDrained]
    CHK -->|registra, lee, cierra| DDB
    CHK -->|GetQueueAttributes| Q
    CHK -.->|reprograma BATCH_CHECK| SCH
    CHK -->|Publish: lote completo| SNS[SNS notifications]
    SFN -.->|RecordFailure: SendMessage| WDLQ
    WDLQ --> ALM[CloudWatch Alarms]
    VDLQ --> ALM
    CHK -.->|métrica BatchCheckExhausted| ALM
    ALM --> SNS
    SNS -->|correo suscrito| USR[Destinatario]
    KMS[KMS CMK única] -.cifra.-> SRC
    KMS -.-> DST
    KMS -.-> TRB
    KMS -.-> Q
    KMS -.-> DDB
    KMS -.-> SNS
```

### Responsabilidades

| Componente | Código | Responsabilidad |
|---|---|---|
| Buckets | `lib/constructs/storage-buckets.ts` | `source` (videos, RETAIN), `summaries` (resúmenes, RETAIN, versionado), `transcripts` (intermedio, expira a 30 días, DESTROY). Todos con SSE-KMS, `enforceSSL` y bloqueo de acceso público. |
| `ValidateAndEnqueue` | `src/lambdas/validate-and-enqueue/` | Valida clave, extensión, tamaño y firma `ftyp`; omite videos con resumen existente; registra el video en el lote y encola. Programa el cierre diferido si ningún registro se encoló. |
| Cola y DLQs | `lib/constructs/work-queues.ts` | `workQueue` (visibilidad 120 s, retención 4 días, redrive a `workDlq` tras 3 recepciones), `workDlq` y `validatorDlq` (retención 14 días). |
| Pipe | `lib/constructs/queue-pipe.ts` | Conecta SQS con Step Functions sin código. Plantilla: `{"messageId": "<$.messageId>", "video": <$.body>}`. |
| State machine | `lib/constructs/state-machine.ts` | Orquesta transcripción, resumen, registro de fallas y verificación del lote. Lenguaje JSONata. Detalle en la sección 4. |
| `SummarizeTranscript` | `src/lambdas/summarize-transcript/` | Parsea la transcripción, la fragmenta, resume con Bedrock (una pasada o map-reduce) y escribe el `.md` sin sobrescribir. |
| `CheckQueueDrained` | `src/lambdas/check-queue-drained/` | Registra el resultado del video, decide si el lote terminó y, solo si gana el cierre, publica el correo. Modos `VIDEO_RESULT` y `BATCH_CHECK`. |
| Estado de lote | `lib/constructs/batch-state-table.ts`, `src/shared/batch-state-repository.ts` | Tabla DynamoDB on-demand con TTL en `expiresAt`. Fuente de verdad de lo pendiente. |
| Scheduler | `lib/constructs/batch-close-scheduling.ts`, `src/shared/batch-close-scheduler.ts` | Grupo de schedules `video-summarizer-batch-close` y rol que invoca `CheckQueueDrained`. |
| Notificaciones | `lib/constructs/notifications.ts` | Topic SNS con suscripción de correo y tres alarmas: `workDlq`, `validatorDlq` y `BatchCheckExhausted`. |
| Configuración | `lib/config.ts` | Valida el contexto de CDK (modelo, período de reposo, regiones de Bedrock, idioma, nombre y clave JSON del secreto del correo). |
| IAM de Bedrock | `lib/bedrock-policy.ts` | Sentencias para el perfil `us.` y los modelos base de cada región de destino. |

Las Lambdas se crean en `lib/constructs/lambdas.ts` (timeouts: `ValidateAndEnqueue` 60 s, `SummarizeTranscript` 900 s, `CheckQueueDrained` 60 s). `lib/video-summarizer-stack.ts` compone todo y documenta cómo se evitan los ciclos de dependencia (ARN de `CheckQueueDrained` construido por nombre fijo, notificación S3 en recurso aparte, CMK sin referencias a consumidores).

## 3. Flujo de datos

### Camino feliz (video nuevo)

```mermaid
sequenceDiagram
    participant U as Usuario
    participant S as S3 source
    participant V as ValidateAndEnqueue
    participant D as S3 summaries
    participant DB as DynamoDB batch-state
    participant Q as SQS workQueue
    participant P as Pipe
    participant F as Step Functions
    participant T as Transcribe
    participant M as SummarizeTranscript
    participant B as Bedrock
    participant C as CheckQueueDrained
    participant N as SNS

    U->>S: PutObject video.mp4
    S->>V: ObjectCreated
    V->>DB: openOrGetBatch, touchActivity
    V->>S: GetObject Range, 32 bytes, firma ftyp
    V->>D: HeadObject summaries/video.md
    D-->>V: 404
    V->>DB: registerVideo PENDING
    V->>Q: SendMessage VideoWorkMessage
    Q->>P: mensaje
    P->>F: StartExecution
    F->>T: StartTranscriptionJob
    loop cada 60 s, máximo 90 intentos
        F->>T: GetTranscriptionJob
    end
    F->>M: Invoke video, transcriptKey
    M->>B: InvokeModel (Messages API), map con concurrencia 3
    M->>B: InvokeModel (Messages API), reduce
    M->>D: PutObject .md If-None-Match
    M-->>F: summaryKey, stats
    F->>C: Invoke VIDEO_RESULT
    C->>DB: finalizeVideo PENDING (o FAILED) a SUCCEEDED
    C->>DB: lee lote y conteos
    C->>Q: GetQueueAttributes
    alt sin pendientes y lote en reposo
        C->>DB: closeBatch OPEN a CLOSED condicional
        C->>N: Publish lote completado
    end
    C-->>F: isBatchComplete, notificationSent, recheckAfterSeconds
```

Puntos relevantes del código:

1. **Orden PENDING antes de SQS** (`validate-and-enqueue/handler.ts`, `processRecord`): el video se registra como `PENDING` y luego se envía el mensaje, así el verificador nunca ve un lote vacío con trabajo en camino.
2. **Validación** (`service.ts`, `validateObject`): clave con lista blanca y sin `..`, extensión `.mp4`, tamaño entre 1 byte y 2 GB, firma `ftyp` leída con `Range` de 32 bytes y, por último, existencia del resumen. Un resumen existente produce `skip-already-summarized` sin comparar etag, tamaño ni fecha. Los rechazos no modifican el bucket de origen.
3. **Procesamiento por registro**: cada registro del evento S3 es independiente. Si alguno falla por error transitorio, el handler lanza `TransientProcessingError` al final y el reintento asíncrono (2 reintentos, fallos a `validatorDlq`) repite el evento. Las operaciones son idempotentes.
4. **Resumen** (`summarizer.ts`): si toda la transcripción cabe en `singlePassMaxTokens` (6 000 tokens estimados, `ceil(chars/3)`) se hace una sola llamada. Si no, se fragmenta (objetivo 5 000 tokens, solapamiento 400, cortes en límites de segmento), se resume cada fragmento con concurrencia acotada (3) y se consolida en una llamada de reduce. Los topes de salida son configurables (`mapMaxOutputTokens` 4 000 y `reduceMaxOutputTokens` 16 000 por defecto) y los prompts de reduce y de una sola pasada piden un resumen de ~3 000 palabras como máximo. Si una respuesta de map o la final llega con `stopReason: max_tokens`, se lanza `ModelResponseError` en vez de truncar en silencio. Antes de cada llamada se comprueba el plazo (`deadlineSafetyMs`, 60 s). La escritura es el último paso: ningún fallo previo deja resultados parciales.
5. **Escritura idempotente**: `PutObject` con `If-None-Match: *`. Si otra ejecución ya creó el resumen, no se sobrescribe y la salida indica `alreadyExisted`.
6. **Mitigación de inyección de prompt**: la transcripción y las notas se pasan entre `<transcript>` y `<notes>` como datos, con las etiquetas neutralizadas, y el modelo no tiene herramientas.

### Lote completo omitido o rechazado

Si ningún registro del evento se encoló y el lote no tiene videos `PENDING`, no habrá ejecuciones de Step Functions. `ValidateAndEnqueue` programa un `BATCH_CHECK`.

```mermaid
sequenceDiagram
    participant S as S3 source
    participant V as ValidateAndEnqueue
    participant DB as DynamoDB batch-state
    participant SC as EventBridge Scheduler
    participant C as CheckQueueDrained
    participant N as SNS

    S->>V: ObjectCreated, N archivos
    V->>DB: registerVideo SKIPPED o REJECTED
    V->>DB: countPending, getBatch
    V->>SC: CreateSchedule batch-id-c0 en lastActivityAt + reposo
    Note over V,SC: ConflictException se trata como ya programado
    SC->>C: Invoke BATCH_CHECK, checkCount 0
    C->>DB: lee lote y conteos
    alt hay videos PENDING
        C-->>SC: sin acción, cierra Step Functions
    else sin reposo y checkCount menor que maxRechecks
        C->>SC: CreateSchedule batch-id-c(n+1)
    else sin pendientes y en reposo
        C->>DB: closeBatch condicional
        C->>N: Publish lote completado
    end
```

## 4. Máquina de estados

Definida en `lib/constructs/state-machine.ts`: Standard, JSONata, `TimeoutSeconds` global de 3 horas, logs en nivel `ERROR` con `includeExecutionData: false`. Variables de ejecución: `video`, `queueUrl`, `pollAttempts`, `recheckCount`, `failed`, `errorName`, `errorCause`, `recheckAfterSeconds`.

```mermaid
stateDiagram-v2
    [*] --> MarkPending
    MarkPending --> MarkBatchActivity: OK o ConditionalCheckFailed
    MarkPending --> RecordFailure: error tras reintentos
    MarkBatchActivity --> StartTranscription: OK o ConditionalCheckFailed
    MarkBatchActivity --> RecordFailure: error tras reintentos
    StartTranscription --> WaitTranscription: OK o ConflictException
    StartTranscription --> RecordFailure: otro error
    WaitTranscription --> GetTranscription: 60 s
    GetTranscription --> CheckTranscriptionStatus
    GetTranscription --> RecordFailure: error tras 3 reintentos
    CheckTranscriptionStatus --> SummarizeTranscript: COMPLETED
    CheckTranscriptionStatus --> RecordFailure: FAILED
    CheckTranscriptionStatus --> RecordFailure: 90 intentos agotados
    CheckTranscriptionStatus --> WaitTranscription: en curso
    SummarizeTranscript --> CheckQueueDrained: OK
    SummarizeTranscript --> RecordFailure: error tras reintentos
    RecordFailure --> CheckQueueDrained: mensaje a workDlq
    CheckQueueDrained --> NeedsRecheck
    CheckQueueDrained --> IsFailed: error propio tras 3 reintentos
    NeedsRecheck --> WaitQuietPeriod: recheckAfterSeconds mayor que 0 y recheckCount menor que maxRechecks
    NeedsRecheck --> IsFailed: en otro caso
    WaitQuietPeriod --> CheckQueueDrained
    IsFailed --> Failed: failed = true
    IsFailed --> Succeeded: failed = false
    Failed --> [*]
    Succeeded --> [*]
```

Reintentos y límites:

| Estado | Comportamiento |
|---|---|
| `MarkPending` | `dynamodb:UpdateItem` (integración SDK, sin Lambda) sobre `BATCH#<batchId>` / `VIDEO#<jobName>`: `SET #status = :pending, updatedAt = :now REMOVE errorName`, condición `#status IN (:pending, :failed)`. `FAILED` a `PENDING` en un reproceso y `PENDING` a `PENDING` en la primera corrida. Un video `SUCCEEDED`, `SKIPPED` o `REJECTED` no cambia: `DynamoDb.ConditionalCheckFailedException` se captura y el flujo continúa (si es `SUCCEEDED`, `SummarizeTranscript` devuelve `alreadyExisted` y `finalizeVideo` ignora el resultado). La entrada pasa sin cambios (`outputs: $states.input`). |
| `MarkBatchActivity` | `UpdateItem` de `BATCH#<batchId>` / `META`: `SET lastActivityAt = :now` con `attribute_exists(pk) AND (attribute_not_exists(lastActivityAt) OR lastActivityAt < :now)` (nunca retrocede, igual que `touchActivity`; `:now` es `$now()`, ISO-8601 UTC con milisegundos como `toISOString`). No toca `status`: un lote `CLOSED` no se reabre. Captura `ConditionalCheckFailedException` y continúa. |
| `StartTranscription` | Nombre de job determinista (`sum-<hash>`). `Transcribe.ConflictException` continúa al sondeo. Sin `Settings`: sin etiquetas de hablante ni identificación de idioma. Idioma fijo (`es-US` por defecto). |
| Reintentos de `MarkPending` y `MarkBatchActivity` | Timeout 30 s. `DynamoDb.ProvisionedThroughputExceededException`, `DynamoDb.RequestLimitExceeded`, `DynamoDb.ThrottlingException`, `DynamoDb.InternalServerErrorException` y `States.Timeout`: 5 reintentos (2 s, tasa 2, máx. 30 s, jitter completo). Si se agotan (o hay otro error) la ejecución va a `RecordFailure`, para no procesar un video sin registro coherente. Prefijo `DynamoDb` (mixto) en la integración SDK; la integración optimizada usaría `DynamoDB`. |
| `GetTranscription` | 3 reintentos (10 s, tasa 2). Cuenta `pollAttempts`. |
| `SummarizeTranscript` | Timeout 930 s. Errores de servicio Lambda: 6 intentos (30 s, tasa 1.5, máx. 300 s). `TooManyRequestsException`: 20 intentos. `ThrottledError` de Bedrock: 5 intentos. |
| `RecordFailure` | `sqs:SendMessage` a `workDlq` con el mismo cuerpo del mensaje original (permite mover el mensaje de vuelta con `start-message-move-task` y `--destination-arn`) y atributos `ErrorName`, `ErrorCause` (máx. 1 000 caracteres) y `ExecutionId`. 3 reintentos; si aun así falla, continúa a `CheckQueueDrained` para que el lote cuente la falla. |
| `CheckQueueDrained` | Se ejecuta tras éxito y tras falla. 3 reintentos (10 s, tasa 2). Si falla definitivamente, no cambia el resultado del video. |
| `WaitQuietPeriod` | Espera `recheckAfterSeconds` (600 s) e incrementa `recheckCount` (máximo `maxRechecks` = 6). |

Permisos del rol de la state machine para estos estados: `dynamodb:UpdateItem` solo sobre el ARN de la tabla `batch-state` (sin índices ni comodines) y `kms:Decrypt` / `kms:GenerateDataKey` sobre la CMK con la que está cifrada la tabla (ya concedidos para S3 y SQS).

### Por qué cada ejecución marca `PENDING`

Incidente real: al reprocesar 8 videos `FAILED` desde `workDlq`, el lote se cerró y envió el correo con el primer resultado (4 procesados, 7 fallidos) aunque al final los 11 terminaron en `SUCCEEDED`. Causa: el Pipe usa `FIRE_AND_FORGET` y borra el mensaje de SQS al iniciar la ejecución, así que la cola aparecía vacía; los videos reprocesados seguían `FAILED` (estado final), no `PENDING`; y `lastActivityAt` tenía una hora, por lo que el reposo ya se cumplía. `CheckQueueDrained` cerró correctamente según su regla, pero con datos de estado incorrectos. Ahora, al iniciar, cada ejecución devuelve el video a `PENDING` y renueva `lastActivityAt`, de modo que `videosPending > 0` bloquea el cierre hasta que `CheckQueueDrained` registre el resultado.

Lote ya `CLOSED`: si se reprocesa un video de un lote cerrado, el video pasa a `PENDING` y luego a `SUCCEEDED` o `FAILED`, pero el lote no se reabre y no se envía un segundo correo (`alreadyClosed` hace que `checkAndClose` no cierre ni publique; `MarkBatchActivity` no cambia `status`). Esto no deja `PENDING` huérfanos que bloqueen un lote actual: `countPending`/`countByStatus` consulta solo `pk = BATCH#<batchId>`, y un reproceso siempre usa el `batchId` del mensaje original, por lo que no afecta al lote abierto. Un `PENDING` huérfano dentro de un lote cerrado (por ejemplo, una ejecución abortada) solo se refleja en el ítem del video; la sección 7.3 de [OPERATIONS.md](./OPERATIONS.md) sigue siendo válida para los `PENDING` que bloquean un lote `OPEN`.

Cuando una ejecución termina en `Failed`, el mensaje ya está en `workDlq`. La ejecución falla a propósito para que sea visible en Step Functions.

## 5. Cierre de lote y notificaciones

`CheckQueueDrained` (`orchestrator.ts` y `service.ts`) es la única ruta de cierre.

0. Antes de transcribir, `MarkPending` y `MarkBatchActivity` devuelven el video a `PENDING` y renuevan `lastActivityAt` (sección 4).
1. En modo `VIDEO_RESULT` actualiza el ítem del video con escritura condicional (idempotente): `PENDING` a `SUCCEEDED` o `FAILED`, y `FAILED` a `SUCCEEDED` (reintento desde la DLQ). Si el lote ya está `CLOSED`, solo cambia el estado del video: el lote no se reabre y no se envía otro correo.
2. Lee con consistencia fuerte los metadatos del lote, los conteos por estado y los contadores de la cola.
3. El lote está terminado si `videosPending = 0`, la cola no tiene mensajes visibles, en vuelo ni demorados, y `now - lastActivityAt >= quietPeriodSeconds`.
4. Si no hay trabajo pendiente pero falta reposo: en `VIDEO_RESULT` devuelve `recheckAfterSeconds`; en `BATCH_CHECK` programa el siguiente schedule (`batch-<batchId>-c<n+1>`). Al agotar `maxRechecks` emite la métrica `BatchCheckExhausted` (la alarma avisa). Con videos `PENDING` no reprograma: lo cierra la ejecución de Step Functions de esos videos.
5. Si terminó, `closeBatch` hace `OPEN` a `CLOSED` condicional. Solo una invocación gana y publica el correo. Si `Publish` falla, `reopenBatch` revierte (`CLOSED` a `OPEN`) y el error se propaga para que Step Functions reintente.

Por qué hay a lo sumo un correo por lote: cada ejecución escribe su resultado antes de leer, de modo que la última en escribir ve todos los demás; y la condición `OPEN` a `CLOSED` de DynamoDB admite un solo ganador. Videos subidos después del cierre abren un lote nuevo con su propio correo.

El correo contiene solo conteos (procesados, omitidos, fallidos, rechazados) y marcas de tiempo, sin nombres de archivo ni contenido. El formato exacto está en [MESSAGES.md](./MESSAGES.md).

## 6. Modelo de datos

### Tabla `batch-state`

Clave de partición `pk` y clave de orden `sk`. On-demand, cifrada con la CMK, TTL de 30 días en `expiresAt`, política DESTROY.

| `pk` | `sk` | Atributos |
|---|---|---|
| `CURRENT` | `META` | `batchId` del lote abierto |
| `BATCH#<batchId>` | `META` | `status` (`OPEN`, `CLOSED`), `createdAt`, `lastActivityAt` (solo avanza), `closedAt`, `expiresAt` |
| `BATCH#<batchId>` | `VIDEO#<jobName>` | `status` (`PENDING`, `SUCCEEDED`, `FAILED`, `SKIPPED`, `REJECTED`), `reason` (rechazos), `errorName` (fallas), `updatedAt`, `expiresAt` |

Reglas implementadas en `DynamoBatchStateRepository`:

- `openOrGetBatch` lee `CURRENT`; si no hay lote abierto crea uno y mueve `CURRENT` en una transacción (`TransactWriteItems`). Si otra invocación gana la carrera, la transacción se cancela y se reutiliza el lote ganador (hasta 5 intentos).
- `registerVideo` usa `attribute_not_exists(sk)`: un evento duplicado no sobrescribe un estado.
- `finalizeVideo` aplica `PENDING` a `SUCCEEDED`/`FAILED` y `FAILED` a `SUCCEEDED`. `SUCCEEDED` es terminal; `FAILED` a `FAILED`, `SKIPPED`, `REJECTED` y las entregas duplicadas devuelven `already-final` sin cambios. La `UpdateExpression` se arma según el caso y nunca envía `undefined`: con `FAILED` y `errorName` escribe `errorName`; en los demás casos hace `REMOVE errorName`, lo que limpia el de un fallo previo al pasar a `SUCCEEDED`. `errorName` se ignora si el resultado es `SUCCEEDED`.
- `touchActivity` exige `lastActivityAt < :now`: nunca retrocede.
- La clave del video usa solo `jobName` (hash); el nombre del archivo no se guarda.
- `batchId` tiene el formato `b-YYYYMMDDTHHMMSSZ-xxxx`.

```mermaid
erDiagram
    CURRENT ||--o| BATCH_META : "apunta al lote abierto"
    BATCH_META ||--o{ VIDEO_ITEM : "contiene"
    CURRENT {
        string pk "CURRENT"
        string sk "META"
        string batchId
    }
    BATCH_META {
        string pk "BATCH#batchId"
        string sk "META"
        string status "OPEN o CLOSED"
        string createdAt
        string lastActivityAt
        string closedAt
        number expiresAt "TTL"
    }
    VIDEO_ITEM {
        string pk "BATCH#batchId"
        string sk "VIDEO#jobName"
        string status "PENDING SUCCEEDED FAILED SKIPPED REJECTED"
        string reason
        string errorName
        string updatedAt
        number expiresAt "TTL"
    }
```

Transiciones de estado de un video: `MarkPending` (state machine, al iniciar cada ejecución) hace `FAILED` a `PENDING` y `PENDING` a `PENDING`; después, por `CheckQueueDrained`: `PENDING` a `SUCCEEDED` o `FAILED`, y `FAILED` a `SUCCEEDED` cuando un reintento desde la DLQ tiene éxito. `SUCCEEDED` es terminal. Un `FAILED` a `SUCCEEDED` en un lote `OPEN` se cuenta como éxito en el correo; en un lote `CLOSED` solo actualiza el video, sin reabrir el lote ni reenviar correo. `SKIPPED` y `REJECTED` se escriben ya como finales (por `ValidateAndEnqueue`). Transiciones del lote: `OPEN` a `CLOSED` y, solo si falla la notificación, `CLOSED` a `OPEN`.

### Artefactos en S3 y mensajes

```mermaid
erDiagram
    SOURCE_VIDEO ||--o| TRANSCRIPT : "genera, por jobName"
    SOURCE_VIDEO ||--o| SUMMARY : "produce, por summaryKey"
    SOURCE_VIDEO ||--o{ WORK_MESSAGE : "describe"
    WORK_MESSAGE ||--|| VIDEO_ITEM : "se registra como"
    WORK_MESSAGE ||--|| EXECUTION : "inicia"
    EXECUTION ||--o| DLQ_MESSAGE : "si falla"
    SOURCE_VIDEO {
        string key PK
        string etag
        int sizeBytes
    }
    TRANSCRIPT {
        string key "transcripts/jobName.json"
    }
    SUMMARY {
        string key "summaries/clave-sin-extension.md"
    }
    WORK_MESSAGE {
        string jobName PK
        string batchId
        string summaryKey
        int schemaVersion
    }
    VIDEO_ITEM {
        string jobName PK
        string status
    }
    EXECUTION {
        string executionArn PK
    }
    DLQ_MESSAGE {
        string errorName
        string errorCause
        string executionId
    }
```

Nombres derivados (`src/shared/naming.ts`): `jobName = sum-<sha256(bucket/key/etag)[0..32]>` (cumple las reglas de Transcribe y es determinista, lo que hace idempotentes los reintentos); `summaryKey = summaries/<clave sin .mp4>.md`. Los campos del mensaje de trabajo están en [MESSAGES.md](./MESSAGES.md).

## 7. Decisiones de diseño

| # | Decisión | Motivo y alternativa descartada |
|---|---|---|
| 1 | Transcribe por integración SDK de Step Functions, sin Lambda | Evita una Lambda de hasta 15 min esperando el trabajo. Sondeo cada 60 s, máx. 90 intentos. |
| 2 | Pipe SQS a Step Functions con `FIRE_AND_FORGET` y `batchSize` 1 | Sin código ni Lambda de arranque. Consecuencia: la cola no indica si queda trabajo, por eso existe el estado de lote. |
| 3 | Estado de lote en DynamoDB en lugar de contar ejecuciones `RUNNING` | Fuente de verdad atómica y barata. Permite contar omitidos y rechazados y garantiza un solo correo mediante cierre condicional. |
| 4 | Un solo punto de cierre (`CheckQueueDrained`) con dos modos | `ValidateAndEnqueue` nunca publica el correo, así hay una sola ruta y un único ganador, también cuando coinciden Scheduler y Step Functions. |
| 5 | EventBridge Scheduler para lotes sin ejecuciones | Un lote totalmente omitido o rechazado no inicia Step Functions. Schedules con nombre determinista (`batch-<batchId>-c<n>`) hacen idempotente la creación. |
| 6 | Período de reposo de 10 minutos | Evita cerrar el lote mientras el usuario aún sube videos. Configurable (`quietPeriodSeconds`, 1 a 86 400 s). |
| 7 | Resumen map-reduce aunque la transcripción cabe en contexto | Un resumen en una sola pasada pierde detalle. Los límites reales son el plazo de la Lambda y las cuotas de Bedrock. Transcripciones cortas usan una sola llamada. |
| 8 | Claude Haiku 4.5 en ambas fases, por perfil de inferencia `us.` | Prioriza costo. Configurable (`mapModelId`, `reduceModelId`). Los perfiles `global.` se rechazan en `lib/config.ts` para mantener la inferencia en EE. UU. La calidad se valida según [MODEL-EVALUATION.md](./MODEL-EVALUATION.md). |
| 9 | IAM de Bedrock con perfil más modelos base de las regiones de destino y condición `bedrock:InferenceProfileArn` | Con perfiles entre regiones, Bedrock autoriza contra el perfil y contra el modelo base de la región donde se enruta. Solo `bedrock:InvokeModel`. Ver `lib/bedrock-policy.ts`. |
| 10 | No regenerar resúmenes | Si el resumen existe, el video se omite sin comparar etag. Para reprocesar, subir con otro nombre. Escritura con `If-None-Match: *` como segunda barrera. |
| 11 | Bucket `transcripts` aparte con expiración a 30 días | Privilegio mínimo y ciclo de vida propio; las transcripciones pueden contener información sensible. |
| 12 | Retención: RETAIN en CMK, `source` y `summaries`; DESTROY en el resto | No perder videos ni resultados si se destruye el stack; la CMK debe sobrevivir a los buckets retenidos. Los datos intermedios no sobreviven al stack. |
| 13 | Una sola CMK para todos los almacenes, sin editar su política con referencias a consumidores | Evita ciclos de dependencia: cada consumidor se concede acceso por su política de identidad. |
| 14 | `RecordFailure` envía a `workDlq` el mismo cuerpo del mensaje original | Permite mover los mensajes de vuelta con `start-message-move-task`. Como llegan por `SendMessage` y no por la redrive policy, el comando requiere `--destination-arn` (ver `docs/OPERATIONS.md`, sección 6.1). |
| 15 | Un stack, un entorno, despliegue con GitHub Actions y OIDC | Sin credenciales de larga duración; rol con confianza limitada al entorno `deploy`. Ver `.github/workflows/` y `bootstrap/`. |
| 16 | Puertos y adaptadores en las Lambdas | La lógica (`service`, `orchestrator`, `summarizer`) se prueba sin AWS; los handlers solo componen. |

## 8. Seguridad

- Cifrado en reposo con una CMK (S3, SQS, DynamoDB, SNS) y TLS obligatorio (`enforceSSL`).
- Mínimo privilegio por Lambda y por rol de state machine, Pipe y Scheduler. Sin `Resource: *` salvo lo que el servicio exige. `iam:PassRole` limitado al rol del Scheduler con `iam:PassedToService`.
- Los logs son estructurados y solo incluyen identificadores hash (`batchId`, `jobName`), conteos y nombres de error. No se registran nombres de archivo, transcripciones ni resúmenes. El state machine no guarda datos de ejecución en logs.
- El correo de notificación vive solo en un secreto de Secrets Manager creado a mano en modo Clave-valor (`notificationEmailSecretName`, por defecto `video-summarizer/notification-email`; clave JSON `notificationEmailSecretKey`, por defecto `email`). El `Endpoint` de la suscripción SNS es una referencia dinámica con json-key (`{{resolve:secretsmanager:video-summarizer/notification-email:SecretString:email::}}`) que resuelve el rol de ejecución de CloudFormation al desplegar; la plantilla, GitHub y el repositorio nunca contienen la dirección. Ninguna Lambda accede a Secrets Manager.
- Validación de entrada en cada frontera: evento S3 (clave con lista blanca, tamaño, firma), mensaje de trabajo (`validateVideoWorkMessage`, `transcriptKey` debe coincidir con `jobName`) y entrada de `CheckQueueDrained` (`check-input.ts`).

## 9. Estructura del repositorio

```text
.
├── bin/app.ts                      # entrada CDK (cuenta, región us-east-1)
├── bootstrap/                      # proveedor OIDC y rol de despliegue (una sola vez)
├── lib/
│   ├── video-summarizer-stack.ts   # compone los constructs
│   ├── config.ts                   # configuración tipada y validada
│   ├── bedrock-policy.ts           # IAM de Bedrock
│   └── constructs/                 # storage-buckets, work-queues, batch-state-table, notifications,
│                                   # lambdas, state-machine, queue-pipe, batch-close-scheduling, ...
├── src/
│   ├── lambdas/
│   │   ├── validate-and-enqueue/   # handler, service, validators, adapters
│   │   ├── summarize-transcript/   # handler, service, transcript-parser, chunker, summarizer, ...
│   │   └── check-queue-drained/    # handler, orchestrator, service, check-input, completion-report
│   └── shared/                     # repositorio de lote, scheduler, logger, métricas, naming, errores
├── scripts/evaluate-models.ts      # evaluación local de modelos (no se despliega)
├── test/                           # unitarias, basadas en propiedades y snapshot de CDK
├── docs/                           # esta documentación
└── .github/workflows/              # ci.yml, deploy.yml
```

## 10. Limitaciones conocidas

- Entorno único y no productivo: sin stages ni aprobación manual de despliegue.
- Un lote totalmente omitido o rechazado depende de EventBridge Scheduler, con granularidad de minuto: el correo puede llegar hasta ~1 minuto después del fin del reposo. Si el schedule no se crea y se agotan los reintentos asíncronos, avisa la alarma de `validatorDlq`.
- Si `Publish` falla y además falla `reopenBatch`, el lote queda `CLOSED` sin correo (se registra `BatchReopenFailed`). Se considera aceptable para un flujo no productivo.
- La lista de regiones de destino de Bedrock (`destinationRegions`) debe mantenerse alineada con el perfil `us.`; si AWS agrega una región, algunas solicitudes pueden fallar con `AccessDenied` hasta actualizarla.
- Un video re-subido con el mismo nombre no regenera su resumen (decisión 10).
- Un video con transcripción vacía o ilegible termina como fallido y se envía a `workDlq`.

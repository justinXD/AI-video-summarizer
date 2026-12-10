# Operación del sistema

Guía para desplegar, configurar y operar el flujo de resumen de seminarios en video. Describe solo lo que existe en el repositorio (`lib/`, `bin/`, `bootstrap/`, `.github/`, `src/`). Para la arquitectura, ver `docs/ARCHITECTURE.md`; para el contrato de los mensajes, `docs/MESSAGES.md`.

Ningún valor real (cuenta, ARN, correo) se guarda en el repositorio. Los marcadores `<...>` se reemplazan al ejecutar.

## Contenido

1. [Recursos operativos clave](#1-recursos-operativos-clave)
2. [Despliegue](#2-despliegue)
3. [Variables de configuración](#3-variables-de-configuración)
4. [Confirmación de la suscripción SNS](#4-confirmación-de-la-suscripción-sns)
5. [Alarmas](#5-alarmas)
6. [Redrive de DLQ](#6-redrive-de-dlq)
7. [Cierre manual de un lote atascado](#7-cierre-manual-de-un-lote-atascado)
8. [Revisión de regiones de destino del perfil `us.`](#8-revisión-de-regiones-de-destino-del-perfil-us)
9. [Lista de verificación de la prueba de integración manual](#9-lista-de-verificación-de-la-prueba-de-integración-manual)

## 1. Recursos operativos clave

Stack único `VideoSummarizerStack`, región fija `us-east-1` (`bin/app.ts`). Los nombres de colas, buckets y tabla los genera CDK; se obtienen del stack:

```sh
aws cloudformation list-stack-resources --stack-name VideoSummarizerStack --region us-east-1 \
  --query "StackResourceSummaries[?ResourceType=='AWS::SQS::Queue' || ResourceType=='AWS::DynamoDB::Table' || ResourceType=='AWS::S3::Bucket'].[ResourceType,LogicalResourceId,PhysicalResourceId]" \
  --output table
```

| Recurso | Dónde se identifica | Notas |
| --- | --- | --- |
| `workQueue` | Id lógico con `WorkQueue` | Un mensaje por video. Pasa a `workDlq` tras 3 recepciones (`WORK_QUEUE_MAX_RECEIVE_COUNT`). Visibilidad 120 s, retención 4 días. |
| `workDlq` | Id lógico con `WorkDlq` | Mensajes no entregables por el Pipe y ejecuciones fallidas. Retención 14 días. |
| `validatorDlq` | Id lógico con `ValidatorDlq` | Destino de fallos de `ValidateAndEnqueue` y de entregas fallidas del Scheduler. Retención 14 días. |
| Tabla `batch-state` | Tipo `AWS::DynamoDB::Table` | Claves `pk` y `sk` (cadenas). TTL en `expiresAt` (30 días). |
| Buckets `source`, `summaries`, `transcripts` | Id lógico `Source`, `Summaries`, `Transcripts` | `source` y `summaries` se conservan al borrar el stack. `transcripts` expira a los 30 días. |
| Lambda `video-summarizer-check-queue-drained` | Nombre fijo (`lib/constructs/lambdas.ts`) | Sirve para el cierre manual de lotes. |
| Grupo de schedules `video-summarizer-batch-close` | Nombre fijo (`lib/constructs/batch-close-scheduling.ts`) | Contiene los schedules de un solo uso `BATCH_CHECK`. |

El nombre de la tabla y la URL de `workQueue` también salen de las variables de entorno de la Lambda:

```sh
aws lambda get-function-configuration --function-name video-summarizer-check-queue-drained \
  --region us-east-1 --query "Environment.Variables.{table:BATCH_STATE_TABLE_NAME,queueUrl:WORK_QUEUE_URL}"
```

## 2. Despliegue

El despliegue normal lo hace GitHub Actions (`.github/workflows/deploy.yml`) al hacer push a `main` o manualmente (`workflow_dispatch`). La validación de pull requests (`.github/workflows/ci.yml`) no usa credenciales de AWS.

### 2.1 Preparación única (administrador)

1. **Bootstrap de CDK** en la cuenta y la región `us-east-1`:

   ```sh
   npx cdk bootstrap aws://<ACCOUNT_ID>/us-east-1
   ```

2. **Rol OIDC de despliegue** con la app separada `bootstrap/app.ts` (ver también `bootstrap/README.md`). Crea el proveedor OIDC de GitHub (o reutiliza uno con `existingOidcProviderArn`) y un rol asumible solo con `aud = sts.amazonaws.com` y `sub = repo:<owner>/<repo>:environment:<environment>`. Su única política es `sts:AssumeRole` sobre los roles de CDK (`cdk-<qualifier>-{deploy,file-publishing,image-publishing,lookup}-role-<account>-<region>`):

   ```sh
   npx cdk deploy --app "npx tsx bootstrap/app.ts" GithubOidcStack \
     -c githubOwner=<ORG> -c githubRepo=<REPO> -c githubEnvironment=deploy \
     [-c cdkQualifier=hnb659fds] [-c existingOidcProviderArn=<ARN>]
   ```

   La salida `DeployRoleArn` es el ARN del rol de despliegue.

3. **GitHub Environment `deploy`** en el repositorio. Su nombre debe coincidir con `githubEnvironment` del paso anterior, porque forma parte del `sub` que valida el trust del rol.

4. **Variable del repositorio `AWS_DEPLOY_ROLE_ARN`** con el valor de `DeployRoleArn`. El workflow la lee como `vars.AWS_DEPLOY_ROLE_ARN`.

5. **Secreto de Secrets Manager con el correo de notificación**, creado a mano **antes del primer despliegue** (sección 2.5). El correo no pasa por GitHub (ni secretos de Actions, ni contexto de CDK, ni código) y no aparece en la plantilla de CloudFormation.

6. **Acceso al modelo en Bedrock**: habilitar el acceso al modelo configurado (por defecto Claude Haiku 4.5) en la cuenta antes del primer despliegue.

7. **Regiones de destino del perfil `us.`**: verificarlas antes del primer despliegue (sección 8).

### 2.2 Qué hace `deploy.yml`

Un solo despliegue a la vez (`concurrency: deploy`, sin cancelar el que está en curso). En el job `deploy` (Environment `deploy`, 45 minutos de límite) ejecuta, en orden: `npm ci`, `npm run lint`, `npm run build`, `npm test`, `npm run check:lambda-ts`, asume el rol por OIDC (región `us-east-1`) y corre:

```sh
npx cdk deploy --require-approval never
```

Los permisos del workflow son `id-token: write` y `contents: read`. No hay credenciales de larga duración.

Las Lambdas se despliegan como TypeScript (runtime `nodejs24.x`, type stripping nativo de Node 24, shim `index.mjs` generado). `cdk synth`/`deploy` crean el paquete en `.lambda-staging/code/` (git-ignorado). Si `npm run check:lambda-ts` falla, hay sintaxis no borrable (`enum`, `namespace`, *parameter properties*), un import relativo sin `.ts` o un import de tipo sin `import type`. Sin source maps, los stack traces de CloudWatch apuntan directamente a las líneas de los `.ts`.
### 2.3 Despliegue manual desde una estación

Requiere credenciales con permisos sobre los roles de CDK:

```sh
npx cdk deploy
```

Un valor de contexto inválido (por ejemplo, un `notificationEmailSecretName` con caracteres no permitidos) hace fallar `cdk synth` antes de crear recursos y lista todas las reglas incumplidas (`resolveConfig` en `lib/config.ts`). Si el secreto del correo no existe, el despliegue falla en CloudFormation al crear la suscripción (ver 2.4).

#### Validación opcional de la state machine (antes de desplegar)

Step Functions valida las expresiones JSONata solo al crear la state machine, por lo que `cdk synth` y las pruebas de síntesis no detectan, por ejemplo, un `{% {mode: 1} %}` con claves sin comillas (error `UNSUPPORTED_JSONATA_EXPRESSION`) y el despliegue haría rollback. Dos controles lo cubren:

- `test/state-machine.test.ts` (parte de `vitest run`, sin credenciales) falla si alguna expresión `{% ... %}` de la definición contiene un literal de objeto con claves sin comillas.
- Comprobación manual contra la API `ValidateStateMachineDefinition` (necesita credenciales de AWS; no crea recursos ni se ejecuta en la CI):

  ```sh
  npx cdk synth -q
  AWS_PROFILE=<PERFIL_LOCAL> npx tsx scripts/validate-state-machine.ts
  ```

  El script sustituye los tokens de CloudFormation por un ARN ficticio, llama a `aws stepfunctions validate-state-machine-definition --type STANDARD --region us-east-1` y termina con código 1 si hay diagnósticos `ERROR`. Un resultado correcto imprime `Resultado: OK`. Acepta opcionalmente la ruta de otra plantilla como argumento.

Si un despliegue falla y el stack queda en `ROLLBACK_COMPLETE`, hay que eliminarlo (`npx cdk destroy`) antes de volver a desplegar. Los log groups que Lambda crea automáticamente para `BucketNotificationsHandler` no pertenecen al stack y sobreviven al rollback.

### 2.4 Secreto con el correo de notificación (antes del primer despliegue)

El stack **no crea** el secreto: lo referencia por nombre con una referencia dinámica (`{{resolve:secretsmanager:<NOMBRE>:SecretString:<CLAVE>::}}`, por defecto `{{resolve:secretsmanager:video-summarizer/notification-email:SecretString:email::}}`) en el `Endpoint` de la suscripción SNS. El secreto es JSON clave-valor y la referencia extrae el valor de una clave (`json-key`). Así el valor nunca pasa por el código, GitHub ni la plantilla sintetizada. CloudFormation admite estas referencias en todas las propiedades de recursos (excepto en recursos personalizados), y `Endpoint` de `AWS::SNS::Subscription` no forma parte del identificador primario del recurso (`Ref` devuelve el ARN de la suscripción).

Pasos (región `us-east-1`, la misma cuenta del stack):

1. En la consola de AWS Secrets Manager (región `us-east-1`): **Almacenar un nuevo secreto** → tipo **Otro tipo de secreto** → pestaña **Clave-valor** → clave `email`, valor tu correo → clave de cifrado `aws/secretsmanager` → nombre `video-summarizer/notification-email`.
   - La pestaña **Texto no cifrado** (texto sin formato) **no se usa**: la clave JSON es obligatoria porque la referencia dinámica siempre extrae un campo (`:SecretString:email`). Un secreto de texto plano haría fallar el despliegue.
   - La clave de cifrado por defecto `aws/secretsmanager` es suficiente: la referencia la resuelve el rol de ejecución de CloudFormation. Si usas una CMK propia, ese rol necesita además `kms:Decrypt` sobre la clave.
   - Equivalente por CLI: `aws secretsmanager create-secret --name video-summarizer/notification-email --secret-string '{"email":"CORREO"}' --region us-east-1`. Esto deja el correo en el historial de la shell; la consola es preferible.
2. Si usas otro nombre o clave JSON, defínelos en `cdk.json` (`context.notificationEmailSecretName`, `context.notificationEmailSecretKey`) o con `-c notificationEmailSecretName=<NOMBRE> -c notificationEmailSecretKey=<CLAVE>`. El nombre admite `A-Za-z0-9/_+=.@-` (1 a 512 caracteres) y debe ser el nombre, no el ARN. La clave admite `A-Za-z0-9_.-` (1 a 64 caracteres); no admite `:` porque rompe la sintaxis de la referencia.
3. Desplegar.

Requisitos de permisos: quien resuelve la referencia es el **rol de ejecución de CloudFormation** (`cdk-<qualifier>-cfn-exec-role-...`), al que el rol OIDC de GitHub pasa el control a través de los roles de bootstrap de CDK. El bootstrap estándar le concede `AdministratorAccess`, que incluye `secretsmanager:GetSecretValue`. Si el bootstrap se hizo con `--cloudformation-execution-policies` restringido, ese rol debe poder ejecutar `secretsmanager:GetSecretValue` sobre el ARN del secreto (y `kms:Decrypt` si el secreto usa una CMK propia en lugar de `aws/secretsmanager`). No se concede acceso a Secrets Manager a ninguna Lambda ni al rol OIDC: ninguno lo necesita.

Cambiar solo el valor del secreto **no** actualiza la suscripción: CloudFormation resuelve la referencia únicamente al crear o actualizar el recurso, y un redespliegue sin cambios en la plantilla no lo toca. Para rotar el correo, ver la sección 4.

### 2.5 Después del primer despliegue

Confirmar la suscripción SNS (sección 4).

## 3. Variables de configuración

Se leen del contexto de CDK (`-c clave=valor` o `cdk.json`) en `bin/app.ts` y se validan en `lib/config.ts`. Las claves ausentes usan su valor por defecto; el valor numérico por CLI llega como cadena y se convierte. Cualquier cambio requiere un nuevo despliegue.

| Clave de contexto | Propósito |
| --- | --- |
| `notificationEmailSecretName` | Nombre del secreto de Secrets Manager (JSON clave-valor) con el correo del topic SNS. Opcional; por defecto `video-summarizer/notification-email`. El secreto debe existir antes del primer despliegue (sección 2.4). |
| `notificationEmailSecretKey` | Clave JSON del secreto cuyo valor es el correo. Opcional; por defecto `email`. Patrón `^[A-Za-z0-9_.-]{1,64}$` (sin `:`). |
| `mapModelId` | Perfil de inferencia `us.` de la fase map. |
| `reduceModelId` | Perfil de inferencia `us.` de la fase reduce y de la ruta de una sola pasada. |
| `quietPeriodSeconds` | Segundos sin actividad antes de poder cerrar un lote. |
| `maxRechecks` | Máximo de verificaciones diferidas por lote. |
| `destinationRegions` | Regiones de destino del perfil `us.` autorizadas en la política IAM de Bedrock (`bedrock.destinationRegions` en la configuración tipada). Lista o cadena separada por comas. |
| `transcribeLanguageCode` | Código de idioma de Amazon Transcribe (`transcribe.languageCode`). |
| `mapConcurrency` | Máximo de llamadas simultáneas a Bedrock en la fase map. |
| `singlePassMaxTokens` | Total estimado de tokens hasta el cual se resume en una sola llamada. |
| `deadlineSafetyMs` | Margen mínimo de plazo de la Lambda para iniciar una llamada a Bedrock. |
| `mapMaxOutputTokens` | Tope de tokens de salida por llamada de la fase map (variable `MAP_MAX_OUTPUT_TOKENS`). Entero 1 000–60 000; por defecto 4 000. |
| `reduceMaxOutputTokens` | Tope de tokens de salida de la llamada final, reduce o una sola pasada (variable `REDUCE_MAX_OUTPUT_TOKENS`). Entero 1 000–60 000; por defecto 16 000. |

Reglas de validación relevantes para operar:

- `mapModelId` y `reduceModelId` deben empezar con `us.`. Los perfiles `global.` se rechazan porque pueden enrutar fuera de EE. UU.
- `destinationRegions` solo admite regiones `us-*` y elimina duplicados.
- `transcribeLanguageCode` tiene formato `xx-XX`.
- `mapMaxOutputTokens` y `reduceMaxOutputTokens` son topes de **salida** por llamada, distintos del umbral de **entrada** `singlePassMaxTokens`. Si el modelo agota el tope (`stopReason: max_tokens`) en cualquiera de las fases, el video falla con `ModelResponseError` en lugar de guardar un resumen truncado; en ese caso se sube el tope (Haiku 4.5 admite unos 64 K de salida).

Los valores por defecto están en `CONFIG_DEFAULTS` de `lib/config.ts`; consultarlos allí para no duplicarlos en este documento.

## 4. Confirmación de la suscripción SNS

1. Tras el primer despliegue, SNS envía un correo de confirmación a la dirección guardada en el secreto (`notificationEmailSecretName`).
2. El destinatario debe abrir el correo y aceptar la suscripción.
3. Hasta entonces **no llega ningún aviso**, ni de finalización de lote ni de alarmas. El flujo de procesamiento funciona igual.

### Rotar el correo de notificación

El `Endpoint` de la suscripción requiere reemplazo al cambiar, y CloudFormation solo vuelve a resolver la referencia cuando la plantilla cambia. Por eso se rota con un secreto nuevo:

1. Crear en la consola un secreto nuevo (Clave-valor, clave `email`) con el correo nuevo, por ejemplo `video-summarizer/notification-email-2`.
2. Cambiar `notificationEmailSecretName` a ese nombre y/o `notificationEmailSecretKey` a la nueva clave (`context` de `cdk.json`, o `-c`) y desplegar. Basta con que cambie uno de los dos para que la referencia sea distinta. Al cambiar la referencia, CloudFormation crea la suscripción nueva y elimina la anterior.
3. Confirmar la suscripción nueva desde el correo recibido.
4. Verificar con `aws sns list-subscriptions-by-topic --topic-arn <TOPIC_ARN>` que la suscripción anterior ya no existe. Si quedara alguna, borrarla con `aws sns unsubscribe --subscription-arn <ARN>`.
5. Eliminar el secreto antiguo (con periodo de recuperación) cuando ya no se use.

Si solo se edita el valor del secreto actual (mismo nombre y misma clave), la suscripción vieja sigue activa hasta que se fuerce un cambio en el recurso.

Para comprobarlo:

```sh
aws sns list-subscriptions-by-topic --region us-east-1 --topic-arn <TOPIC_ARN> \
  --query "Subscriptions[].[Protocol,SubscriptionArn]"
```

`SubscriptionArn` vale `PendingConfirmation` mientras no se confirme. El ARN del topic se obtiene con `aws cloudformation list-stack-resources` (tipo `AWS::SNS::Topic`).

## 5. Alarmas

Las tres alarmas publican en el topic de notificaciones (`lib/constructs/notifications.ts`). Evalúan un período de 1 minuto y el umbral es `> 0`. Sin datos no se consideran en alarma.

| Alarma | Condición | Qué hacer |
| --- | --- | --- |
| `WorkDlqAlarm` | Hay mensajes visibles en `workDlq` | Sección 6.1. |
| `ValidatorDlqAlarm` | Hay mensajes visibles en `validatorDlq` | Sección 6.2. |
| `BatchCheckExhaustedAlarm` | Métrica EMF `BatchCheckExhausted` > 0 | Se agotaron los rechequeos de un lote; sección 7. |

Las métricas EMF que emite el sistema son `Skipped`, `Rejected`, `PendingWork` y `BatchCheckExhausted`.

## 6. Redrive de DLQ

Antes de reprocesar, corregir la causa del fallo (audio corrupto, cuota, permisos). Las ejecuciones de Step Functions fallidas se pueden inspeccionar en la consola; el log de la state machine registra solo errores y sin datos de ejecución.

### 6.1 `workDlq` (videos fallidos)

Un mensaje llega a `workDlq` si el Pipe no pudo entregarlo (3 recepciones) o si la state machine terminó con fallo y `RecordFailure` lo publicó con `ErrorName` y `ErrorCause`.

**El comando de redrive siempre necesita `--destination-arn`.** Los mensajes llegan a `workDlq` desde el estado `RecordFailure` de la state machine mediante `sqs:SendMessage`, no por la redrive policy de SQS. SQS no conoce la cola de origen de esos mensajes, así que `start-message-move-task` sin `--destination-arn` falla con `FailureReason: CouldNotDetermineMessageSource`.

**El job de Transcribe solo se borra si está `FAILED`.** El nombre del job es determinista (`sum-<32 hex>`, `src/shared/naming.ts`) y Transcribe no permite reutilizar el nombre de un job existente. `StartTranscription` captura `Transcribe.ConflictException` y sigue al sondeo (`lib/constructs/state-machine.ts`), por lo que el resultado depende del estado del job existente:

- `COMPLETED`: el sondeo lo lee y continúa a `SummarizeTranscript`, reutilizando el JSON de la transcripción. No se debe borrar: borrarlo obligaría a retranscribir y pagar de nuevo. Es el caso típico cuando el fallo ocurrió en el resumen (Bedrock, cuota, permisos).
- `FAILED`: el sondeo lee `FAILED` y el mensaje vuelve a `workDlq`. Hay que borrar el job antes del redrive.

Pasos:

1. Leer el mensaje en la consola de SQS (*Send and receive messages*, *Poll for messages*) y anotar `video.jobName` (el cuerpo es el mensaje de trabajo; ver `docs/MESSAGES.md`) y el atributo `ErrorName`. No registrar el contenido del mensaje en tickets ni logs compartidos.
2. Confirmar que el resumen no existe ya en el bucket `summaries` (sección 6.1.1). Si existe, no reprocesar.
3. Consultar el estado del job y borrarlo solo si es `FAILED`:

   ```sh
   aws transcribe get-transcription-job --region us-east-1 --transcription-job-name <jobName> \
     --query 'TranscriptionJob.TranscriptionJobStatus'
   aws transcribe delete-transcription-job --region us-east-1 --transcription-job-name <jobName>
   ```

   Ejecutar el segundo comando únicamente si el primero devolvió `FAILED`.

4. Reenviar los mensajes de `workDlq` a `workQueue`:

   ```sh
   aws sqs start-message-move-task --region us-east-1 \
     --source-arn <WORK_DLQ_ARN> --destination-arn <WORK_QUEUE_ARN>
   ```

5. Comprobar el estado del movimiento:

   ```sh
   aws sqs list-message-move-tasks --region us-east-1 --source-arn <WORK_DLQ_ARN>
   ```

   Revisar `Status`, `ApproximateNumberOfMessagesMoved` y, si falló, `FailureReason`. También se puede usar *Start DLQ redrive* en la consola. En un caso real, el reprocesamiento de 8 videos con transcripciones ya existentes tardó unos 2 a 3 minutos.

**Cierre del lote durante un reproceso.** Cada ejecución de la state machine, al arrancar, devuelve el video a `PENDING` (`MarkPending`) y renueva `lastActivityAt` del lote (`MarkBatchActivity`). Por eso el reproceso desde la DLQ ya no cierra el lote antes de tiempo: mientras haya videos `PENDING` el lote no cierra, y solo lo hace tras el reposo posterior al último resultado. Ya no hace falta cambiar estados a mano para evitar un cierre prematuro. La excepción son los lotes ya `CLOSED`: el video pasa `PENDING` y luego `SUCCEEDED` o `FAILED`, pero el lote no se reabre y no se envía otro correo. Un video `SUCCEEDED`, `SKIPPED` o `REJECTED` no vuelve a `PENDING`. Antecedente: un reproceso de 8 videos cerró el lote con el primer resultado (4 procesados, 7 fallidos) aunque al final los 11 quedaron `SUCCEEDED`; ver `docs/ARCHITECTURE.md`, sección 4.

#### 6.1.1 Confirmar si ya existe el resumen

Antes de reprocesar, buscar en `summaries/` si el video ya tiene resumen. Cada resumen lleva el `jobName` en su front matter:

```sh
aws s3 ls s3://<SUMMARIES_BUCKET>/ --recursive --region us-east-1
aws s3 cp s3://<SUMMARIES_BUCKET>/<key> - --region us-east-1 | head -n 8
```

Buscar la línea `jobName: "<jobName>"`. Si existe, el video ya se resumió y reprocesarlo repite el costo de Bedrock.

Notas:

- No borrar un job `COMPLETED`: el video se retranscribiría y se pagaría de nuevo.
- Si el redrive mueve varios mensajes, borrar los jobs `FAILED` de todos ellos antes de iniciar el movimiento.
- Un redrive después de cerrado el lote procesa el video normalmente y escribe el resumen en `summaries/`. El estado del video pasa de `FAILED` a `SUCCEEDED` (si el reintento tiene éxito), pero el lote sigue `CLOSED` y no se envía un segundo correo de finalización; el correo ya enviado conserva el conteo anterior. Un reintento que vuelve a fallar deja `FAILED` sin cambios. El resultado se verifica en el bucket `summaries` y en el ítem `VIDEO#<jobName>` (sección 7.1).
- Si el lote sigue `OPEN` cuando el reintento tiene éxito, `FAILED` a `SUCCEEDED` se cuenta como éxito en el correo de cierre. `SUCCEEDED` es terminal: un resultado `FAILED` posterior no lo modifica.

### 6.2 `validatorDlq` (fallos de `ValidateAndEnqueue` y del Scheduler)

Los mensajes de esta cola no son mensajes de trabajo. Son el registro de una invocación asíncrona fallida de `ValidateAndEnqueue` o una entrega fallida del Scheduler hacia `CheckQueueDrained`. **No se reenvían a `workQueue`.**

- **Fallo de `ValidateAndEnqueue`** (el ítem queda `PENDING` y el lote no cierra): reprocesar el evento original reinvocando la función con el evento de S3 contenido en el mensaje. El procesamiento es idempotente: el ítem ya existe y se vuelve a enviar el mensaje a `workQueue`.
- **Entrega fallida del Scheduler**: invocar `CheckQueueDrained` manualmente (sección 7).

Después de reprocesar, borrar o purgar los mensajes ya atendidos para que la alarma vuelva a `OK`.

## 7. Cierre manual de un lote atascado

Un lote se cierra solo cuando no quedan videos `PENDING`, la cola está vacía y pasó `quietPeriodSeconds` desde la última actividad. Puede quedar abierto si:

- Un lote de videos todos omitidos o rechazados no llegó a ejecutar su schedule `BATCH_CHECK` (error al crearlo o entrega fallida), o los rechequeos se agotaron porque se siguieron subiendo archivos (alarma `BatchCheckExhaustedAlarm`).
- Un video quedó `PENDING` porque falló `SendMessage` tras agotar los reintentos, o porque `CheckQueueDrained` falló dentro de la state machine tras sus reintentos.

### 7.1 Diagnóstico

Obtener el nombre de la tabla (sección 1) y el `batchId` abierto:

```sh
aws dynamodb get-item --region us-east-1 --table-name <TABLE> --consistent-read \
  --key '{"pk":{"S":"CURRENT"},"sk":{"S":"META"}}'
```

Estado del lote y de sus videos (la clave de cada video usa solo el `jobName`, nunca el nombre del archivo):

```sh
aws dynamodb query --region us-east-1 --table-name <TABLE> --consistent-read \
  --key-condition-expression "pk = :pk" \
  --expression-attribute-values '{":pk":{"S":"BATCH#<batchId>"}}'
```

El ítem `sk = META` tiene `status` (`OPEN` o `CLOSED`) y los ítems `sk = VIDEO#<jobName>` tienen `status` (`PENDING`, `SUCCEEDED`, `FAILED`, `SKIPPED`, `REJECTED`).

### 7.2 Invocar `BATCH_CHECK` manualmente

Es el caso de lotes sin videos pendientes. Reemplazar `<batchId>` y `<queueUrl>` (URL de `workQueue`, sección 1):

```sh
aws lambda invoke --region us-east-1 --function-name video-summarizer-check-queue-drained \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"BATCH_CHECK","batchId":"<batchId>","checkCount":0,"queueUrl":"<queueUrl>"}' \
  response.json
```

Reglas de la entrada (`check-input.ts`): `batchId` coincide con `^[A-Za-z0-9_.-]{1,40}$`; `checkCount` es un entero entre 0 y `maxRechecks`; `queueUrl` es una URL `https`. La función solo cierra el lote si ya pasó el período de reposo. Si todavía no, programa la siguiente verificación. La respuesta incluye `isBatchComplete` y `notificationSent`; `notificationSent: true` indica que esta invocación cerró el lote y publicó el correo. Si los rechequeos se agotaron por subidas continuas, la siguiente invocación manual cierra el lote cuando haya reposo.

### 7.3 Un video `PENDING` que no se resolverá

Sigue siendo válido para videos `PENDING` huérfanos en un lote `OPEN` (por ejemplo, una ejecución abortada o con timeout tras `MarkPending`). Si un video quedó `PENDING` y su procesamiento no ocurrirá (por ejemplo, el mensaje nunca llegó a `workQueue`), el lote no cerrará. Marcarlo de forma condicional con el mismo cambio que hace el sistema (`PENDING` a `FAILED`), y luego invocar `BATCH_CHECK` (7.2):

```sh
aws dynamodb update-item --region us-east-1 --table-name <TABLE> \
  --key '{"pk":{"S":"BATCH#<batchId>"},"sk":{"S":"VIDEO#<jobName>"}}' \
  --update-expression "SET #s = :failed, errorName = :e, updatedAt = :now" \
  --condition-expression "#s = :pending" \
  --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":failed":{"S":"FAILED"},":pending":{"S":"PENDING"},":e":{"S":"ManualClose"},":now":{"S":"<ISO-8601 UTC>"}}'
```

`errorName` solo se escribe porque este comando marca `FAILED`. Al reprocesar luego ese video desde la DLQ (sección 6.1), el sistema lo pasa a `SUCCEEDED` y elimina `errorName`.

Antes, confirmar que el video realmente no está en `workQueue` ni en ejecución (cola, `workDlq` y ejecuciones de Step Functions) y que no existe su resumen en `summaries/` (front matter `jobName`, sección 6.1.1); si lo está, marcarlo `FAILED` haría que el correo informe un fallo que luego se resuelve. Si el video se debe reprocesar, usar mejor el redrive (sección 6) o reinvocar `ValidateAndEnqueue`.

## 8. Revisión de regiones de destino del perfil `us.`

La política IAM de Bedrock (`lib/bedrock-policy.ts`) solo concede `bedrock:InvokeModel` y la genera con:

- el ARN del perfil de inferencia en `us-east-1` para cada `mapModelId` y `reduceModelId`;
- el ARN del modelo de fundación en cada región de `destinationRegions`;
- la condición `bedrock:InferenceProfileArn`, que impide invocar el modelo directamente o por otro perfil.

Un perfil `us.` puede enrutar a regiones que AWS agregue con el tiempo. Si la lista de `destinationRegions` queda desactualizada, algunas solicitudes fallan con `AccessDenied` de forma intermitente.

**Cuándo revisar:** antes del primer despliegue, al cambiar `mapModelId` o `reduceModelId`, y ante cualquier `AccessDenied` intermitente de Bedrock.

```sh
aws bedrock get-inference-profile --region us-east-1 \
  --inference-profile-identifier <US_PROFILE_ID>
```

Comparar el campo `models` (ARN de modelo por región de destino) con `destinationRegions`. Si falta una región, volver a desplegar con la lista completa:

```sh
npx cdk deploy -c destinationRegions=us-east-1,us-east-2,us-west-2
```

(ajustar la lista a lo que devuelva `models`). En el despliegue por GitHub Actions, la lista se define en `cdk.json` (`context`), porque `deploy.yml` no pasa parámetros de contexto.

Si la cuenta usa SCP o Control Tower que bloquea regiones, las regiones de destino distintas de `us-east-1` deben permitirse al menos para `bedrock:InvokeModel`; si no, la inferencia falla. Este sistema no crea infraestructura en esas regiones.

## 9. Lista de verificación de la prueba de integración manual

Se ejecuta tras el primer despliegue y después de cambios en la state machine, el Pipe, los permisos o el modelo. Verifica las suposiciones que las pruebas unitarias y de CDK no pueden comprobar. Marcar cada punto.

Preparación: suscripción SNS confirmada (sección 4), acceso al modelo en Bedrock habilitado, nombres de recursos obtenidos (sección 1).

### 9.1 Flujo completo con un MP4 corto en español

- [ ] Subir al bucket `source` un MP4 corto con voz en español (usar contenido no sensible).
- [ ] La ejecución de Step Functions termina en `Succeeded`.
- [ ] Existe `summaries/<clave sin extensión>.md` en el bucket `summaries` con el resumen en Markdown.
- [ ] El job `sum-<hash>` de Transcribe aparece como `COMPLETED` y la transcripción existe en `transcripts/<jobName>.json` del bucket `transcripts`.

### 9.2 Correo único de finalización

- [ ] Llega **un solo** correo con asunto `Lote de videos finalizado (<n> videos)`.
- [ ] El cuerpo muestra el identificador del lote, inicio y fin, y los conteos: total, procesados con éxito, omitidos (resumen existente), fallidos y rechazados.
- [ ] No llegan correos adicionales para el mismo lote después de esperar `quietPeriodSeconds` más el margen de rechequeo.
- [ ] En DynamoDB el ítem `META` del lote está `CLOSED` y el video está `SUCCEEDED`.

### 9.3 Re-subida omitida

- [ ] Volver a subir el mismo archivo (misma clave) cuando ya existe su resumen.
- [ ] No se inicia ninguna ejecución de Step Functions ni un nuevo job de Transcribe.
- [ ] El video queda `SKIPPED` y el correo lo cuenta como omitido.

### 9.4 Lote totalmente omitido o rechazado

- [ ] Subir solo archivos ya resumidos, o solo archivos no válidos (por ejemplo, un `.txt` o un `.mp4` vacío o con firma incorrecta).
- [ ] No hay mensajes en `workQueue` y se crea un schedule en el grupo `video-summarizer-batch-close`.
- [ ] Pasado el período de reposo, el schedule invoca `CheckQueueDrained`, que cierra el lote.
- [ ] Llega un único correo con los conteos de omitidos y rechazados correctos.
- [ ] No quedan mensajes en `validatorDlq` (la entrega del Scheduler funcionó).

### 9.5 `es-US` aceptado por Transcribe

- [ ] `transcribeLanguageCode` tiene el valor por defecto (`es-US`) y `StartTranscriptionJob` no devuelve `BadRequestException`.
- [ ] El job en Transcribe muestra el código de idioma `es-US`, sin identificación automática de idioma ni etiquetas de hablante.
- [ ] Si Transcribe rechazara el código, cambiar `transcribeLanguageCode` por uno compatible y registrar la decisión.

### 9.6 Política mínima de Bedrock

- [ ] La invocación a Bedrock funciona con el rol de `SummarizeTranscript` y la política generada (sección 8): solo `bedrock:InvokeModel`, sobre los ARN de perfil y de modelo por región de destino, con la condición `bedrock:InferenceProfileArn`.
- [ ] No hay `AccessDenied` en los logs de la función. Repetir con varios videos, porque el enrutamiento entre regiones es intermitente.
- [ ] Si Bedrock rechaza la condición `bedrock:InferenceProfileArn` para el modelo, quitar la condición manteniendo los ARN de región explícitos y documentar la desviación aquí.
- [ ] Los valores de `destinationRegions` coinciden con el campo `models` del perfil (sección 8).

### 9.7 `InputTemplate` del Pipe

El Pipe (`lib/constructs/queue-pipe.ts`) usa `PIPE_INPUT_TEMPLATE = {"messageId": "<$.messageId>", "video": <$.body>}`, con `<$.body>` sin comillas. La suposición es que EventBridge Pipes convierte en objeto un `body` de SQS que es JSON válido.

- [ ] En la ejecución de Step Functions, la entrada es `{ "messageId": "...", "video": { ... } }` y `video` es un **objeto**, no una cadena.
- [ ] El primer estado `StartTranscription` resuelve `$states.input.video.jobName` y `$states.input.video.key` sin error.
- [ ] Si `video` llegara como cadena, la ejecución falla en `StartTranscription`; en ese caso ajustar el template del Pipe (o parsear la cadena en la state machine) y repetir.

### 9.8 Permisos de Transcribe con el rol de la state machine

`StartTranscription` no indica `DataAccessRoleArn`, por lo que Transcribe usa los permisos del rol que llama, es decir, el rol de ejecución de la state machine. Ese rol tiene `transcribe:StartTranscriptionJob` y `transcribe:GetTranscriptionJob` sobre jobs `sum-*`, `s3:GetObject` sobre `source`, `s3:PutObject` sobre `transcripts/*` y la CMK (`kms:Decrypt`, `kms:GenerateDataKey`).

- [ ] Transcribe lee el MP4 de `source` (cifrado con la CMK) sin `AccessDenied`.
- [ ] Transcribe escribe `transcripts/<jobName>.json` en el bucket `transcripts` sin `AccessDenied`.
- [ ] Si falla por permisos, crear un rol dedicado (`DataAccessRole`) con confianza en `transcribe.amazonaws.com` y pasarlo en `StartTranscription` como `DataAccessRoleArn`; registrar el cambio en este documento.

### 9.9 Recuperación de fallos (opcional pero recomendado)

- [ ] Forzar un fallo de Transcribe (archivo MP4 con audio corrupto) y confirmar que el mensaje llega a `workDlq` y suena la alarma.
- [ ] Ejecutar el procedimiento de la sección 6.1 (borrar el job solo si está `FAILED` y hacer el redrive con `--destination-arn`) y confirmar que la alarma vuelve a `OK`.

## Limitaciones conocidas

- El borrado de un job de Transcribe `FAILED` antes del redrive es manual; la state machine no incluye un estado `DeleteTranscriptionJob`.
- Los ítems de `batch-state` expiran por TTL a los 30 días; después de ese plazo no se pueden diagnosticar lotes antiguos.
- La región es fija (`us-east-1`) y hay un solo stack, sin etapas.

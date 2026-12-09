# Construct `Lambdas` (`lib/constructs/lambdas.ts`)

Crea `ValidateAndEnqueue`, `SummarizeTranscript` y `CheckQueueDrained` (Node 22, arm64, esbuild local, sin Docker).
Cada función tiene su propio rol de mínimo privilegio y un grupo de logs explícito con `LOG_RETENTION`.

| Función | Timeout | Reintentos async | Permisos principales |
|---|---|---|---|
| ValidateAndEnqueue | 60 s | 2, fallos a `validatorDlq` | S3 get (source, `summaries/*`) y list (summaries), `sqs:SendMessage` a la cola, DynamoDB Get/Query/Put/Update, `scheduler:CreateSchedule` en el grupo, `iam:PassRole` con `iam:PassedToService`, CMK |
| SummarizeTranscript | 900 s | 0 (lo reintenta Step Functions) | S3 get `transcripts/*`, put `summaries/*`, `bedrock:InvokeModel` (de `lib/bedrock-policy.ts`), CMK |
| CheckQueueDrained | 60 s | por defecto | `sqs:GetQueueAttributes`, DynamoDB Get/Query/Update, `sns:Publish` al topic, Scheduler y PassRole como arriba, CMK |

## Decisión: evitar dependencias circulares

- `CheckQueueDrained` necesita su propio ARN (`SCHEDULER_TARGET_ARN`) y el Scheduler (tarea 10.7) necesita ese ARN
  para `lambda:InvokeFunction`, mientras la función necesita el ARN del rol del Scheduler.
- Se fija `functionName = video-summarizer-check-queue-drained` y el ARN se construye como cadena con
  `buildCheckQueueDrainedArn(scope)`, sin referenciar el recurso. La tarea 10.7 puede usarlo antes de crear las Lambdas.
- El grupo de schedules y el rol del Scheduler se inyectan con la prop `scheduler: { scheduleGroupName, schedulerRoleArn }`
  y se ensamblan en la tarea 10.8.
- El permiso `scheduler:CreateSchedule` usa el ARN construido por nombre de grupo, no el recurso del grupo.

Los eventos (notificación S3, state machine) se conectan en tareas posteriores.

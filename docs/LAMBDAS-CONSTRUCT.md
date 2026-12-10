# Construct `Lambdas` (`lib/constructs/lambdas.ts`)

Crea `ValidateAndEnqueue`, `SummarizeTranscript` y `CheckQueueDrained` (`nodejs24.x`, arm64, `lambda.Function` con código TypeScript sin transpilar; ver la sección siguiente).
Cada función tiene su propio rol de mínimo privilegio y un grupo de logs explícito con `LOG_RETENTION`.

| Función | Timeout | Reintentos async | Permisos principales |
|---|---|---|---|
| ValidateAndEnqueue | 60 s | 2, fallos a `validatorDlq` | S3 get (source, `summaries/*`) y list (summaries), `sqs:SendMessage` a la cola, DynamoDB Get/Query/Put/Update, `scheduler:CreateSchedule` en el grupo, `iam:PassRole` con `iam:PassedToService`, CMK |
| SummarizeTranscript | 900 s | 0 (lo reintenta Step Functions) | S3 get `transcripts/*`, put `summaries/*`, `bedrock:InvokeModel` (de `lib/bedrock-policy.ts`), CMK |
| CheckQueueDrained | 60 s | por defecto | `sqs:GetQueueAttributes`, DynamoDB Get/Query/Update, `sns:Publish` al topic, Scheduler y PassRole como arriba, CMK |

## Código TypeScript sin bundling (type stripping de Node 24)
Las tres funciones comparten un único asset de directorio generado en la síntesis por `stageLambdaCode`
(`lib/constructs/lambda-code.ts`) en `.lambda-staging/code/` (git-ignorado). Contiene solo:
- `src/**/*.ts` sin `*.test.ts` (incluye los tests de propiedades) y `lib/config.ts`.
- `package.json` con `{"type":"module"}`. Sin él Node trata los `.ts` como CommonJS y falla con
  `does not provide an export named handler`.
- Un shim generado `src/lambdas/<nombre>/index.mjs` con `export { handler } from "./handler.ts";`. El cargador de
  Lambda no resuelve un `.ts` como módulo del handler (`ImportModuleError`), por eso el handler configurado es
  `src/lambdas/<nombre>/index.handler`. Los shims no se versionan.

No entran `node_modules` (`@aws-sdk/*` ya viene en el runtime) ni `cdk.out`. El contenido se escribe de forma
idempotente y ordenada, así que el hash del asset solo cambia si cambia el código. Al ser un asset único, cualquier
cambio en `src/` vuelve a desplegar las tres funciones.

### Restricciones de sintaxis borrable
Node 24 solo elimina tipos; no transforma código. En `src/` y `lib/config.ts` (y lo que importen) no se permiten
`enum`, `namespace`, *parameter properties* (`constructor(private readonly x: T)`), ni imports de tipos sin
`import type`. Los imports relativos llevan la extensión `.ts`. `tsconfig.json` lo hace cumplir con
`erasableSyntaxOnly`, `verbatimModuleSyntax` y `allowImportingTsExtensions`; ESLint con
`consistent-type-imports`. `npm run check:lambda-ts` (`scripts/check-lambda-ts.ts`, también en
`test/lambda-type-stripping.test.ts` y en CI/deploy) importa cada shim con un proceso `node` real.

### Notas
- AWS documenta oficialmente la transpilación a JavaScript (p. ej. esbuild). Ejecutar `.ts` en Lambda es un
  comportamiento de Node 24, no una característica anunciada del servicio; se verificó en la cuenta con `nodejs24.x`.
- `nodejs26.x` ya existe en `aws-cdk-lib` y es el siguiente paso; `AwsSolutions-L1` está suprimida con esa razón.
- El stripping añade un coste pequeño en el arranque en frío (análisis de cada `.ts`, ~decenas de ms; no medido en
  Lambda). El paquete pesa unos 220 KB frente al bundle minificado anterior, sin source maps.
- Como no hay source maps, los stack traces apuntan a las líneas de los `.ts` originales.

## Decisión: evitar dependencias circulares

- `CheckQueueDrained` necesita su propio ARN (`SCHEDULER_TARGET_ARN`) y el Scheduler (tarea 10.7) necesita ese ARN
  para `lambda:InvokeFunction`, mientras la función necesita el ARN del rol del Scheduler.
- Se fija `functionName = video-summarizer-check-queue-drained` y el ARN se construye como cadena con
  `buildCheckQueueDrainedArn(scope)`, sin referenciar el recurso. La tarea 10.7 puede usarlo antes de crear las Lambdas.
- El grupo de schedules y el rol del Scheduler se inyectan con la prop `scheduler: { scheduleGroupName, schedulerRoleArn }`
  y se ensamblan en la tarea 10.8.
- El permiso `scheduler:CreateSchedule` usa el ARN construido por nombre de grupo, no el recurso del grupo.

Los eventos (notificación S3, state machine) se conectan en tareas posteriores.

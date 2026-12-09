# Implementation Plan: Video Seminar Summarizer

## Overview

Plan de implementación en TypeScript (AWS CDK y Lambdas) para el flujo serverless de resumen de seminarios. Orden general: base del proyecto y código compartido, lógica de cada Lambda con puertos y adaptadores (probable sin AWS), infraestructura CDK, CI/CD con OIDC, documentación y, al final, la evaluación opcional de modelos.

Decisiones que fijan el alcance de este plan:
- **Modelo:** Claude Haiku 4.5 (perfil `us.`) queda fijo como valor por defecto en ambas fases. El ID sigue siendo un parámetro de CDK, pero no se cambia hasta que se ejecute la evaluación (tarea 15, opcional y diferida).
- **Pruebas:** Vitest para pruebas unitarias y `fast-check` para pruebas basadas en propiedades (mínimo 100 iteraciones por propiedad).
- **Entorno:** un solo stack y un solo entorno en `us-east-1`.
- Las tareas marcadas con `*` son opcionales (pruebas basadas en propiedades y evaluación de modelos).

## Tasks

- [x] 1. Base del proyecto y código compartido
  - [x] 1.1 Inicializar el proyecto TypeScript con CDK
    - Crear `package.json`, `tsconfig.json`, ESLint, Prettier y Vitest; instalar `aws-cdk-lib`, `constructs`, `esbuild`, `fast-check`, `@types/aws-lambda` y los clientes del SDK de AWS v3 necesarios
    - Crear `bin/app.ts` mínimo con `env` fijo `us-east-1` y la estructura de carpetas `lib/`, `src/lambdas/`, `src/shared/`, `test/`
    - Verificar que `.gitignore` cubre `node_modules/`, `cdk.out/`, `.env*` y `evaluation/`
    - _Requirements: 14.1, 14.2, 14.3, 12.6_
  - [x] 1.2 Definir tipos compartidos y configuración tipada
    - Crear en `src/shared/` los tipos del mensaje de trabajo, estados de video y lote, y errores tipados
    - Crear `lib/config.ts` con parámetros tipados y validados: `mapModelId` y `reduceModelId` (por defecto Haiku 4.5 con prefijo `us.`), `quietPeriodSeconds` (600), `maxRechecks` (6), `bedrock.destinationRegions`, `transcribe.languageCode` (`es-US`), concurrencia map, umbral de una sola pasada, margen de seguridad de plazo y correo de notificación (sin valor por defecto)
    - Rechazar en la validación cualquier ID de modelo con prefijo `global.`
    - _Requirements: 5.2, 7.8, 19.1, 19.4, 15.5_
  - [x] 1.3 Crear logger con redacción, fábrica de clientes AWS y emisor de métricas
    - Logger estructurado que solo acepta claves, contadores, duraciones y nombres de error (sin campos de contenido)
    - Fábrica de clientes del SDK fijada a `us-east-1` y emisor de métricas EMF
    - _Requirements: 12.1, 12.2, 19.2, 13.1_

- [x] 2. Funciones puras de dominio y validación
  - [x] 2.1 Implementar `buildJobName` y `buildSummaryKey`
    - `buildJobName(bucket, key, etag)` determinista con formato `^sum-[0-9a-f]{32}$`
    - `buildSummaryKey(key)` sustituye `.mp4` por `.md` bajo el prefijo `summaries/`
    - _Requirements: 3.2, 6.2_
  - [x] 2.2 Escribir prueba basada en propiedades para determinismo de nombres
    - **Property 4: Determinismo de nombres**
    - Incluir inyectividad e idempotencia de la extensión de `buildSummaryKey`
    - **Validates: Requirements 3.2, 6.2**
  - [x] 2.3 Implementar `validators.ts`
    - Extensión `.mp4` sin distinguir mayúsculas, lista blanca de caracteres de clave y rechazo de `..`, tamaño entre 1 byte y 2 GiB, firma `ftyp` en los bytes 4 a 8
    - Devolver razones `invalid-extension`, `invalid-key`, `empty-object`, `too-large` e `invalid-signature`
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 1.7_
  - [x] 2.4 Escribir pruebas unitarias de `validators` y de nombres
    - Casos de extensión, claves con espacios y `..`, tamaños límite (0, 1, 2 GiB, 2 GiB + 1) y firma válida e inválida
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 1.7_

- [x] 3. Estado de lote y programador de cierre
  - [x] 3.1 Implementar `batch-state-repository.ts` sobre DynamoDB
    - Registrar videos `PENDING`, `SKIPPED` y `REJECTED` con identificadores derivados (hash) sin nombres de archivo
    - Transición condicional de `PENDING` a estado final idempotente, conteos por estado, cierre condicional `OPEN` a `CLOSED` y reversión a `OPEN`
    - _Requirements: 3.1, 7.2, 7.6, 7.7, 12.5, 1.8, 2.3_
  - [x] 3.2 Implementar `batch-close-scheduler.ts` sobre EventBridge Scheduler
    - Nombre determinista por `(batchId, checkCount)`, tratar `ConflictException` como éxito y acotar el número de verificaciones a `maxRechecks + 1`
    - _Requirements: 8.1, 8.2, 8.3_
  - [x] 3.3 Escribir pruebas unitarias del repositorio y del programador
    - Con clientes falsos: transición idempotente, cierre único con dos intentos concurrentes simulados, reversión, `ConflictException` como éxito
    - _Requirements: 7.2, 7.6, 7.7, 8.2, 8.3_
  - [x] 3.4 Escribir prueba basada en propiedades para programación de cierre idempotente
    - **Property 18: Programación de cierre idempotente**
    - **Validates: Requirements 8.2, 8.3, 8.6**

- [x] 4. Lambda `ValidateAndEnqueue`
  - [x] 4.1 Implementar `validateObject` y el servicio
    - Decidir `enqueue`, `skip-already-summarized` o `reject` con puertos para S3 (HeadObject del destino y lectura de los primeros bytes) y sin escrituras sobre el bucket de origen
    - Un resumen existente produce `skip` sin comparar etag, tamaño ni fecha
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.9, 2.1, 2.2, 2.3, 2.6_
  - [x] 4.2 Implementar el handler
    - Mapear el evento S3 (decodificar la clave), registrar `PENDING` antes de enviar a SQS con el mensaje completo, registrar `SKIPPED` y `REJECTED`, emitir métricas
    - Procesar cada registro de forma independiente y lanzar error al final si alguno falló por causa transitoria
    - Programar el cierre diferido cuando ningún registro se encoló y no hay `PENDING`
    - _Requirements: 3.1, 3.2, 3.6, 8.1, 8.2, 8.3, 13.1, 1.8_
  - [x] 4.3 Escribir pruebas unitarias del servicio y del handler
    - Omisión con etag, tamaño y fecha distintos; evento mixto; fallo de un registro sin afectar a los demás; `ConflictException` del Scheduler; evento con al menos un video encolado no programa cierre
    - _Requirements: 1.8, 2.2, 2.3, 3.6, 8.1, 8.3_
  - [x] 4.4 Escribir prueba basada en propiedades para no regeneración
    - **Property 12: No regeneración de resúmenes existentes**
    - Para entradas aleatorias `(key, etag, size)` con resumen existente, `validateObject` siempre devuelve `skip`
    - **Validates: Requirements 2.2, 2.6**

- [x] 5. Transcripción: parseo y fragmentación
  - [x] 5.1 Implementar `transcript-parser.ts` con sus pruebas unitarias
    - Convertir el JSON de Transcribe en segmentos con marca de tiempo, agrupando por puntuación final o por máximo de palabras, sin etiquetas de hablante
    - Rechazar transcripciones sin palabras con un error tipado
    - _Requirements: 4.8, 4.9_
  - [x] 5.2 Implementar `chunker.ts`
    - Estimar tokens como `ceil(chars / 3)`, fragmentar con solapamiento y garantizar progreso en cada iteración
    - _Requirements: 5.4_
  - [x] 5.3 Escribir prueba basada en propiedades para cobertura del fragmentado
    - **Property 5: Cobertura del fragmentado**
    - **Validates: Requirements 5.6**
  - [x] 5.4 Escribir prueba basada en propiedades para terminación del fragmentado
    - **Property 6: Terminación del fragmentado**
    - **Validates: Requirements 5.4**

- [x] 6. Resumen con Amazon Bedrock
  - [x] 6.1 Implementar `summarizer.ts` (map-reduce)
    - Puerto `LlmClient`, ruta de una sola pasada frente a map-reduce según el umbral, concurrencia limitada en la fase map, orden preservado de los fragmentos
    - Prompts en español con la transcripción delimitada como datos y control de plazo con margen de seguridad que aborta sin escritura parcial
    - _Requirements: 5.1, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.10_
  - [x] 6.2 Implementar el adaptador Bedrock Converse
    - Usar el perfil `us.` configurado, reintentos con backoff ante limitación de tasa y traducción a errores tipados
    - _Requirements: 5.1, 5.2, 5.9_
  - [x] 6.3 Escribir pruebas unitarias del resumidor
    - Una sola pasada frente a map-reduce, orden de notas, propagación de errores, plazo agotado con `Deadline` falso, delimitación de la transcripción en el prompt
    - _Requirements: 5.3, 5.4, 5.6, 5.8, 5.9, 5.10_
  - [x] 6.4 Escribir prueba basada en propiedades para acotación de concurrencia
    - **Property 7: Acotación de concurrencia**
    - Con un `LlmClient` falso que mide la concurrencia máxima
    - **Validates: Requirements 5.5**

- [x] 7. Lambda `SummarizeTranscript`
  - [x] 7.1 Implementar el formateador Markdown y la escritura idempotente
    - Documento con metadatos de origen, título, resumen ejecutivo, temas, datos y cifras, decisiones, preguntas y respuestas, y puntos pendientes
    - `writeIfAbsent` con `IfNoneMatch: '*'` que trata `412` como éxito sin sobrescribir
    - _Requirements: 2.4, 2.5, 6.1, 6.2, 6.3, 6.5_
  - [x] 7.2 Implementar servicio y handler
    - Leer la transcripción del bucket intermedio, resumir y guardar; fallar sin generar resumen cuando la transcripción no tiene palabras; no escribir resultados parciales
    - _Requirements: 4.7, 4.9, 5.8, 6.3_
  - [x] 7.3 Escribir pruebas unitarias
    - `writeIfAbsent` con `412`, estructura del Markdown, transcripción vacía, plazo agotado sin objeto en el destino
    - _Requirements: 2.4, 2.5, 4.9, 5.8, 6.1, 6.5_

- [x] 8. Lambda `CheckQueueDrained`
  - [x] 8.1 Implementar el servicio y `completion-report.ts`
    - Registro idempotente del resultado, regla `isBatchComplete` (sin `PENDING`, cola vacía en visibles, en vuelo y demorados, y periodo de reposo cumplido) y reporte solo con identificador, conteos y marcas de tiempo
    - Publicar un único mensaje en SNS solo desde la invocación que gana el cierre condicional y revertir el estado si `Publish` falla
    - _Requirements: 7.2, 7.3, 7.6, 7.7, 9.1, 9.2, 9.3, 9.5, 12.4_
  - [x] 8.2 Implementar el handler con los modos `VIDEO_RESULT` y `BATCH_CHECK`
    - `recheckAfterSeconds` cuando falta reposo, límite de 6 verificaciones diferidas, reprogramación en `BATCH_CHECK`, sin reprogramar ni cerrar si hay `PENDING`, métrica `BatchCheckExhausted` y métrica `PendingWork`
    - _Requirements: 7.1, 7.4, 7.5, 8.4, 8.5, 8.6, 8.7, 13.2_
  - [x] 8.3 Escribir pruebas unitarias
    - Límites de reposo (599 s no cierra, 600 s cierra), cierre único con dos llamadas concurrentes simuladas, reversión si `Publish` falla, lote todo `SKIPPED` o `REJECTED`, lote `CLOSED` sin acción, entrega duplicada sin segundo correo, contenido del reporte sin datos sensibles
    - _Requirements: 7.3, 7.4, 7.5, 7.7, 8.4, 8.5, 8.6, 8.7, 9.3, 9.4, 9.5, 12.4_
  - [x] 8.4 Escribir prueba basada en propiedades para notificación única
    - **Property 13: Notificación de finalización única**
    - Con secuencias aleatorias e intercaladas de invocaciones `VIDEO_RESULT` y `BATCH_CHECK`, con duplicados
    - **Validates: Requirements 9.1, 9.4**
  - [x] 8.5 Escribir prueba basada en propiedades para reporte consistente
    - **Property 14: Reporte consistente**
    - **Validates: Requirements 9.2, 9.3**
  - [x] 8.6 Escribir prueba basada en propiedades para cierre de todo lote
    - **Property 17: Todo lote termina con correo**
    - Con lotes aleatorios solo `SKIPPED` o `REJECTED` y un reloj falso que avanza por los `BATCH_CHECK`
    - **Validates: Requirements 8.1, 8.6, 9.1**

- [x] 9. Checkpoint - Lógica de las Lambdas
  - Ejecutar todas las pruebas unitarias y de propiedades y el análisis estático; consultar al usuario si surgen dudas.

- [x] 10. Infraestructura con AWS CDK
  - [x] 10.1 Crear la CMK y los buckets S3
    - CMK con rotación anual y `RETAIN`; buckets `source` y `summaries` (versionado, `RETAIN`) y `transcripts` (retención de 30 días, `DESTROY`), con cifrado KMS, bloqueo de acceso público y `enforceSSL`
    - _Requirements: 11.1, 11.2, 6.4, 14.4, 19.1_
  - [x] 10.2 Crear colas, tabla de estado y notificaciones con alarmas
    - Cola de trabajo con `redrivePolicy`, `workDlq` y `validatorDlq` cifradas con la CMK; tabla `batch-state` on-demand, cifrada y con TTL
    - Topic SNS cifrado con suscripción de correo tomada del contexto (falla el `synth` si falta); alarmas sobre ambas DLQ y sobre `BatchCheckExhausted` notificando al topic; retención de logs
    - _Requirements: 3.3, 3.4, 3.7, 9.6, 10.1, 10.2, 10.3, 10.4, 11.1, 13.3, 13.4_
  - [x] 10.3 Implementar el generador de políticas IAM de Bedrock con sus pruebas unitarias
    - ARN del perfil más un ARN del modelo por región de `bedrock.destinationRegions`, condición `bedrock:InferenceProfileArn`, sin duplicados y sin comodines
    - _Requirements: 11.3, 11.4, 19.3, 19.4_
  - [x] 10.4 Crear las funciones Lambda con `NodejsFunction`
    - Roles de mínimo privilegio por función, variables de entorno desde la configuración, timeouts, reintentos asíncronos y destino de fallos hacia `validatorDlq`
    - _Requirements: 14.2, 11.3, 3.4, 5.2, 7.8, 13.3_
  - [x] 10.5 Definir la máquina de estados Standard
    - Transcribe por integración SDK con `LanguageCode` configurado, sin `IdentifyLanguage` ni `ShowSpeakerLabels` y con tolerancia a `ConflictException`
    - Sondeo con máximo de intentos, `SummarizeTranscript`, `RecordFailure` hacia `workDlq` con el cuerpo original y el error, `CheckQueueDrained` en éxito y en fallo, espera de reposo con rechequeos, timeout global de 3 horas y registros sin datos de entrada ni salida
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 3.5, 7.1, 12.3, 13.3_
  - [x] 10.6 Conectar la cola con la máquina de estados mediante EventBridge Pipes
    - `CfnPipe` con `batchSize` 1, invocación `FIRE_AND_FORGET` y `InputTemplate` que entrega el cuerpo del mensaje ya como JSON
    - _Requirements: 4.1, 3.3_
  - [x] 10.7 Crear el grupo de schedules y el rol de EventBridge Scheduler
    - Grupo `video-summarizer-batch-close`; rol que solo puede invocar `CheckQueueDrained` y enviar fallos a `validatorDlq`; `iam:PassRole` con condición `iam:PassedToService`
    - _Requirements: 8.1, 8.4, 11.5, 3.4_
  - [x] 10.8 Componer el stack y la aplicación
    - `video-summarizer-stack.ts` único sin stages ni sufijos, notificaciones del bucket de origen hacia `ValidateAndEnqueue` y política de retención `RETAIN` o `DESTROY` según corresponda
    - _Requirements: 14.1, 14.3, 14.4, 19.1, 19.2, 9.6, 9.7_

- [x] 11. Pruebas y análisis de la infraestructura
  - [x] 11.1 Escribir aserciones con `Template.fromStack`
    - Cifrado KMS y bloqueo público en los tres buckets, `enforceSSL`, DLQs con `redrivePolicy`, ausencia de `*` en acciones IAM, `bedrock:InvokeModel` acotado y sin `InvokeModelWithResponseStream`, grupo de schedules y rol del Scheduler, `QUIET_PERIOD_SECONDS = 600`, alarmas, `LanguageCode` sin `ShowSpeakerLabels`, región `us-east-1` y `RETAIN` en `source`, `summaries` y la CMK
    - _Requirements: 3.3, 3.7, 4.2, 4.3, 10.1, 10.2, 11.1, 11.2, 11.3, 11.4, 11.5, 13.3, 14.4, 19.1, 19.4_
  - [x] 11.2 Integrar `cdk-nag` y `cfn-lint`
    - `AwsSolutionsChecks` en `cdk synth` con supresiones justificadas por escrito y `cfn-lint` sobre la plantilla sintetizada
    - _Requirements: 14.1, 11.3_

- [x] 12. Despliegue con GitHub Actions y OIDC
  - [x] 12.1 Crear `bootstrap/github-oidc-stack.ts`
    - Proveedor OIDC y rol de despliegue asumible solo desde el repositorio y el entorno configurados, con permisos limitados a los roles de bootstrap de CDK; sin credenciales de larga duración
    - _Requirements: 15.1, 15.2_
  - [x] 12.2 Crear `.github/workflows/ci.yml`
    - En pull requests: instalar, lint, pruebas, `cdk synth`, `cdk-nag` y `cfn-lint`, sin credenciales de AWS
    - _Requirements: 15.3_
  - [x] 12.3 Crear `.github/workflows/deploy.yml`
    - En push a `main` y `workflow_dispatch`: asumir el rol por OIDC con `aws-region: us-east-1` y ejecutar `cdk deploy`, pasando `NOTIFICATION_EMAIL` desde un secreto del repositorio
    - _Requirements: 15.1, 15.2, 15.4, 15.5_

- [x] 13. Checkpoint - Infraestructura sintetizable
  - Verificar que `cdk synth`, las pruebas de infraestructura, `cdk-nag` y `cfn-lint` pasan; consultar al usuario si surgen dudas.

- [x] 14. Documentación
  - [x] 14.1 Crear `docs/ARCHITECTURE.md`
    - Componentes, flujo de datos, decisiones de diseño y diagramas Mermaid (componentes, secuencia, máquina de estados y datos)
    - _Requirements: 17.1_
  - [x] 14.2 Crear `docs/OPERATIONS.md`
    - Despliegue, variables de configuración (solo nombres), confirmación de la suscripción SNS, redrive de DLQ incluyendo borrar el job de Transcribe fallido con `delete-transcription-job` antes del redrive, cierre manual de un lote atascado y revisión de regiones de destino del perfil `us.`
    - Lista de verificación de la prueba de integración manual: MP4 corto en español, correo único de finalización, re-subida omitida, lote totalmente omitido o rechazado, `es-US` aceptado por Transcribe y política mínima de Bedrock
    - _Requirements: 17.2_
  - [x] 14.3 Crear `docs/MESSAGES.md`
    - Contrato del mensaje de la cola de trabajo y estructura del resumen Markdown
    - _Requirements: 17.3_
  - [x] 14.4 Crear `docs/COSTS.md`
    - Estimación mensual para 20 videos de 60 minutos y 150 MB con desglose por servicio, dos escenarios de modelo, supuestos y salvedades; repetir el cálculo con el MCP de precios sobre el proyecto CDK sintetizado
    - _Requirements: 16.1, 16.2, 16.3, 16.4_
  - [x] 14.5 Actualizar `README.md` y completar TSDoc
    - Enlaces a la documentación y comentarios TSDoc en funciones, clases y módulos públicos
    - _Requirements: 17.1, 17.4_

- [ ] 15. Evaluación de modelos (T-EVAL, diferida)
  - [x] 15.1 Adaptar `scripts/evaluate-models.ts` para reutilizar el código de producción
    - Sustituir las copias de parseo, fragmentación y prompts por `transcript-parser`, `chunker` y `summarizer`, y agregar pruebas unitarias del adaptador y del cálculo de costo
    - _Requirements: 18.1, 18.2_
  - [~] 15.2 Ejecutar la evaluación y registrar el resultado
    - Preparar la lista de hechos antes de revisar los resúmenes, ejecutar la comparación con 1 o 2 seminarios reales, documentar el resultado en `docs/MODEL-EVALUATION.md` sin contenido real y decidir si se mantiene Haiku o se cambia el ID por contexto de CDK
    - _Requirements: 18.3, 18.4, 18.5, 18.6, 18.7_

- [x] 16. Checkpoint final
  - Ejecutar la suite completa, `cdk synth` y los análisis de CI; consultar al usuario si surgen dudas.

## Notes

- Las tareas con `*` son opcionales. Las pruebas basadas en propiedades usan `fast-check` con al menos 100 iteraciones y cubren las propiedades 4, 5, 6, 7, 12, 13, 14, 17 y 18 del diseño. Las demás se validan con pruebas unitarias, aserciones de CDK o la prueba de integración manual.
- Haiku 4.5 queda fijo por ahora. La tarea 15 no bloquea el desarrollo ni el despliegue y se ejecuta cuando el usuario decida evaluar modelos.
- Las verificaciones de supuestos del diseño (forma del `InputTemplate` del Pipe, permisos de Transcribe con el rol del state machine, condición `bedrock:InferenceProfileArn` y regiones de destino del perfil `us.`) se comprueban en la prueba de integración manual de la tarea 14.2.
- Antes del primer despliegue hay que ejecutar una sola vez `cdk bootstrap`, desplegar `bootstrap/github-oidc-stack.ts`, habilitar el acceso al modelo en Bedrock y confirmar la suscripción de correo de SNS.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3"] },
    { "id": 2, "tasks": ["2.1", "2.3", "3.1", "3.2", "5.1", "5.2", "6.2", "10.1", "12.1"] },
    { "id": 3, "tasks": ["2.2", "2.4", "3.3", "3.4", "5.3", "5.4", "6.1", "10.2", "10.3", "12.2"] },
    { "id": 4, "tasks": ["4.1", "6.3", "6.4", "7.1", "8.1"] },
    { "id": 5, "tasks": ["4.2", "4.4", "7.2", "8.2"] },
    { "id": 6, "tasks": ["4.3", "7.3", "8.3", "8.4", "8.5", "8.6", "10.4"] },
    { "id": 7, "tasks": ["9", "10.5", "10.7"] },
    { "id": 8, "tasks": ["10.6", "15.1"] },
    { "id": 9, "tasks": ["10.8", "15.2"] },
    { "id": 10, "tasks": ["11.1", "11.2", "12.3"] },
    { "id": 11, "tasks": ["13", "14.1", "14.2", "14.3", "14.4", "14.5"] },
    { "id": 12, "tasks": ["16"] }
  ]
}
```

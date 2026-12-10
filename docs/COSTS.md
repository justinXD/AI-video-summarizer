# Estimación de costos

Estimación mensual del sistema para un **lote de referencia de 20 videos de 60 minutos y 150 MB cada uno**, en `us-east-1`, a precios bajo demanda y sin capa gratuita de la cuenta. Cubre Requirement 16.

## Contenido

- [Resumen](#resumen)
- [Fuente y fecha de los precios](#fuente-y-fecha-de-los-precios)
- [Supuestos de volumen](#supuestos-de-volumen)
- [Parámetros de configuración que afectan el costo](#parámetros-de-configuración-que-afectan-el-costo)
- [Desglose por servicio](#desglose-por-servicio)
- [Escenarios de modelo de Bedrock](#escenarios-de-modelo-de-bedrock)
- [Resultado mensual](#resultado-mensual)
- [Sensibilidad](#sensibilidad)
- [Verificación con el MCP sobre el proyecto CDK](#verificación-con-el-mcp-sobre-el-proyecto-cdk)
- [Salvedades](#salvedades)
- [Cómo recalcular](#cómo-recalcular)

## Resumen

| Escenario | Modelos de Bedrock | Total mensual (lote de 20 videos) | Por video |
|---|---|---|---|
| **A (por defecto)** | Claude Haiku 4.5 en map y reduce | **≈ $11.2** | ≈ $0.56 |
| **B (mayor costo y capacidad)** | Claude Sonnet 4.6 en map y reduce | **≈ $13.8** | ≈ $0.69 |

Amazon Transcribe es el mayor componente (≈ $7.20, 64 % del escenario A). Cambiar de Haiku 4.5 a Sonnet 4.6 suma ≈ $2.60 por lote.

## Fuente y fecha de los precios

- **Fuente**: servidor MCP `awslabs.aws-pricing-mcp-server` (API AWS Price List), herramientas `get_pricing` y `analyze_cdk_project`.
- **Fecha de consulta**: 2026-12-07. Versiones de lista de precios devueltas: entre 2026-11-21 y 2026-12-03, con fecha efectiva 2026-11-01.
- **Precios no obtenidos del MCP** (marcados "público" en las tablas): el MCP no devolvió filas para el envío de correo de SNS ni para SQS. Se usan los precios públicos documentados por AWS y deben verificarse en la [calculadora de precios de AWS](https://calculator.aws/).

## Supuestos de volumen

| Variable | Valor | Origen |
|---|---|---|
| Videos por mes | 20 de 60 min y 150 MB (un solo lote al mes) | Requirement 16.1 |
| Audio total | 20 × 60 min = 1 200 min = 72 000 s | Cálculo |
| Almacenamiento del origen | 20 × 150 MB = 3 GB (se retiene, `RETAIN`) | Cálculo |
| Tokens de transcripción por video | ≈ 16 000 | Diseño (≈ 9 000 palabras, español con marcas de tiempo) |
| Ruta de resumen | map-reduce, porque 16 000 > `singlePassMaxTokens` (6 000) | `lib/config.ts` |
| Fragmentos por video | 4 (objetivo 5 000 tokens, solape 400) | `SUMMARIZER_DEFAULTS` en `summarizer.ts` |
| Tokens de entrada por video | ≈ 24 000 (map ≈ 19 200 con solape y prompts; reduce ≈ 5 300 con las notas) | Cálculo |
| Tokens de salida por video | ≈ 7 000 (4 notas de ≈ 1 200 más resumen final de ≈ 2 200; topes 4 000 y 16 000; los prompts piden ≤ ~3 000 palabras) | Supuesto |
| Tokens por lote | 480 K de entrada y 140 K de salida | 20 × 24 K y 20 × 7 K |
| Duración de `SummarizeTranscript` | 300 s con 1 024 MB (arm64) | Diseño D3 |
| Invocaciones de `ValidateAndEnqueue` | 20 de ≈ 2 s con 256 MB | Supuesto |
| Invocaciones de `CheckQueueDrained` | ≈ 60 de ≈ 1 s con 256 MB (resultados, rechequeos, cierres) | Supuesto |
| Transiciones de Step Functions | ≈ 50 por ejecución, 1 000 por lote (sondeo de Transcribe cada 60 s) | `TRANSCRIBE_POLL_INTERVAL_SECONDS` |
| DynamoDB | ≈ 200 escrituras y ≈ 100 lecturas por lote | Supuesto |
| Correos SNS | 1 de finalización (más avisos de DLQ si hay fallas) | Diseño |
| Logs | ≈ 50 MB por mes | Supuesto |

## Parámetros de configuración que afectan el costo

Valores de `CONFIG_DEFAULTS` en `lib/config.ts` y constantes de `lib/constructs`:

| Parámetro | Valor | Efecto en el costo |
|---|---|---|
| `mapModelId` y `reduceModelId` | `us.anthropic.claude-haiku-4-5-20251001-v1:0` | Define el escenario. El prefijo `us.` es un perfil entre regiones y se factura con la tarifa **Regional CRIS** (≈ 10 % sobre la tarifa global) |
| `singlePassMaxTokens` | 6 000 | Una transcripción de 16 K tokens siempre usa map-reduce |
| `mapMaxOutputTokens` / `reduceMaxOutputTokens` | 4 000 / 16 000 | Tope de salida por llamada. Máximo teórico por video: 4 × 4 000 + 16 000 = 32 000 tokens, o 640 K por lote de 20. Con Haiku 4.5 ($5.50 por M) son $3.52 frente a $0.77 del supuesto de 140 K: Bedrock llegaría como máximo a ≈ $4.05 en vez de $1.30 (Sonnet 4.6: ≈ $10.56). El uso real queda cerca del supuesto porque el prompt limita el resumen a ~3 000 palabras |
| `mapConcurrency` | 3 | No cambia el costo, solo la duración |
| `quietPeriodSeconds` / `maxRechecks` | 600 s / 6 | Cada rechequeo agrega transiciones de Step Functions y un schedule; costo despreciable |
| `transcribe.languageCode` | `es-US` | Tarifa de transcripción por lotes estándar, sin identificación de hablantes ni redacción |
| Memoria y plazo de `SummarizeTranscript` | 1 024 MB, 900 s, arm64 | Cómputo de Lambda |
| `LOG_RETENTION` | 1 mes | Almacenamiento de logs |
| `TRANSCRIPT_RETENTION_DAYS` | 30 | Los JSON de transcripción expiran; almacenamiento despreciable |
| Alarmas | 3 (`workDlq`, `validatorDlq`, `BatchCheckExhausted`) | $0.10 cada una |

## Desglose por servicio

Precios unitarios obtenidos con el MCP salvo los marcados "público".

| Servicio | Precio unitario (us-east-1) | Cálculo del lote | Costo |
|---|---|---|---|
| Amazon Transcribe (`USE1-TranscribeAudio`, por lotes) | $0.0001 por segundo | 72 000 s × $0.0001 | **$7.20** |
| AWS Lambda (arm64, nivel 1) | $0.0000133334 por GB-s; $0.0000002 por solicitud | `SummarizeTranscript`: 20 × 300 s × 1 GB = 6 000 GB-s = $0.0800; resto ≈ 25 GB-s ≈ $0.0003; ≈ 120 solicitudes ≈ $0.00002 | **$0.08** |
| AWS Step Functions (Standard) | $0.000025 por transición | 1 000 transiciones | **$0.03** |
| Amazon S3 | $0.023 por GB-mes (primeros 50 TB); $0.005 por 1 000 PUT; $0.004 por 10 000 GET | 3 GB × $0.023 = $0.069; ≈ 60 PUT y ≈ 300 GET < $0.001 | **$0.07** |
| AWS KMS | $1 por clave y mes; $0.03 por 10 000 solicitudes | 1 CMK = $1.00; ≈ 2 000 solicitudes ≈ $0.006 | **$1.01** |
| Amazon DynamoDB (bajo demanda) | $0.625 por millón de escrituras; $0.125 por millón de lecturas | 200 escrituras + 100 lecturas | **< $0.01** |
| Amazon SNS | Primer millón de solicitudes gratis; correo: primeros 1 000 gratis (público) | 1 a pocos correos | **$0.00** |
| EventBridge Scheduler | Primeros 14 millones de invocaciones gratis; luego $1 por millón | Unos pocos schedules por lote | **$0.00** |
| EventBridge Pipes | $0.40 por millón de solicitudes | ≈ 20 solicitudes | **< $0.01** |
| Amazon CloudWatch | Alarma estándar $0.10 por mes; métrica personalizada $0.30 por mes (primeras 10 000); ingesta de logs $0.50 por GB; almacenamiento de logs $0.03 por GB-mes | 3 alarmas = $0.30; 4 métricas EMF = $1.20 (cota superior); ≈ 0.05 GB de logs ≈ $0.03 | **$1.53** |
| Amazon SQS | Gratis hasta 1 millón de solicitudes al mes (público) | 20 mensajes más sondeo del Pipe | **≈ $0.00** (ver salvedades) |
| **Total sin Bedrock** | | | **≈ $9.91** |

## Escenarios de modelo de Bedrock

Con el perfil `us.` la tarifa aplicable es la **Regional CRIS** (`USE1-MP:…InputTokenCount-Units` y `…OutputTokenCount-Units`). La tarifa global se muestra solo como referencia.

| Modelo | Entrada (por 1 M) | Salida (por 1 M) | Cálculo (0.48 M entrada, 0.14 M salida) | Costo |
|---|---|---|---|---|
| **A. Claude Haiku 4.5** (por defecto) | $1.10 | $5.50 | 0.48 × 1.10 + 0.14 × 5.50 = 0.528 + 0.770 | **$1.30** |
| **B. Claude Sonnet 4.6** (mayor costo y capacidad) | $3.30 | $16.50 | 0.48 × 3.30 + 0.14 × 16.50 = 1.584 + 2.310 | **$3.89** |
| Referencia: Haiku 4.5, tarifa global | $1.00 | $5.00 | 0.480 + 0.700 | $1.18 |
| Referencia: Sonnet 4.6, tarifa global | $3.00 | $15.00 | 1.440 + 2.100 | $3.54 |

Sonnet 4.6 cuesta 3 veces más que Haiku 4.5 y suele conservar más matices y cifras en la consolidación. Para usarlo basta cambiar `mapModelId` y `reduceModelId` (o solo `reduceModelId`) por contexto de CDK; no requiere cambios de código. Los perfiles `global.` están prohibidos por el Requirement 19, así que no hay escenario con tarifa global.

**Escenario intermedio** (Haiku 4.5 en map, Sonnet 4.6 en reduce): Bedrock ≈ $2.03, total ≈ $11.9.

## Resultado mensual

| Concepto | Escenario A: Haiku 4.5 | Escenario B: Sonnet 4.6 |
|---|---|---|
| Amazon Transcribe | $7.20 | $7.20 |
| Amazon Bedrock | $1.30 | $3.89 |
| AWS Lambda | $0.08 | $0.08 |
| AWS Step Functions | $0.03 | $0.03 |
| Amazon S3 | $0.07 | $0.07 |
| AWS KMS | $1.01 | $1.01 |
| Amazon DynamoDB | < $0.01 | < $0.01 |
| Amazon SNS | $0.00 | $0.00 |
| EventBridge Scheduler y Pipes | < $0.01 | < $0.01 |
| Amazon CloudWatch (logs, métricas, alarmas) | $1.53 | $1.53 |
| **Total** | **≈ $11.2** | **≈ $13.8** |

Costo fijo mensual (KMS y CloudWatch): ≈ $2.54. Costo variable por video: ≈ $0.43 (escenario A) y ≈ $0.56 (escenario B).

## Sensibilidad

| Variación | Escenario A | Escenario B |
|---|---|---|
| Base | ≈ $11.2 | ≈ $13.8 |
| Transcripciones del doble de tamaño (≈ 32 K tokens por video; Bedrock se duplica) | ≈ $12.5 | ≈ $17.7 |
| Transcribe a $0.024 por minuto (tarifa pública histórica; Transcribe = $28.80) | ≈ $32.8 | ≈ $35.4 |
| Un lote adicional al mes (lineal en Transcribe, Bedrock, Lambda, Step Functions y S3; los costos fijos no se repiten) | ≈ $19.9 | ≈ $25.1 |

## Verificación con el MCP sobre el proyecto CDK

Se ejecutó `analyze_cdk_project` sobre la raíz del repositorio el 2026-12-07. La herramienta devuelve solo los nombres de servicios detectados, sin cantidades ni configuraciones, así que no calcula costos por sí sola. El cálculo de este documento se repitió con `get_pricing` para cada servicio.

| Servicio detectado | Resultado de la verificación |
|---|---|
| `lambda`, `stepfunctions`, `s3`, `kms`, `dynamodb`, `sns`, `sns_subscriptions`, `sqs`, `scheduler`, `pipes`, `cloudwatch`, `logs`, `iam` | Coinciden con los componentes del stack. Todos están cubiertos arriba; IAM no tiene costo |
| `cloudtrail`, `secretsmanager`, `apigateway`, `codecommit`, `bedrockagentcore` | Falsos positivos: ninguno se crea en `lib/`, `bin/`, `bootstrap/` ni `src/` (solo aparece una mención a CloudTrail en un comentario de `lib/nag-suppressions.ts`). No suman costo |
| Amazon Transcribe y Amazon Bedrock | No se detectan como construcciones CDK porque se usan por integración SDK de Step Functions y por llamadas desde Lambda; el costo se calcula igualmente |

Diferencias respecto de la estimación previa del diseño (≈ $9.8 y ≈ $12.2):

- **Bedrock** sube de $1.18 a $1.30 (A) y de $3.54 a $3.89 (B), porque el perfil `us.` se factura con la tarifa Regional CRIS y no con la global.
- **DynamoDB**: las tarifas vigentes ($0.625 y $0.125 por millón) son la mitad de las del diseño; el impacto es nulo.
- **CloudWatch** sube de ≈ $0.25 a ≈ $1.53, porque el stack tiene 3 alarmas y el código emite 4 métricas personalizadas EMF (`Skipped`, `Rejected`, `PendingWork`, `BatchCheckExhausted`) a $0.30 cada una, que el diseño no contabilizaba.
- **Lambda** baja de $0.10 a $0.08 porque las funciones usan arm64.

## Salvedades

1. **Tarifa de Transcribe**: el MCP devolvió $0.0001 por segundo ($0.006 por minuto) sin niveles por volumen. Verificar con la calculadora de AWS y con la primera factura. Con la tarifa pública histórica de $0.024 por minuto, Transcribe cuesta $28.80 y el total del escenario A sube a ≈ $32.8.
2. **Tokens estimados**: las cifras de tokens son estimaciones del diseño. Los tokens reales por ejecución quedan en el log `SummarizeTranscript` (`bedrockInputTokens`, `bedrockOutputTokens`, `chunkCount`); conviene reemplazar los supuestos con esos valores tras las primeras corridas.
3. **Métricas personalizadas de CloudWatch**: se cuentan 4 métricas como cota superior. Si se emiten con dimensiones distintas por lote, cada combinación cuenta como una métrica y el costo sube.
4. **KMS con rotación**: la CMK tiene rotación anual. Tras cada rotación, AWS factura $1 adicional por mes por cada versión de la clave. No afecta el primer año.
5. **SQS y EventBridge Pipes**: el sondeo continuo del Pipe sobre la cola puede generar solicitudes SQS aunque no haya trabajo. No se midió; si superan el millón mensual gratuito, el costo es de centavos por millón adicional. Revisar `NumberOfEmptyReceives` y Cost Explorer.
6. **Recargo Regional CRIS** ya incluido (≈ 10 % sobre la tarifa global). Si AWS cambia los precios de los perfiles `us.`, recalcular.
7. **Reintentos**: un reintento de Step Functions sobre `SummarizeTranscript` repite las llamadas a Bedrock de ese video y suma su costo. Un video fallido que se reprocesa por redrive de la DLQ repite además Transcribe.
8. **Retención**: `source` y `summaries` se retienen (`RETAIN`). El almacenamiento de los videos crece 3 GB por lote (≈ $0.07 por mes por cada lote acumulado). Con un lote mensual, tras 12 meses se retienen 36 GB (≈ $0.83 por mes).
9. **No incluido**: capa gratuita de la cuenta, transferencia de datos hacia Internet, soporte de AWS, CloudTrail, consultas de la consola, el costo único de evaluar modelos (`docs/MODEL-EVALUATION.md`), ni el stack de bootstrap de GitHub OIDC (sin costo).
10. **Impuestos y cargos regionales** no están incluidos.

## Cómo recalcular

1. Ejecutar `analyze_cdk_project` con la ruta del proyecto para confirmar los servicios desplegados.
2. Consultar `get_pricing` con los códigos de servicio `transcribe`, `AmazonBedrockFoundationModels` (modelo y `inferenceType` de entrada y salida; usar las filas "Regional"), `AWSLambda`, `AmazonStates`, `AmazonS3`, `awskms`, `AmazonDynamoDB`, `AmazonSNS`, `AWSEvents` (Scheduler y Pipes) y `AmazonCloudWatch`, en `us-east-1`.
3. Sustituir los tokens por los del log `SummarizeTranscript` y repetir las multiplicaciones de las tablas anteriores.

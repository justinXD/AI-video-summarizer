# AI-video-summarizer

Flujo serverless en AWS que resume seminarios en video (MP4) a Markdown. Al subir un MP4 a S3, el flujo valida el archivo, lo transcribe con Amazon Transcribe, genera el resumen con un modelo de Amazon Bedrock (Messages API de Anthropic, InvokeModel en bedrock-runtime; ver `docs/ARCHITECTURE.md`) y guarda el Markdown en S3. Al terminar un lote envía un correo de resumen por SNS. La infraestructura se define con AWS CDK (TypeScript) en un único stack, `VideoSummarizerStack`, en `us-east-1`.

## Documentación

| Documento | Contenido |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Arquitectura, componentes, diagramas y flujo de datos |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Despliegue, configuración, alarmas, redrive de DLQ y cierre manual de lotes |
| [docs/MESSAGES.md](docs/MESSAGES.md) | Contrato de los mensajes entre componentes |
| [docs/COSTS.md](docs/COSTS.md) | Estimación mensual de costos y supuestos |
| [docs/MODEL-EVALUATION.md](docs/MODEL-EVALUATION.md) | Evaluación y selección del modelo de resumen |
| [docs/LAMBDAS-CONSTRUCT.md](docs/LAMBDAS-CONSTRUCT.md) | Notas de la construcción de las funciones Lambda |

## Requisitos

- Node.js 24 o superior (CI usa 24; las Lambdas usan `nodejs24.x`).
- Python 3.12 y `cfn-lint` solo para `npm run lint:cfn`.

## Comandos

```sh
npm ci                  # instalar dependencias
npm test                # pruebas (vitest)
npm run build           # verificación de tipos (tsc --noEmit)
npm run check:lambda-ts # importa cada Lambda con el type stripping real de Node 24
npm run lint            # eslint
npm run format:check    # prettier --check (npm run format aplica los cambios)
npx cdk synth           # sintetizar (no requiere el correo)
npm run lint:cfn        # cfn-lint sobre cdk.out
```

Todos los parámetros tienen valor por defecto. El correo de notificación no es un parámetro: se guarda a mano en un secreto de AWS Secrets Manager (`video-summarizer/notification-email` por defecto, formato Clave-valor con la clave `email`) y la plantilla solo contiene una referencia dinámica a esa clave. Los parámetros y sus valores por defecto están en `lib/config.ts` y en [docs/OPERATIONS.md](docs/OPERATIONS.md). El synth aplica cdk-nag y falla si hay hallazgos sin suprimir.

## Lambdas en TypeScript sin transpilar
Las Lambdas usan `nodejs24.x` y se despliegan como código TypeScript tal cual, sin bundling: Node 24 elimina los tipos al importar los `.ts`. El paquete incluye `package.json` con `{"type":"module"}` y un shim `index.mjs` generado por función (no versionado). Por eso el código de `src/` y `lib/config.ts` solo puede usar sintaxis borrable (sin `enum`, `namespace` ni *parameter properties*; imports relativos con extensión `.ts`; `import type` para tipos). AWS documenta oficialmente la transpilación; el type stripping en Lambda es un comportamiento de Node, no una característica anunciada del servicio. `nodejs26.x` es el siguiente paso. Detalles en [docs/LAMBDAS-CONSTRUCT.md](docs/LAMBDAS-CONSTRUCT.md).
## Despliegue

El despliegue se hace con GitHub Actions (`.github/workflows/deploy.yml`), en push a `main` o manualmente. El workflow asume un rol por OIDC, sin credenciales de larga duración, y ejecuta lint, tipos y pruebas antes de `cdk deploy`. Requiere:

- Variable de repositorio `AWS_DEPLOY_ROLE_ARN`: ARN del rol creado por `bootstrap/github-oidc-stack.ts`.
- Secreto de AWS Secrets Manager `video-summarizer/notification-email` (modo **Clave-valor**: clave `email`, valor tu correo; no usar la pestaña de texto no cifrado), creado a mano en `us-east-1` antes del primer despliegue; no pasa por GitHub. Ver [docs/OPERATIONS.md](docs/OPERATIONS.md).
- GitHub Environment `deploy`.

El rol OIDC se crea una sola vez con un administrador; ver [docs/OPERATIONS.md](docs/OPERATIONS.md). Los pull requests se validan con `.github/workflows/ci.yml`, que no usa credenciales de AWS. Tras el primer despliegue hay que confirmar la suscripción SNS desde el correo recibido.

## Estructura

- `bin/`, `lib/`: app y construcciones de CDK.
- `bootstrap/`: stack del rol OIDC de GitHub Actions.
- `src/lambdas/`: funciones Lambda (`validate-and-enqueue`, `summarize-transcript`, `check-queue-drained`).
- `src/shared/`: código compartido (errores, logger, métricas, estado de lotes).
- `scripts/`: evaluación de modelos.

Este repositorio no contiene secretos, cuentas ni correos reales.

## Licencia

MIT. Ver [LICENSE](LICENSE).

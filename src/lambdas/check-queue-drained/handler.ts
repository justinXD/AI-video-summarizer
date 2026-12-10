/**
 * Punto de entrada de la Lambda `CheckQueueDrained`: solo composición. Lee la
 * configuración del entorno, crea los adaptadores AWS una vez por entorno de
 * ejecución y delega en {@link checkQueueDrained}. Sin lógica de negocio.
 */
import {
  getDynamoDocumentClient,
  getSchedulerClient,
  getSnsClient,
  getSqsClient,
} from "../../shared/aws-clients.ts";
import { EventBridgeBatchCloseScheduler } from "../../shared/batch-close-scheduler.ts";
import { DynamoBatchStateRepository } from "../../shared/batch-state-repository.ts";
import { createLogger, toErrorName, type Logger } from "../../shared/logger.ts";
import { createMetricsEmitter, type MetricsEmitter } from "../../shared/metrics.ts";
import { SnsCompletionNotifier, SqsQueueDepthReader } from "./aws-adapters.ts";
import { parseCheckInput, type CheckOutput } from "./check-input.ts";
import { loadConfig, type CheckQueueDrainedConfig } from "./config.ts";
import { checkQueueDrained, type CheckOrchestratorDeps } from "./orchestrator.ts";
import { CheckQueueDrainedService } from "./service.ts";

const COMPONENT_NAME = "CheckQueueDrained";

/** Crea las dependencias del orquestador a partir de la configuración. */
export function createDeps(
  config: CheckQueueDrainedConfig,
  logger: Logger,
  metrics: MetricsEmitter,
): CheckOrchestratorDeps {
  const service = new CheckQueueDrainedService({
    repository: new DynamoBatchStateRepository({
      client: getDynamoDocumentClient(),
      tableName: config.batchStateTableName,
    }),
    queue: new SqsQueueDepthReader(getSqsClient()),
    notifier: new SnsCompletionNotifier(getSnsClient(), config.notificationTopicArn),
    scheduler: new EventBridgeBatchCloseScheduler(getSchedulerClient(), {
      groupName: config.scheduleGroupName,
      targetArn: config.schedulerTargetArn,
      roleArn: config.schedulerRoleArn,
      deadLetterArn: config.schedulerDeadLetterArn,
      queueUrl: config.workQueueUrl,
      maxRechecks: config.maxRechecks,
    }),
    logger,
    quietPeriodSeconds: config.quietPeriodSeconds,
  });
  return { service, metrics, logger, maxRechecks: config.maxRechecks };
}

interface Runtime {
  readonly config: CheckQueueDrainedConfig;
  readonly deps: CheckOrchestratorDeps;
  readonly logger: Logger;
}

let runtime: Runtime | undefined;

/** Inicialización diferida: un error de configuración se reporta en la invocación. */
function getRuntime(): Runtime {
  if (runtime === undefined) {
    const config = loadConfig(process.env);
    const logger = createLogger(COMPONENT_NAME);
    runtime = { config, logger, deps: createDeps(config, logger, createMetricsEmitter()) };
  }
  return runtime;
}

/**
 * Invocada por Step Functions (`VIDEO_RESULT`) y EventBridge Scheduler (`BATCH_CHECK`).
 *
 * @throws InvalidCheckInputError si el evento no cumple el contrato.
 * @throws Error de AWS si falla una operación; Step Functions y el Scheduler reintentan.
 */
export const handler = async (event: unknown): Promise<CheckOutput> => {
  const { config, deps, logger } = getRuntime();
  try {
    return await checkQueueDrained(parseCheckInput(event, config.maxRechecks), deps);
  } catch (error) {
    logger.error("CheckQueueDrainedFailed", { errorName: toErrorName(error) });
    throw error;
  }
};

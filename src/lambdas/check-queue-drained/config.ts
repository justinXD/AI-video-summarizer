/**
 * Configuración de `CheckQueueDrained` a partir de variables de entorno.
 * Ninguna variable contiene secretos: son identificadores de recursos y límites.
 */
import { ConfigValidationError } from "../../shared/errors.ts";
import { DEFAULT_QUIET_PERIOD_SECONDS } from "./service.ts";

/** Máximo de verificaciones diferidas por lote (Requirement 7.5). */
export const DEFAULT_MAX_RECHECKS = 6;

/** Configuración de la Lambda `check-queue-drained` leída del entorno. */
export interface CheckQueueDrainedConfig {
  readonly batchStateTableName: string;
  readonly notificationTopicArn: string;
  readonly scheduleGroupName: string;
  /** ARN de esta misma Lambda, destino de los `BATCH_CHECK`. */
  readonly schedulerTargetArn: string;
  readonly schedulerRoleArn: string;
  readonly schedulerDeadLetterArn: string;
  readonly workQueueUrl: string;
  readonly quietPeriodSeconds: number;
  readonly maxRechecks: number;
}

const REQUIRED_STRINGS = {
  batchStateTableName: "BATCH_STATE_TABLE_NAME",
  notificationTopicArn: "NOTIFICATION_TOPIC_ARN",
  scheduleGroupName: "SCHEDULE_GROUP_NAME",
  schedulerTargetArn: "SCHEDULER_TARGET_ARN",
  schedulerRoleArn: "SCHEDULER_ROLE_ARN",
  schedulerDeadLetterArn: "SCHEDULER_DLQ_ARN",
  workQueueUrl: "WORK_QUEUE_URL",
} as const;

/**
 * Lee y valida la configuración.
 * @throws ConfigValidationError con la lista de variables ausentes o inválidas.
 */
export function loadConfig(
  env: Readonly<Record<string, string | undefined>>,
): CheckQueueDrainedConfig {
  const issues: string[] = [];
  const strings: Record<string, string> = {};
  for (const [field, variable] of Object.entries(REQUIRED_STRINGS)) {
    const value = env[variable]?.trim();
    if (value === undefined || value === "") issues.push(`${variable} is required`);
    else strings[field] = value;
  }
  const quietPeriodSeconds = readInteger(
    env,
    "QUIET_PERIOD_SECONDS",
    DEFAULT_QUIET_PERIOD_SECONDS,
    1,
    issues,
  );
  const maxRechecks = readInteger(env, "MAX_RECHECKS", DEFAULT_MAX_RECHECKS, 0, issues);
  if (issues.length > 0) throw new ConfigValidationError(issues);

  return {
    batchStateTableName: strings.batchStateTableName!,
    notificationTopicArn: strings.notificationTopicArn!,
    scheduleGroupName: strings.scheduleGroupName!,
    schedulerTargetArn: strings.schedulerTargetArn!,
    schedulerRoleArn: strings.schedulerRoleArn!,
    schedulerDeadLetterArn: strings.schedulerDeadLetterArn!,
    workQueueUrl: strings.workQueueUrl!,
    quietPeriodSeconds,
    maxRechecks,
  };
}

function readInteger(
  env: Readonly<Record<string, string | undefined>>,
  variable: string,
  fallback: number,
  min: number,
  issues: string[],
): number {
  const raw = env[variable];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    issues.push(`${variable} must be an integer >= ${min}`);
    return fallback;
  }
  return value;
}

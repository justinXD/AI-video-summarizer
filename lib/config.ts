/** Resolución y validación de la configuración desde el contexto de CDK. */

import { ConfigValidationError } from "../src/shared/errors.ts";

/**
 * Configuración tipada y validada del despliegue.
 *
 * Los valores llegan del contexto de CDK (`-c clave=valor` o `cdk.json`) como cadenas,
 * números o listas; `resolveConfig` los convierte y valida antes de crear recursos.
 */

/** Perfil de inferencia `us.` de Claude Haiku 4.5 (valor por defecto de ambas fases). */
export const DEFAULT_MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
/** Regiones de destino por defecto del perfil de inferencia. */
export const DEFAULT_DESTINATION_REGIONS: readonly string[] = [
  "us-east-1",
  "us-east-2",
  "us-west-2",
];

const US_PROFILE_PREFIX = "us.";
const GLOBAL_PROFILE_PREFIX = "global.";
const LAMBDA_MAX_TIMEOUT_MS = 900_000;
const MAX_ALLOWED_RECHECKS = 6;
const MIN_OUTPUT_TOKENS = 1_000;
const MAX_OUTPUT_TOKENS = 60_000;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.:_-]{2,199}$/;
const REGION_PATTERN = /^us-[a-z]+-[0-9]$/;
const SECRET_NAME_PATTERN = /^[A-Za-z0-9/_+=.@-]{1,512}$/;
/** Sin ':' porque rompería la sintaxis de la referencia dinámica `{{resolve:secretsmanager:...}}`. */
const SECRET_JSON_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/** Configuración validada del despliegue. */
export interface VideoSummarizerConfig {
  /** Perfil de inferencia (prefijo `us.`) de la fase map. */
  readonly mapModelId: string;
  /** Perfil de inferencia (prefijo `us.`) de la fase reduce y de la ruta de una sola pasada. */
  readonly reduceModelId: string;
  /** Segundos sin actividad antes de poder cerrar un lote. */
  readonly quietPeriodSeconds: number;
  /** Máximo de verificaciones diferidas por lote. */
  readonly maxRechecks: number;
  readonly bedrock: {
    /** Regiones de destino del perfil `us.` autorizadas en la política IAM. */
    readonly destinationRegions: readonly string[];
  };
  readonly transcribe: {
    readonly languageCode: string;
  };
  readonly summarizer: {
    /** Máximo de llamadas simultáneas a Bedrock en la fase map. */
    readonly mapConcurrency: number;
    /** Hasta este total estimado de tokens se resume en una sola llamada. */
    readonly singlePassMaxTokens: number;
    /** Margen mínimo de plazo de la Lambda para iniciar una llamada a Bedrock. */
    readonly deadlineSafetyMs: number;
    /** Tope de tokens de salida por llamada de la fase map (notas por fragmento). */
    readonly mapMaxOutputTokens: number;
    /** Tope de tokens de salida de la llamada final (reduce o una sola pasada). */
    readonly reduceMaxOutputTokens: number;
  };
  /**
   * Nombre del secreto de Secrets Manager (JSON clave-valor) que contiene el correo de notificación.
   * El stack no crea el secreto ni lee su valor: solo emite una referencia dinámica.
   */
  readonly notificationEmailSecretName: string;
  /** Clave JSON del secreto cuyo valor es el correo (por defecto `email`). */
  readonly notificationEmailSecretKey: string;
}

/** Valores por defecto de la configuración. */
export const CONFIG_DEFAULTS = {
  mapModelId: DEFAULT_MODEL_ID,
  reduceModelId: DEFAULT_MODEL_ID,
  quietPeriodSeconds: 600,
  maxRechecks: 6,
  destinationRegions: DEFAULT_DESTINATION_REGIONS,
  languageCode: "es-US",
  mapConcurrency: 3,
  singlePassMaxTokens: 6_000,
  deadlineSafetyMs: 60_000,
  mapMaxOutputTokens: 4_000,
  reduceMaxOutputTokens: 16_000,
  notificationEmailSecretName: "video-summarizer/notification-email",
  notificationEmailSecretKey: "email",
} as const;

/** Entrada sin tipar, tal como la entrega el contexto de CDK. */
export type RawConfig = Readonly<Record<string, unknown>>;

/** Nombres de las claves de contexto reconocidas. */
export const CONFIG_CONTEXT_KEYS = [
  "mapModelId",
  "reduceModelId",
  "quietPeriodSeconds",
  "maxRechecks",
  "destinationRegions",
  "transcribeLanguageCode",
  "mapConcurrency",
  "singlePassMaxTokens",
  "deadlineSafetyMs",
  "mapMaxOutputTokens",
  "reduceMaxOutputTokens",
  "notificationEmailSecretName",
  "notificationEmailSecretKey",
] as const;

/**
 * Convierte y valida la configuración.
 *
 * @param raw Valores del contexto de CDK; las claves ausentes usan el valor por defecto.
 * @returns Configuración inmutable y validada.
 * @throws {ConfigValidationError} Con todas las reglas incumplidas, no solo la primera.
 */
export function resolveConfig(raw: RawConfig): VideoSummarizerConfig {
  const issues: string[] = [];
  const collect = <T>(parse: () => T, fallback: T): T => {
    try {
      return parse();
    } catch (error) {
      issues.push((error as Error).message);
      return fallback;
    }
  };

  const mapModelId = collect(
    () => parseModelId("mapModelId", raw.mapModelId ?? CONFIG_DEFAULTS.mapModelId),
    CONFIG_DEFAULTS.mapModelId,
  );
  const reduceModelId = collect(
    () => parseModelId("reduceModelId", raw.reduceModelId ?? CONFIG_DEFAULTS.reduceModelId),
    CONFIG_DEFAULTS.reduceModelId,
  );
  const quietPeriodSeconds = collect(
    () =>
      parseInteger(
        "quietPeriodSeconds",
        raw.quietPeriodSeconds,
        CONFIG_DEFAULTS.quietPeriodSeconds,
        1,
        86_400,
      ),
    CONFIG_DEFAULTS.quietPeriodSeconds,
  );
  const maxRechecks = collect(
    () =>
      parseInteger(
        "maxRechecks",
        raw.maxRechecks,
        CONFIG_DEFAULTS.maxRechecks,
        1,
        MAX_ALLOWED_RECHECKS,
      ),
    CONFIG_DEFAULTS.maxRechecks,
  );
  const destinationRegions = collect(
    () => parseRegions(raw.destinationRegions),
    CONFIG_DEFAULTS.destinationRegions,
  );
  const languageCode = collect(
    () => parseLanguageCode(raw.transcribeLanguageCode),
    CONFIG_DEFAULTS.languageCode,
  );
  const mapConcurrency = collect(
    () => parseInteger("mapConcurrency", raw.mapConcurrency, CONFIG_DEFAULTS.mapConcurrency, 1, 10),
    CONFIG_DEFAULTS.mapConcurrency,
  );
  const singlePassMaxTokens = collect(
    () =>
      parseInteger(
        "singlePassMaxTokens",
        raw.singlePassMaxTokens,
        CONFIG_DEFAULTS.singlePassMaxTokens,
        1,
        150_000,
      ),
    CONFIG_DEFAULTS.singlePassMaxTokens,
  );
  const deadlineSafetyMs = collect(
    () =>
      parseInteger(
        "deadlineSafetyMs",
        raw.deadlineSafetyMs,
        CONFIG_DEFAULTS.deadlineSafetyMs,
        1_000,
        LAMBDA_MAX_TIMEOUT_MS - 1,
      ),
    CONFIG_DEFAULTS.deadlineSafetyMs,
  );
  const mapMaxOutputTokens = collect(
    () =>
      parseInteger(
        "mapMaxOutputTokens",
        raw.mapMaxOutputTokens,
        CONFIG_DEFAULTS.mapMaxOutputTokens,
        MIN_OUTPUT_TOKENS,
        MAX_OUTPUT_TOKENS,
      ),
    CONFIG_DEFAULTS.mapMaxOutputTokens,
  );
  const reduceMaxOutputTokens = collect(
    () =>
      parseInteger(
        "reduceMaxOutputTokens",
        raw.reduceMaxOutputTokens,
        CONFIG_DEFAULTS.reduceMaxOutputTokens,
        MIN_OUTPUT_TOKENS,
        MAX_OUTPUT_TOKENS,
      ),
    CONFIG_DEFAULTS.reduceMaxOutputTokens,
  );
  const notificationEmailSecretName = collect(
    () => parseSecretName(raw.notificationEmailSecretName),
    CONFIG_DEFAULTS.notificationEmailSecretName,
  );
  const notificationEmailSecretKey = collect(
    () => parseSecretJsonKey(raw.notificationEmailSecretKey),
    CONFIG_DEFAULTS.notificationEmailSecretKey,
  );

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  return Object.freeze({
    mapModelId,
    reduceModelId,
    quietPeriodSeconds,
    maxRechecks,
    bedrock: Object.freeze({ destinationRegions }),
    transcribe: Object.freeze({ languageCode }),
    summarizer: Object.freeze({
      mapConcurrency,
      singlePassMaxTokens,
      deadlineSafetyMs,
      mapMaxOutputTokens,
      reduceMaxOutputTokens,
    }),
    notificationEmailSecretName,
    notificationEmailSecretKey,
  });
}

/**
 * Valida un ID de modelo de Bedrock: debe ser un perfil de inferencia `us.`.
 * Los perfiles `global.` se rechazan porque pueden enrutar fuera de EE. UU. (Requirement 19).
 */
function parseModelId(name: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  const modelId = value.trim();
  if (modelId.toLowerCase().startsWith(GLOBAL_PROFILE_PREFIX)) {
    throw new Error(`${name} must not use the "${GLOBAL_PROFILE_PREFIX}" inference profile prefix`);
  }
  if (!modelId.startsWith(US_PROFILE_PREFIX) || !MODEL_ID_PATTERN.test(modelId)) {
    throw new Error(
      `${name} must be a valid inference profile ID starting with "${US_PROFILE_PREFIX}"`,
    );
  }
  return modelId;
}

/** Acepta números o cadenas numéricas (el contexto de CDK por CLI entrega cadenas). */
function parseInteger(
  name: string,
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

/** Acepta una lista o una cadena separada por comas; elimina duplicados conservando el orden. */
function parseRegions(value: unknown): readonly string[] {
  if (value === undefined || value === null || value === "") {
    return CONFIG_DEFAULTS.destinationRegions;
  }
  const items = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("bedrock.destinationRegions must be a non-empty list of regions");
  }
  const regions = items.map((item) => (typeof item === "string" ? item.trim() : ""));
  const invalid = regions.filter((region) => !REGION_PATTERN.test(region));
  if (invalid.length > 0) {
    throw new Error('bedrock.destinationRegions must contain only US regions such as "us-east-1"');
  }
  return [...new Set(regions)];
}

function parseLanguageCode(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return CONFIG_DEFAULTS.languageCode;
  }
  if (typeof value !== "string" || !/^[a-z]{2}-[A-Z]{2}$/.test(value.trim())) {
    throw new Error('transcribe.languageCode must look like "es-US"');
  }
  return value.trim();
}

/** Valida el nombre (no el ARN) de un secreto de Secrets Manager. */
function parseSecretName(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return CONFIG_DEFAULTS.notificationEmailSecretName;
  }
  if (typeof value !== "string" || !SECRET_NAME_PATTERN.test(value.trim())) {
    throw new Error(
      "notificationEmailSecretName must be a Secrets Manager secret name (1-512 chars of A-Za-z0-9/_+=.@-)",
    );
  }
  return value.trim();
}

/** Valida la clave JSON del secreto que contiene el correo. */
function parseSecretJsonKey(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return CONFIG_DEFAULTS.notificationEmailSecretKey;
  }
  if (typeof value !== "string" || !SECRET_JSON_KEY_PATTERN.test(value.trim())) {
    throw new Error(
      "notificationEmailSecretKey must be a JSON key (1-64 chars of A-Za-z0-9_.-, no ':')",
    );
  }
  return value.trim();
}

/** Sentencias IAM de Bedrock para perfiles de inferencia entre regiones. */

import { ConfigValidationError } from "../src/shared/errors.ts";

/**
 * Generador de sentencias IAM de Bedrock para perfiles de inferencia entre regiones.
 *
 * Bedrock autoriza la llamada contra el ARN del perfil (región de origen) y contra el ARN del
 * modelo de fundación de cada región de destino. La condición `bedrock:InferenceProfileArn`
 * impide invocar el modelo directamente o por otro perfil. Solo se concede `bedrock:InvokeModel`
 * (la Messages API sin streaming no necesita más). Requirements 11.3, 11.4, 19.3, 19.4.
 */

/** Acción IAM necesaria para invocar modelos. */
export const BEDROCK_INVOKE_ACTION = "bedrock:InvokeModel";

const US_PROFILE_PREFIX = "us.";

/** Sentencia IAM en JSON, compatible con `iam.PolicyStatement.fromJson`. */
export interface BedrockPolicyStatement {
  readonly Effect: "Allow";
  readonly Action: typeof BEDROCK_INVOKE_ACTION;
  readonly Resource: string | string[];
  readonly Condition?: {
    readonly StringEquals: { readonly "bedrock:InferenceProfileArn": string | string[] };
  };
}

/** Datos para construir los ARN de la política de Bedrock. */
export interface BedrockPolicyInput {
  /** Cuenta propietaria de los perfiles de inferencia. */
  readonly accountId: string;
  /** Región de origen donde se llama a Bedrock y donde viven los perfiles. */
  readonly homeRegion: string;
  /** IDs de perfil `us.` en uso (p. ej. `mapModelId` y `reduceModelId`); se eliminan duplicados. */
  readonly profileIds: readonly string[];
  /** Regiones de destino del perfil (`bedrock.destinationRegions`). */
  readonly destinationRegions: readonly string[];
}

/** Devuelve el ID del modelo de fundación a partir del ID del perfil `us.`. */
export function toFoundationModelId(profileId: string): string {
  return profileId.slice(US_PROFILE_PREFIX.length);
}

/**
 * Construye el ARN del perfil de inferencia.
 * @throws {ConfigValidationError} si las entradas no son válidas.
 */
export function buildInferenceProfileArn(
  homeRegion: string,
  accountId: string,
  profileId: string,
): string {
  return `arn:aws:bedrock:${homeRegion}:${accountId}:inference-profile/${profileId}`;
}

/**
 * Construye el ARN del modelo base en una región.
 * @throws {ConfigValidationError} si las entradas no son válidas.
 */
export function buildFoundationModelArn(region: string, modelId: string): string {
  return `arn:aws:bedrock:${region}::foundation-model/${modelId}`;
}

/**
 * Construye las dos sentencias mínimas: una sobre los ARN de perfil y otra sobre los ARN de
 * modelo por región de destino, condicionada a esos perfiles.
 *
 * @throws {ConfigValidationError} Si falta algún dato, un ID no tiene prefijo `us.` o hay comodines.
 */
export function buildBedrockInvokeStatements(
  input: BedrockPolicyInput,
): readonly [BedrockPolicyStatement, BedrockPolicyStatement] {
  validateInput(input);

  const profileIds = unique(input.profileIds);
  const profileArns = profileIds.map((id) =>
    buildInferenceProfileArn(input.homeRegion, input.accountId, id),
  );
  const modelArns = unique(
    profileIds.flatMap((id) =>
      unique(input.destinationRegions).map((region) =>
        buildFoundationModelArn(region, toFoundationModelId(id)),
      ),
    ),
  );

  return [
    { Effect: "Allow", Action: BEDROCK_INVOKE_ACTION, Resource: collapse(profileArns) },
    {
      Effect: "Allow",
      Action: BEDROCK_INVOKE_ACTION,
      Resource: collapse(modelArns),
      Condition: { StringEquals: { "bedrock:InferenceProfileArn": collapse(profileArns) } },
    },
  ];
}

function validateInput(input: BedrockPolicyInput): void {
  const issues: string[] = [];
  if (input.accountId === "" || input.homeRegion === "") {
    issues.push("accountId and homeRegion are required");
  }
  if (input.profileIds.length === 0) {
    issues.push("at least one inference profile ID is required");
  }
  if (input.destinationRegions.length === 0) {
    issues.push("at least one destination region is required");
  }
  for (const id of input.profileIds) {
    if (!id.startsWith(US_PROFILE_PREFIX) || id.length === US_PROFILE_PREFIX.length) {
      issues.push(`profile ID must start with "${US_PROFILE_PREFIX}"`);
    }
  }
  const values = [
    input.accountId,
    input.homeRegion,
    ...input.profileIds,
    ...input.destinationRegions,
  ];
  if (values.some((value) => value.includes("*"))) {
    issues.push("wildcards are not allowed in Bedrock policy inputs");
  }
  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Un único elemento se emite como cadena, como en el diseño; varios, como lista. */
function collapse(values: string[]): string | string[] {
  return values.length === 1 ? values[0] : values;
}

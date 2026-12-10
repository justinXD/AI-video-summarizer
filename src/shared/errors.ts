/**
 * Errores tipados del dominio. El `name` es estable porque Step Functions decide
 * reintentos según él (por ejemplo `ThrottledError`) y se registra en el estado del lote.
 * Los mensajes no deben incluir contenido de transcripciones ni de resúmenes.
 */

/** Base de los errores de la aplicación; `retryable` indica si reintentar puede tener éxito. */
export abstract class AppError extends Error {
  /** Indica si repetir la operación puede tener éxito. */
  abstract readonly retryable: boolean;

  /**
   * @param message Mensaje sin contenido de transcripciones.
   * @param options Causa original opcional.
   */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** El tiempo restante de la Lambda cae por debajo del margen de seguridad. Determinista. */
export class DeadlineExceededError extends AppError {
  readonly retryable = false;
}

/** Bedrock limitó la tasa y se agotaron los reintentos del SDK. Step Functions reintenta. */
export class ThrottledError extends AppError {
  readonly retryable = true;
}

/** La transcripción no contiene palabras: no se genera resumen. */
export class EmptyTranscriptError extends AppError {
  readonly retryable = false;
}

/** El JSON de Transcribe no tiene la estructura esperada. */
export class InvalidTranscriptError extends AppError {
  readonly retryable = false;
}

/** El modelo devolvió una respuesta inutilizable (vacía o bloqueada). */
export class ModelResponseError extends AppError {
  readonly retryable = false;
}

/** Un mensaje de la cola no cumple el contrato `VideoWorkMessage`. */
export class InvalidMessageError extends AppError {
  readonly retryable = false;
}

/** La configuración no supera la validación. Lista las reglas incumplidas. */
export class ConfigValidationError extends AppError {
  readonly retryable = false;

  readonly issues: readonly string[];
  /** @param issues Descripciones de los problemas de configuración encontrados. */
  constructor(issues: readonly string[]) {
    super(`Invalid configuration: ${issues.join("; ")}`);
    this.issues = issues;
  }
}

/** Obtiene el nombre de un error desconocido sin exponer su mensaje. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

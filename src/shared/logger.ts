/**
 * Logger estructurado con redacción por construcción.
 *
 * Solo acepta claves/identificadores, contadores, duraciones y nombres de error
 * (Requirements 12.1 y 12.2). No existe un campo libre de texto: el tipo
 * {@link LogFields} no permite adjuntar contenido, y en tiempo de ejecución se
 * descartan o neutralizan los valores que no cumplan el formato esperado, por si
 * un llamador evade el sistema de tipos.
 */

/** Niveles de log admitidos. */
export type LogLevel = "INFO" | "WARN" | "ERROR";

/** Campos permitidos en un registro. Ninguno admite texto de contenido. */
export interface LogFields {
  /** Claves e identificadores (batchId, jobName, clave de objeto). */
  readonly keys?: Readonly<Record<string, string>>;
  /** Contadores (conteos por estado, número de fragmentos, etc.). */
  readonly counts?: Readonly<Record<string, number>>;
  /** Duraciones en milisegundos. */
  readonly durationsMs?: Readonly<Record<string, number>>;
  /** Nombre del error (por ejemplo `error.name`), nunca su mensaje. */
  readonly errorName?: string;
}

/** Destino de las líneas de log; por defecto `process.stdout`. */
export type LogSink = (line: string) => void;

/** Valor que sustituye a los campos sensibles. */
export const REDACTED = "[REDACTED]";
/** Nombre usado cuando el error recibido no es un `Error`. */
export const UNKNOWN_ERROR_NAME = "UnknownError";

const MAX_KEY_VALUE_LENGTH = 1024;
const MAX_ERROR_NAME_LENGTH = 100;
/** Nombres de campo cuyo propósito es llevar contenido; sus valores se redactan. */
const CONTENT_FIELD_NAME =
  /transcript|summary|content|body|text|prompt|message|payload|email|secret|token|password/i;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
/** Caracteres de control (incluye saltos de línea) que permitirían falsificar entradas de log. */
// eslint-disable-next-line no-control-regex -- detectar caracteres de control es el propósito
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Obtiene un nombre de error seguro a partir de un valor capturado en `catch`. */
export function toErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : undefined;
  return isSafeErrorName(name) ? name : UNKNOWN_ERROR_NAME;
}

function isSafeErrorName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_ERROR_NAME_LENGTH && ERROR_NAME.test(name);
}

function sanitizeKeys(keys: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(keys)) {
    if (!FIELD_NAME.test(name)) continue;
    const isContentField = CONTENT_FIELD_NAME.test(name);
    const isUnsafeValue =
      typeof value !== "string" || value.length > MAX_KEY_VALUE_LENGTH || CONTROL_CHARS.test(value);
    result[name] = isContentField || isUnsafeValue ? REDACTED : value;
  }
  return result;
}

function sanitizeNumbers(numbers: Readonly<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [name, value] of Object.entries(numbers)) {
    if (FIELD_NAME.test(name) && typeof value === "number" && Number.isFinite(value)) {
      result[name] = value;
    }
  }
  return result;
}

/** Logger JSON de una línea por evento. */
export class Logger {
  private readonly component: string;
  private readonly sink: LogSink;
  constructor(component: string, sink: LogSink = (line) => process.stdout.write(`${line}\n`)) {
    this.component = component;
    this.sink = sink;
  }

  /**
   * Escribe una línea INFO.
   * @param event Nombre del evento.
   * @param fields Campos adicionales (se redactan los sensibles).
   */
  info(event: string, fields: LogFields = {}): void {
    this.write("INFO", event, fields);
  }

  /**
   * Escribe una línea WARN.
   * @param event Nombre del evento.
   * @param fields Campos adicionales (se redactan los sensibles).
   */
  warn(event: string, fields: LogFields = {}): void {
    this.write("WARN", event, fields);
  }

  /**
   * Escribe una línea ERROR.
   * @param event Nombre del evento.
   * @param fields Campos adicionales (se redactan los sensibles).
   */
  error(event: string, fields: LogFields = {}): void {
    this.write("ERROR", event, fields);
  }

  private write(level: LogLevel, event: string, fields: LogFields): void {
    const entry = {
      level,
      component: this.component,
      event: FIELD_NAME.test(event) ? event : REDACTED,
      ...(fields.keys && { keys: sanitizeKeys(fields.keys) }),
      ...(fields.counts && { counts: sanitizeNumbers(fields.counts) }),
      ...(fields.durationsMs && { durationsMs: sanitizeNumbers(fields.durationsMs) }),
      ...(fields.errorName !== undefined && {
        errorName: isSafeErrorName(fields.errorName) ? fields.errorName : UNKNOWN_ERROR_NAME,
      }),
    };
    this.sink(JSON.stringify(entry));
  }
}

/** Crea un logger para un componente (por ejemplo el nombre de la Lambda). */
export function createLogger(component: string, sink?: LogSink): Logger {
  return new Logger(component, sink);
}

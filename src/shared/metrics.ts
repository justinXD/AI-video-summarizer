/**
 * Emisor de métricas en Embedded Metric Format (EMF) de CloudWatch
 * (Requirement 13.1). Escribe una línea JSON por métrica; CloudWatch Logs la
 * convierte en métrica sin llamadas de red. Solo admite nombres de métrica
 * conocidos y dimensiones de baja cardinalidad sin contenido.
 */

/** Espacio de nombres de CloudWatch de las métricas propias. */
export const METRICS_NAMESPACE = "VideoSummarizer";

/** Métricas definidas por el diseño. Añadir un nombre aquí es el único modo de emitir uno nuevo. */
export type MetricName = "Skipped" | "Rejected" | "PendingWork" | "BatchCheckExhausted";

/** Unidades de métrica admitidas. */
export type MetricUnit = "Count" | "Milliseconds" | "Seconds";

/** Dimensiones de la métrica (baja cardinalidad, sin contenido). */
export type MetricDimensions = Readonly<Record<string, string>>;

/** Destino de las líneas EMF; por defecto `process.stdout`. */
export type MetricSink = (line: string) => void;

const DIMENSION_PART = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Emite métricas en formato EMF por la salida estándar. Valida nombres de dimensión. */
export class MetricsEmitter {
  private readonly sink: MetricSink;
  private readonly now: () => number;
  constructor(
    sink: MetricSink = (line) => process.stdout.write(`${line}\n`),
    now: () => number = Date.now,
  ) {
    this.sink = sink;
    this.now = now;
  }

  /**
   * Emite una métrica.
   *
   * @param name Nombre de la métrica.
   * @param value Valor finito y no negativo.
   * @param dimensions Dimensiones opcionales (por ejemplo `{ Reason: "too-large" }`);
   *   nombres y valores deben coincidir con `[A-Za-z][A-Za-z0-9_-]{0,63}`.
   * @param unit Unidad de CloudWatch; por defecto `Count`.
   * @throws RangeError si el valor no es finito o es negativo.
   * @throws TypeError si una dimensión tiene un nombre o valor no permitido.
   */
  emit(
    name: MetricName,
    value = 1,
    dimensions: MetricDimensions = {},
    unit: MetricUnit = "Count",
  ): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError("El valor de la métrica debe ser finito y no negativo");
    }
    const dimensionNames = Object.keys(dimensions);
    for (const dimensionName of dimensionNames) {
      if (
        !DIMENSION_PART.test(dimensionName) ||
        !DIMENSION_PART.test(dimensions[dimensionName] ?? "")
      ) {
        throw new TypeError("Dimensión de métrica no permitida");
      }
    }

    const record = {
      _aws: {
        Timestamp: this.now(),
        CloudWatchMetrics: [
          {
            Namespace: METRICS_NAMESPACE,
            Dimensions: [dimensionNames],
            Metrics: [{ Name: name, Unit: unit }],
          },
        ],
      },
      ...dimensions,
      [name]: value,
    };
    this.sink(JSON.stringify(record));
  }
}

/** Crea un emisor de métricas EMF. */
export function createMetricsEmitter(sink?: MetricSink, now?: () => number): MetricsEmitter {
  return new MetricsEmitter(sink, now);
}

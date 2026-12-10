/**
 * Repositorio del estado de lote sobre DynamoDB (Componente 7 del diseño).
 *
 * Disposición de la tabla `batch-state` (clave `pk` + `sk`):
 * - `CURRENT` / `META`: `batchId` del lote abierto.
 * - `BATCH#<batchId>` / `META`: `status`, `createdAt`, `lastActivityAt`, `closedAt`, `expiresAt`.
 * - `BATCH#<batchId>` / `VIDEO#<jobName>`: `status`, `reason?`, `errorName?`, `updatedAt`, `expiresAt`.
 *
 * Las claves de video usan solo `jobName` (hash `sum-<32 hex>`); el nombre del archivo
 * nunca se guarda (Requirement 12.5). Todas las escrituras son condicionales para que
 * eventos duplicados y ejecuciones concurrentes no cambien un estado final.
 */
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

import {
  VIDEO_STATUSES,
  type BatchStatus,
  type VideoOutcome,
  type VideoStatus,
} from "./statuses.ts";

const SECONDS_PER_DAY = 86_400;
const DEFAULT_TTL_DAYS = 30;
const MAX_OPEN_ATTEMPTS = 5;
const JOB_NAME_PATTERN = /^sum-[0-9a-f]{32}$/;
const CURRENT_PK = "CURRENT";
const META_SK = "META";
const VIDEO_SK_PREFIX = "VIDEO#";

const batchPk = (batchId: string): string => `BATCH#${batchId}`;
const videoSk = (jobName: string): string => `${VIDEO_SK_PREFIX}${jobName}`;

/** Metadatos de un lote. */
export interface BatchMeta {
  readonly batchId: string;
  readonly status: BatchStatus;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly closedAt?: string;
}

/** Conteo de videos por estado; todos los estados presentes aunque sean 0. */
export type StatusCounts = Readonly<Record<VideoStatus, number>>;

/** Resultado de `finalizeVideo`. */
export type FinalizeResult = "applied" | "already-final";

/**
 * Puerto del estado de lote. Los cuatro primeros métodos son los del diseño;
 * el resto los usa `CheckQueueDrained`.
 */
export interface BatchStateRepository {
  /** Devuelve el `batchId` del lote abierto, creando uno nuevo si no hay o está cerrado. */
  openOrGetBatch(now: Date): Promise<string>;
  /** Registra un video con `attribute_not_exists(sk)`; idempotente y sin sobrescribir estados. */
  registerVideo(
    batchId: string,
    jobName: string,
    status: VideoStatus,
    reason?: string,
  ): Promise<void>;
  /** Avanza `lastActivityAt`; nunca retrocede. */
  touchActivity(batchId: string, now: Date): Promise<void>;
  /** Lectura consistente del número de videos `PENDING`. */
  countPending(batchId: string): Promise<number>;
  /** Transición condicional `PENDING` a estado final; idempotente. */
  finalizeVideo(
    batchId: string,
    jobName: string,
    outcome: VideoOutcome,
    errorName?: string,
  ): Promise<FinalizeResult>;
  /** Conteo de videos por estado con lectura consistente. */
  countByStatus(batchId: string): Promise<StatusCounts>;
  /** Metadatos del lote, o `undefined` si no existe. */
  getBatch(batchId: string): Promise<BatchMeta | undefined>;
  /** `OPEN` a `CLOSED` condicional. `true` solo para la invocación que gana el cierre. */
  closeBatch(batchId: string, now: Date): Promise<boolean>;
  /** `CLOSED` a `OPEN` condicional (revierte un cierre cuando falla la notificación). */
  reopenBatch(batchId: string): Promise<boolean>;
}

/** Error de consistencia del estado de lote (ítem inexistente o contención persistente). */
export class BatchStateError extends Error {
  /** @param message Descripción del problema, sin contenido de usuario. */
  constructor(message: string) {
    super(message);
    this.name = "BatchStateError";
  }
}

/** Opciones del repositorio DynamoDB. */
export interface DynamoBatchStateOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  /** Vigencia de los ítems antes de que el TTL los elimine. Por defecto 30 días. */
  readonly ttlDays?: number;
  /** Generador de identificadores de lote; inyectable para pruebas. */
  readonly newBatchId?: () => string;
}

function isConditionalCheckFailed(error: unknown): boolean {
  return error instanceof Error && error.name === "ConditionalCheckFailedException";
}

/** Adaptador DynamoDB de `BatchStateRepository`. */
export class DynamoBatchStateRepository implements BatchStateRepository {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly ttlSeconds: number;
  private readonly newBatchId: () => string;

  /** @param options Cliente, tabla y parámetros opcionales. */
  constructor(options: DynamoBatchStateOptions) {
    this.client = options.client;
    this.tableName = options.tableName;
    this.ttlSeconds = (options.ttlDays ?? DEFAULT_TTL_DAYS) * SECONDS_PER_DAY;
    this.newBatchId = options.newBatchId ?? randomUUID;
  }

  /**
   * Lee `CURRENT`; si el lote está abierto lo reutiliza. Si no, crea uno nuevo y
   * apunta `CURRENT` a él en una transacción. Si otra invocación gana la carrera,
   * la transacción se cancela y se reutiliza el lote ganador.
   */
  async openOrGetBatch(now: Date): Promise<string> {
    for (let attempt = 0; attempt < MAX_OPEN_ATTEMPTS; attempt++) {
      const currentId = await this.readCurrentBatchId();
      if (currentId !== undefined) {
        const meta = await this.getBatch(currentId);
        if (meta?.status === "OPEN") return currentId;
      }
      const created = await this.tryCreateBatch(now, currentId);
      if (created !== undefined) return created;
    }
    throw new BatchStateError("Could not open a batch after repeated contention");
  }

  async registerVideo(
    batchId: string,
    jobName: string,
    status: VideoStatus,
    reason?: string,
  ): Promise<void> {
    this.assertJobName(jobName);
    if (!VIDEO_STATUSES.includes(status)) {
      throw new BatchStateError("Unknown video status");
    }
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: batchPk(batchId),
            sk: videoSk(jobName),
            status,
            reason,
            updatedAt: new Date().toISOString(),
            expiresAt: this.expiresAt(),
          },
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      );
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      // Evento duplicado: el ítem ya existe y su estado se conserva.
    }
  }

  /**
   * Avanza `lastActivityAt` del lote sin retroceder.
   * @param batchId Lote.
   * @param now Instante de actividad.
   * @throws Error del SDK de DynamoDB distinto de fallo de condición.
   */
  async touchActivity(batchId: string, now: Date): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: batchPk(batchId), sk: META_SK },
          UpdateExpression: "SET lastActivityAt = :now",
          ConditionExpression: "attribute_exists(pk) AND lastActivityAt < :now",
          ExpressionAttributeValues: { ":now": now.toISOString() },
        }),
      );
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      // Ya hay una actividad igual o más reciente: no se retrocede.
    }
  }

  /**
   * @param batchId Lote.
   * @returns Cantidad de videos en `PENDING`.
   * @throws Error del SDK de DynamoDB.
   */
  async countPending(batchId: string): Promise<number> {
    return (await this.countByStatus(batchId)).PENDING;
  }

  async finalizeVideo(
    batchId: string,
    jobName: string,
    outcome: VideoOutcome,
    errorName?: string,
  ): Promise<FinalizeResult> {
    this.assertJobName(jobName);
    const key = { pk: batchPk(batchId), sk: videoSk(jobName) };
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key,
          UpdateExpression: "SET #status = :outcome, errorName = :errorName, updatedAt = :now",
          ConditionExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":outcome": outcome,
            ":pending": "PENDING",
            ":errorName": errorName,
            ":now": new Date().toISOString(),
          },
        }),
      );
      return "applied";
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
    }
    // La condición falló: o ya es final (entrega duplicada) o el ítem no existe.
    const existing = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: key, ConsistentRead: true }),
    );
    if (existing.Item === undefined) {
      throw new BatchStateError("Video item not found in batch");
    }
    return "already-final";
  }

  /**
   * Cuenta los videos del lote por estado con lectura consistente y paginación.
   * @param batchId Lote.
   * @returns Conteo por estado.
   * @throws Error del SDK de DynamoDB.
   */
  async countByStatus(batchId: string): Promise<StatusCounts> {
    const counts: Record<VideoStatus, number> = {
      PENDING: 0,
      SUCCEEDED: 0,
      FAILED: 0,
      SKIPPED: 0,
      REJECTED: 0,
    };
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":pk": batchPk(batchId), ":prefix": VIDEO_SK_PREFIX },
          ProjectionExpression: "#status",
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const status = item["status"] as VideoStatus;
        if (status in counts) counts[status] += 1;
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);
    return counts;
  }

  /**
   * @param batchId Lote.
   * @returns Metadatos del lote, o `undefined` si no existe.
   * @throws Error del SDK de DynamoDB.
   */
  async getBatch(batchId: string): Promise<BatchMeta | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: batchPk(batchId), sk: META_SK },
        ConsistentRead: true,
      }),
    );
    const item = result.Item;
    if (item === undefined) return undefined;
    return {
      batchId,
      status: item["status"] as BatchStatus,
      createdAt: item["createdAt"] as string,
      lastActivityAt: item["lastActivityAt"] as string,
      closedAt: item["closedAt"] as string | undefined,
    };
  }

  /**
   * Cierra el lote de forma condicional (`OPEN` a `CLOSED`).
   * @param batchId Lote.
   * @param now Instante de cierre.
   * @returns `true` si esta llamada lo cerró.
   */
  async closeBatch(batchId: string, now: Date): Promise<boolean> {
    return this.transitionBatch(
      batchId,
      "SET #status = :closed, closedAt = :now",
      "#status = :open",
      { ":closed": "CLOSED", ":open": "OPEN", ":now": now.toISOString() },
    );
  }

  /**
   * Reabre un lote cerrado de forma condicional.
   * @param batchId Lote.
   * @returns `true` si esta llamada lo reabrió.
   */
  async reopenBatch(batchId: string): Promise<boolean> {
    return this.transitionBatch(
      batchId,
      "SET #status = :open REMOVE closedAt",
      "#status = :closed",
      { ":closed": "CLOSED", ":open": "OPEN" },
    );
  }

  private async transitionBatch(
    batchId: string,
    updateExpression: string,
    conditionExpression: string,
    values: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: batchPk(batchId), sk: META_SK },
          UpdateExpression: updateExpression,
          ConditionExpression: conditionExpression,
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: values,
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalCheckFailed(error)) return false;
      throw error;
    }
  }

  private async readCurrentBatchId(): Promise<string | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: CURRENT_PK, sk: META_SK },
        ConsistentRead: true,
      }),
    );
    return result.Item?.["batchId"] as string | undefined;
  }

  /** Crea el lote y mueve `CURRENT`; devuelve `undefined` si otra invocación ganó la carrera. */
  private async tryCreateBatch(
    now: Date,
    previousId: string | undefined,
  ): Promise<string | undefined> {
    const batchId = this.newBatchId();
    const timestamp = now.toISOString();
    const currentCondition =
      previousId === undefined
        ? "attribute_not_exists(pk)"
        : "attribute_not_exists(pk) OR batchId = :previous";
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: batchPk(batchId),
                  sk: META_SK,
                  status: "OPEN",
                  createdAt: timestamp,
                  lastActivityAt: timestamp,
                  expiresAt: this.expiresAt(),
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: { pk: CURRENT_PK, sk: META_SK, batchId },
                ConditionExpression: currentCondition,
                ...(previousId === undefined
                  ? {}
                  : { ExpressionAttributeValues: { ":previous": previousId } }),
              },
            },
          ],
        }),
      );
      return batchId;
    } catch (error) {
      if (error instanceof TransactionCanceledException) return undefined;
      throw error;
    }
  }

  private assertJobName(jobName: string): void {
    // Garantiza que la clave sea un hash y nunca un nombre de archivo (Requirement 12.5).
    if (!JOB_NAME_PATTERN.test(jobName)) {
      throw new BatchStateError("jobName must match ^sum-[0-9a-f]{32}$");
    }
  }

  private expiresAt(): number {
    return Math.floor(Date.now() / 1000) + this.ttlSeconds;
  }
}

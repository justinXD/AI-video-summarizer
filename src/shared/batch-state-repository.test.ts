/**
 * Pruebas unitarias de `DynamoBatchStateRepository` con un cliente DynamoDB falso en memoria.
 * El falso interpreta solo las expresiones que usa el repositorio y aplica cada comando de
 * forma atómica (síncrona dentro de `send`), lo que permite simular concurrencia.
 */
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";

import { BatchStateError, DynamoBatchStateRepository } from "./batch-state-repository.ts";

type Item = Record<string, unknown>;
type Values = Record<string, unknown>;

interface CommandInput {
  Key?: { pk: string; sk: string };
  Item?: Item;
  ConditionExpression?: string;
  UpdateExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Values;
  ExclusiveStartKey?: { pk: string; sk: string };
  KeyConditionExpression?: string;
  TransactItems?: { Put: CommandInput }[];
}

const storeKey = (pk: string, sk: string): string => `${pk}|${sk}`;

function conditionalFailure(): Error {
  const error = new Error("The conditional request failed");
  error.name = "ConditionalCheckFailedException";
  return error;
}

/**
 * Reproduce el rechazo del SDK real: un `undefined` en `ExpressionAttributeValues` lanza
 * un `ValidationException` ("ExpressionAttributeValues contains invalid value: undefined").
 * Aplica también a los `Put` de una transacción.
 */
function assertNoUndefinedValues(input: CommandInput): void {
  const maps = [
    input.ExpressionAttributeValues,
    ...(input.TransactItems ?? []).map((entry) => entry.Put.ExpressionAttributeValues),
  ];
  for (const map of maps) {
    for (const [token, value] of Object.entries(map ?? {})) {
      if (value === undefined) {
        const error = new Error(
          `ExpressionAttributeValues contains invalid value: undefined for key ${token}`,
        );
        error.name = "ValidationException";
        throw error;
      }
    }
  }
}

/** Evalúa las condiciones que usa el repositorio. */
function evaluateCondition(
  condition: string | undefined,
  existing: Item | undefined,
  values: Values,
): boolean {
  switch (condition) {
    case undefined:
      return true;
    case "attribute_not_exists(sk)":
    case "attribute_not_exists(pk)":
      return existing === undefined;
    case "attribute_not_exists(pk) OR batchId = :previous":
      return existing === undefined || existing["batchId"] === values[":previous"];
    case "#status = :pending":
      return existing?.["status"] === values[":pending"];
    case "#status = :pending OR #status = :failed":
      return (
        existing?.["status"] === values[":pending"] || existing?.["status"] === values[":failed"]
      );
    case "#status = :open":
      return existing?.["status"] === values[":open"];
    case "#status = :closed":
      return existing?.["status"] === values[":closed"];
    case "attribute_exists(pk) AND lastActivityAt < :now":
      return (
        existing !== undefined &&
        (existing["lastActivityAt"] as string) < (values[":now"] as string)
      );
    default:
      throw new Error(`Condition not supported by the fake: ${condition}`);
  }
}

class FakeDynamo {
  readonly store = new Map<string, Item>();
  /** Número de ítems por página de `Query`; permite probar la paginación. */
  pageSize = Number.POSITIVE_INFINITY;
  readonly sent: string[] = [];
  /** Si se define, el siguiente `send` falla con este error. */
  failNextWith: Error | undefined;

  readonly client = {
    send: (command: unknown) => this.send(command),
  } as unknown as DynamoDBDocumentClient;

  seed(pk: string, sk: string, item: Item): void {
    this.store.set(storeKey(pk, sk), { pk, sk, ...item });
  }

  get(pk: string, sk: string): Item | undefined {
    return this.store.get(storeKey(pk, sk));
  }

  private async send(command: unknown): Promise<Record<string, unknown>> {
    await Promise.resolve();
    const name = (command as object).constructor.name;
    const input = (command as { input: CommandInput }).input;
    this.sent.push(name);
    assertNoUndefinedValues(input);
    if (this.failNextWith !== undefined) {
      const error = this.failNextWith;
      this.failNextWith = undefined;
      throw error;
    }
    switch (name) {
      case "GetCommand":
        return { Item: this.get(input.Key!.pk, input.Key!.sk) };
      case "PutCommand":
        return this.put(input);
      case "UpdateCommand":
        return this.update(input);
      case "QueryCommand":
        return this.query(input);
      case "TransactWriteCommand":
        return this.transact(input);
      default:
        throw new Error(`Command not supported by the fake: ${name}`);
    }
  }

  private put(input: CommandInput): Record<string, unknown> {
    const item = input.Item!;
    const key = storeKey(item["pk"] as string, item["sk"] as string);
    if (
      !evaluateCondition(
        input.ConditionExpression,
        this.store.get(key),
        input.ExpressionAttributeValues ?? {},
      )
    ) {
      throw conditionalFailure();
    }
    this.store.set(key, { ...item });
    return {};
  }

  private update(input: CommandInput): Record<string, unknown> {
    const key = storeKey(input.Key!.pk, input.Key!.sk);
    const existing = this.store.get(key);
    const values = input.ExpressionAttributeValues ?? {};
    if (!evaluateCondition(input.ConditionExpression, existing, values)) throw conditionalFailure();

    const names = input.ExpressionAttributeNames ?? {};
    const resolveName = (token: string): string => names[token] ?? token;
    const [setPart = "", removePart] = input
      .UpdateExpression!.replace(/^SET /, "")
      .split(" REMOVE ");
    const next: Item = { ...(existing ?? { ...input.Key }) };
    for (const assignment of setPart.split(",")) {
      const [target = "", valueToken = ""] = assignment.split("=").map((part) => part.trim());
      next[resolveName(target)] = values[valueToken];
    }
    for (const target of removePart?.split(",") ?? []) delete next[resolveName(target.trim())];
    this.store.set(key, next);
    return {};
  }

  private query(input: CommandInput): Record<string, unknown> {
    const values = input.ExpressionAttributeValues ?? {};
    const matching = [...this.store.values()]
      .filter(
        (item) =>
          item["pk"] === values[":pk"] &&
          (item["sk"] as string).startsWith(values[":prefix"] as string),
      )
      .sort((a, b) => (a["sk"] as string).localeCompare(b["sk"] as string))
      .filter(
        (item) =>
          input.ExclusiveStartKey === undefined ||
          (item["sk"] as string) > input.ExclusiveStartKey.sk,
      );
    const page = matching.slice(0, this.pageSize);
    const last = page[page.length - 1];
    const hasMore = matching.length > page.length && last !== undefined;
    return {
      Items: page.map((item) => ({ status: item["status"] })),
      LastEvaluatedKey: hasMore ? { pk: last["pk"], sk: last["sk"] } : undefined,
    };
  }

  private transact(input: CommandInput): Record<string, unknown> {
    const puts = input.TransactItems!.map((entry) => entry.Put);
    const canApply = puts.every((put) => {
      const item = put.Item!;
      const existing = this.store.get(storeKey(item["pk"] as string, item["sk"] as string));
      return evaluateCondition(
        put.ConditionExpression,
        existing,
        put.ExpressionAttributeValues ?? {},
      );
    });
    if (!canApply) {
      throw new TransactionCanceledException({
        message: "Transaction cancelled",
        $metadata: {},
      });
    }
    for (const put of puts) {
      const item = put.Item!;
      this.store.set(storeKey(item["pk"] as string, item["sk"] as string), { ...item });
    }
    return {};
  }
}

const JOB_A = `sum-${"a".repeat(32)}`;
const JOB_B = `sum-${"b".repeat(32)}`;
const JOB_C = `sum-${"c".repeat(32)}`;
const NOW = new Date("2025-01-01T10:00:00.000Z");

function setup(batchIds: string[] = ["batch-1", "batch-2", "batch-3"]) {
  const fake = new FakeDynamo();
  const queue = [...batchIds];
  const repository = new DynamoBatchStateRepository({
    client: fake.client,
    tableName: "batch-state",
    newBatchId: () => queue.shift() ?? "batch-fallback",
  });
  return { fake, repository };
}

describe("DynamoBatchStateRepository.openOrGetBatch", () => {
  it("creates a batch and reuses it while it stays OPEN", async () => {
    const { fake, repository } = setup();

    const first = await repository.openOrGetBatch(NOW);
    const second = await repository.openOrGetBatch(NOW);

    expect(first).toBe("batch-1");
    expect(second).toBe("batch-1");
    expect(fake.get("CURRENT", "META")?.["batchId"]).toBe("batch-1");
    expect((await repository.getBatch("batch-1"))?.status).toBe("OPEN");
  });

  it("creates a new batch when the current one is CLOSED", async () => {
    const { repository } = setup();
    const first = await repository.openOrGetBatch(NOW);
    await repository.closeBatch(first, NOW);

    const second = await repository.openOrGetBatch(NOW);

    expect(second).toBe("batch-2");
  });

  it("creates a single batch when two invocations race", async () => {
    const { repository } = setup();

    const [a, b] = await Promise.all([
      repository.openOrGetBatch(NOW),
      repository.openOrGetBatch(NOW),
    ]);

    expect(a).toBe(b);
  });

  it("throws BatchStateError after repeated contention", async () => {
    const { fake, repository } = setup();
    // CURRENT apunta a un lote inexistente que nunca está OPEN y la transacción siempre se cancela
    // porque `CURRENT` pertenece a otro lote distinto del leído.
    fake.seed("CURRENT", "META", { batchId: "ghost" });
    const originalSend = fake.client.send.bind(fake.client) as unknown as (
      c: unknown,
    ) => Promise<unknown>;
    let reads = 0;
    (fake.client as unknown as { send: (c: unknown) => Promise<unknown> }).send = async (
      command,
    ) => {
      const name = (command as object).constructor.name;
      if (name === "GetCommand") {
        reads += 1;
        const key = (command as { input: CommandInput }).input.Key!;
        if (key.pk === "CURRENT") return { Item: { batchId: `stale-${reads}` } };
        return { Item: undefined };
      }
      return originalSend(command);
    };

    await expect(repository.openOrGetBatch(NOW)).rejects.toBeInstanceOf(BatchStateError);
  });
});

describe("DynamoBatchStateRepository.registerVideo", () => {
  it("is idempotent and does not overwrite an existing state", async () => {
    const { fake, repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    await repository.registerVideo(batchId, JOB_A, "PENDING");
    await repository.finalizeVideo(batchId, JOB_A, "SUCCEEDED");

    await repository.registerVideo(batchId, JOB_A, "PENDING");

    expect(fake.get(`BATCH#${batchId}`, `VIDEO#${JOB_A}`)?.["status"]).toBe("SUCCEEDED");
  });

  it("rejects job names that are not hashes", async () => {
    const { repository } = setup();

    await expect(
      repository.registerVideo("batch-1", "video.mp4", "PENDING"),
    ).rejects.toBeInstanceOf(BatchStateError);
  });

  it("rejects unknown statuses", async () => {
    const { repository } = setup();

    await expect(
      repository.registerVideo("batch-1", JOB_A, "BOGUS" as unknown as "PENDING"),
    ).rejects.toBeInstanceOf(BatchStateError);
  });

  it("propagates unexpected errors", async () => {
    const { fake, repository } = setup();
    fake.failNextWith = new Error("ProvisionedThroughputExceeded");

    await expect(repository.registerVideo("batch-1", JOB_A, "PENDING")).rejects.toThrow(
      "ProvisionedThroughputExceeded",
    );
  });
});

describe("DynamoBatchStateRepository.finalizeVideo (Requirement 7.2)", () => {
  it("moves PENDING to a final state once and reports duplicates as already-final", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    const first = await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");
    const duplicate = await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    expect(first).toBe("applied");
    expect(duplicate).toBe("already-final");
    expect(fake.get("BATCH#batch-1", `VIDEO#${JOB_A}`)?.["status"]).toBe("SUCCEEDED");
  });

  it("never changes a final state with a different outcome", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    const result = await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "SomeError");

    expect(result).toBe("already-final");
    expect(fake.get("BATCH#batch-1", `VIDEO#${JOB_A}`)?.["status"]).toBe("SUCCEEDED");
  });

  it("applies only one of two concurrent identical finalizations", async () => {
    const { repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    const results = await Promise.all([
      repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED"),
      repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED"),
    ]);

    expect(results.filter((result) => result === "applied")).toHaveLength(1);
  });

  it("ends in SUCCEEDED when SUCCEEDED and FAILED race", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    await Promise.all([
      repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED"),
      repository.finalizeVideo("batch-1", JOB_A, "FAILED", "Boom"),
    ]);

    expect(fake.get("BATCH#batch-1", `VIDEO#${JOB_A}`)?.["status"]).toBe("SUCCEEDED");
  });

  it("does not finalize SKIPPED or REJECTED videos", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "SKIPPED", "already-summarized");

    const result = await repository.finalizeVideo("batch-1", JOB_A, "FAILED");

    expect(result).toBe("already-final");
    expect(fake.get("BATCH#batch-1", `VIDEO#${JOB_A}`)?.["status"]).toBe("SKIPPED");
  });

  it("throws BatchStateError when the video item does not exist", async () => {
    const { repository } = setup();

    await expect(repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED")).rejects.toBeInstanceOf(
      BatchStateError,
    );
  });
});

describe("DynamoBatchStateRepository.finalizeVideo errorName handling and FAILED to SUCCEEDED", () => {
  const videoItem = (fake: FakeDynamo) => fake.get("BATCH#batch-1", `VIDEO#${JOB_A}`);

  it("rejects undefined expression values like the real SDK (fake self-check)", async () => {
    const { fake } = setup();

    await expect(
      fake.client.send({
        constructor: { name: "UpdateCommand" },
        input: { ExpressionAttributeValues: { ":x": undefined } },
      } as never),
    ).rejects.toMatchObject({ name: "ValidationException" });
  });

  it("finalizes a success without errorName and without writing the attribute", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    const result = await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    expect(result).toBe("applied");
    expect(videoItem(fake)?.["status"]).toBe("SUCCEEDED");
    expect(videoItem(fake)).not.toHaveProperty("errorName");
  });

  it("stores errorName on a failure", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "TranscriptionFailed");

    expect(videoItem(fake)).toMatchObject({ status: "FAILED", errorName: "TranscriptionFailed" });
  });

  it("finalizes a failure without errorName without writing the attribute", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    await repository.finalizeVideo("batch-1", JOB_A, "FAILED");

    expect(videoItem(fake)?.["status"]).toBe("FAILED");
    expect(videoItem(fake)).not.toHaveProperty("errorName");
  });

  it("applies FAILED to SUCCEEDED and removes the previous errorName", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "TranscriptionFailed");

    const result = await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    expect(result).toBe("applied");
    expect(videoItem(fake)?.["status"]).toBe("SUCCEEDED");
    expect(videoItem(fake)).not.toHaveProperty("errorName");
  });

  it("does not write errorName when the outcome is SUCCEEDED", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");

    await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED", "Ignored");

    expect(videoItem(fake)).not.toHaveProperty("errorName");
  });

  it("keeps SUCCEEDED terminal when a later FAILED arrives", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");
    const before = { ...videoItem(fake) };

    const result = await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "Late");

    expect(result).toBe("already-final");
    expect(videoItem(fake)).toEqual(before);
  });

  it("treats FAILED to FAILED as an idempotent no-op", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "First");
    const before = { ...videoItem(fake) };

    const result = await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "Second");

    expect(result).toBe("already-final");
    expect(videoItem(fake)).toEqual(before);
  });

  it("treats a duplicate delivery after FAILED to SUCCEEDED as a no-op", async () => {
    const { fake, repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "Boom");
    await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");
    const before = { ...videoItem(fake) };

    const duplicate = await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    expect(duplicate).toBe("already-final");
    expect(videoItem(fake)).toEqual(before);
  });

  it("moves counts from FAILED to SUCCEEDED after the transition", async () => {
    const { repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.registerVideo("batch-1", JOB_B, "PENDING");
    await repository.finalizeVideo("batch-1", JOB_A, "FAILED", "Boom");
    await repository.finalizeVideo("batch-1", JOB_B, "SUCCEEDED");
    expect(await repository.countByStatus("batch-1")).toMatchObject({ SUCCEEDED: 1, FAILED: 1 });

    await repository.finalizeVideo("batch-1", JOB_A, "SUCCEEDED");

    expect(await repository.countByStatus("batch-1")).toEqual({
      PENDING: 0,
      SUCCEEDED: 2,
      FAILED: 0,
      SKIPPED: 0,
      REJECTED: 0,
    });
  });
});

describe("DynamoBatchStateRepository counts", () => {
  it("counts videos by status with every status present", async () => {
    const { repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.registerVideo("batch-1", JOB_B, "PENDING");
    await repository.registerVideo("batch-1", JOB_C, "REJECTED", "too-large");
    await repository.finalizeVideo("batch-1", JOB_B, "FAILED", "Boom");

    expect(await repository.countByStatus("batch-1")).toEqual({
      PENDING: 1,
      SUCCEEDED: 0,
      FAILED: 1,
      SKIPPED: 0,
      REJECTED: 1,
    });
    expect(await repository.countPending("batch-1")).toBe(1);
  });

  it("follows pagination until every page is counted", async () => {
    const { fake, repository } = setup();
    fake.pageSize = 1;
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.registerVideo("batch-1", JOB_B, "SKIPPED");
    await repository.registerVideo("batch-1", JOB_C, "SKIPPED");

    const counts = await repository.countByStatus("batch-1");

    expect(counts.PENDING).toBe(1);
    expect(counts.SKIPPED).toBe(2);
    expect(fake.sent.filter((name) => name === "QueryCommand")).toHaveLength(3);
  });

  it("ignores items of other batches", async () => {
    const { repository } = setup();
    await repository.registerVideo("batch-1", JOB_A, "PENDING");
    await repository.registerVideo("batch-2", JOB_B, "PENDING");

    expect(await repository.countPending("batch-1")).toBe(1);
  });
});

describe("DynamoBatchStateRepository batch close and reopen (Requirements 7.6, 7.7)", () => {
  it("closes a batch only once when two attempts run concurrently", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);

    const results = await Promise.all([
      repository.closeBatch(batchId, NOW),
      repository.closeBatch(batchId, NOW),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const meta = await repository.getBatch(batchId);
    expect(meta?.status).toBe("CLOSED");
    expect(meta?.closedAt).toBe(NOW.toISOString());
  });

  it("returns false when closing an already closed batch", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    await repository.closeBatch(batchId, NOW);

    expect(await repository.closeBatch(batchId, NOW)).toBe(false);
  });

  it("reopens a closed batch and clears closedAt", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    await repository.closeBatch(batchId, NOW);

    expect(await repository.reopenBatch(batchId)).toBe(true);

    const meta = await repository.getBatch(batchId);
    expect(meta?.status).toBe("OPEN");
    expect(meta?.closedAt).toBeUndefined();
  });

  it("allows a new winner to close again after a reversal", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    await repository.closeBatch(batchId, NOW);
    await repository.reopenBatch(batchId);

    expect(await repository.closeBatch(batchId, NOW)).toBe(true);
  });

  it("does not reopen a batch that is already OPEN", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);

    expect(await repository.reopenBatch(batchId)).toBe(false);
  });

  it("propagates non-conditional errors instead of reporting a lost race", async () => {
    const { fake, repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    fake.failNextWith = new Error("InternalServerError");

    await expect(repository.closeBatch(batchId, NOW)).rejects.toThrow("InternalServerError");
  });

  it("returns undefined for an unknown batch", async () => {
    const { repository } = setup();

    expect(await repository.getBatch("missing")).toBeUndefined();
  });
});

describe("DynamoBatchStateRepository.touchActivity", () => {
  it("advances lastActivityAt but never moves it backwards", async () => {
    const { repository } = setup();
    const batchId = await repository.openOrGetBatch(NOW);
    const later = new Date(NOW.getTime() + 60_000);
    const earlier = new Date(NOW.getTime() - 60_000);

    await repository.touchActivity(batchId, later);
    await repository.touchActivity(batchId, earlier);

    expect((await repository.getBatch(batchId))?.lastActivityAt).toBe(later.toISOString());
  });
});

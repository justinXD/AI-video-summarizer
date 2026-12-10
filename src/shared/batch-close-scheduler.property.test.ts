/**
 * Feature: video-seminar-summarizer, Property 18: Programación de cierre idempotente
 *
 * Para cualquier secuencia aleatoria o duplicada de `scheduleCheck(batchId, checkCount)`
 * existe a lo sumo un schedule por `(batchId, checkCount)`, `ConflictException` nunca
 * se propaga y el total por lote está acotado por `maxRechecks + 1`.
 *
 * **Validates: Requirements 8.2, 8.3, 8.6**
 */
import { ConflictException, CreateScheduleCommand } from "@aws-sdk/client-scheduler";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  EventBridgeBatchCloseScheduler,
  type EventBridgeBatchCloseSchedulerConfig,
} from "./batch-close-scheduler.ts";

const MIN_RUNS = 100;
const FIXED_NOW = new Date("2025-01-01T00:00:00.000Z");

/** Cliente Scheduler falso: rechaza con `ConflictException` los nombres ya creados. */
class FakeSchedulerClient {
  readonly created = new Map<string, number>();
  conflictCount = 0;

  async send(command: unknown): Promise<unknown> {
    if (!(command instanceof CreateScheduleCommand)) {
      throw new Error("Comando inesperado");
    }
    const { Name: name, GroupName: group } = command.input;
    const key = `${group}/${name}`;
    if (this.created.has(key)) {
      this.conflictCount += 1;
      throw new ConflictException({
        message: "Schedule already exists",
        Message: "Schedule already exists",
        $metadata: {},
      });
    }
    this.created.set(key, 1);
    return {};
  }
}

const buildConfig = (maxRechecks: number): EventBridgeBatchCloseSchedulerConfig => ({
  groupName: "video-summarizer-batch-close",
  targetArn: "arn:aws:lambda:us-east-1:123456789012:function:check-queue-drained",
  roleArn: "arn:aws:iam::123456789012:role/scheduler-role",
  deadLetterArn: "arn:aws:sqs:us-east-1:123456789012:validator-dlq",
  queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/work-queue",
  maxRechecks,
});

const batchIdArb = fc.stringMatching(/^[A-Za-z0-9_.-]{1,20}$/);

describe("Property 18: Programación de cierre idempotente", () => {
  it("crea a lo sumo un schedule por (batchId, checkCount), nunca propaga ConflictException y acota el total por lote", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 6 }),
        fc.array(batchIdArb, { minLength: 1, maxLength: 4 }),
        fc.array(
          fc.record({
            batchIndex: fc.nat(),
            checkCount: fc.integer({ min: 0, max: 6 }),
            runAtOffsetSeconds: fc.integer({ min: -3600, max: 86_400 }),
          }),
          { maxLength: 60 },
        ),
        async (maxRechecks, batchIds, calls) => {
          const client = new FakeSchedulerClient();
          const scheduler = new EventBridgeBatchCloseScheduler(
            client as never,
            buildConfig(maxRechecks),
            () => FIXED_NOW,
          );
          const expectedKeys = new Set<string>();
          let expectedConflicts = 0;

          for (const call of calls) {
            const batchId = batchIds[call.batchIndex % batchIds.length];
            const runAt = new Date(FIXED_NOW.getTime() + call.runAtOffsetSeconds * 1000);
            const inRange = call.checkCount <= maxRechecks;

            if (!inRange) {
              await expect(
                scheduler.scheduleCheck(batchId, call.checkCount, runAt),
              ).rejects.toBeInstanceOf(RangeError);
              continue;
            }

            // Un conflicto simulado nunca debe propagarse.
            await expect(
              scheduler.scheduleCheck(batchId, call.checkCount, runAt),
            ).resolves.toBeUndefined();
            const key = `${batchId}#${call.checkCount}`;
            if (expectedKeys.has(key)) expectedConflicts += 1;
            expectedKeys.add(key);
          }

          // A lo sumo un schedule por (batchId, checkCount).
          expect(client.created.size).toBe(expectedKeys.size);
          expect(client.conflictCount).toBe(expectedConflicts);

          // Total por lote ≤ maxRechecks + 1.
          const perBatch = new Map<string, number>();
          for (const key of expectedKeys) {
            const batchId = key.slice(0, key.lastIndexOf("#"));
            perBatch.set(batchId, (perBatch.get(batchId) ?? 0) + 1);
          }
          for (const total of perBatch.values()) {
            expect(total).toBeLessThanOrEqual(maxRechecks + 1);
          }
        },
      ),
      { numRuns: MIN_RUNS },
    );
  });

  it("las invocaciones concurrentes duplicadas resuelven sin error y crean un único schedule", async () => {
    await fc.assert(
      fc.asyncProperty(
        batchIdArb,
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 2, max: 10 }),
        async (batchId, checkCount, parallelCalls) => {
          const client = new FakeSchedulerClient();
          const scheduler = new EventBridgeBatchCloseScheduler(
            client as never,
            buildConfig(5),
            () => FIXED_NOW,
          );

          const results = await Promise.allSettled(
            Array.from({ length: parallelCalls }, () =>
              scheduler.scheduleCheck(batchId, checkCount, FIXED_NOW),
            ),
          );

          expect(results.every((result) => result.status === "fulfilled")).toBe(true);
          expect(client.created.size).toBe(1);
          expect(client.conflictCount).toBe(parallelCalls - 1);
        },
      ),
      { numRuns: MIN_RUNS },
    );
  });
});

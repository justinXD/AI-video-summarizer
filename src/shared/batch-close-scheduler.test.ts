/** Pruebas unitarias de `EventBridgeBatchCloseScheduler` con un cliente de Scheduler falso. */
import { ConflictException, type CreateScheduleCommand } from "@aws-sdk/client-scheduler";
import { describe, expect, it } from "vitest";

import {
  EventBridgeBatchCloseScheduler,
  MIN_LEAD_SECONDS,
  buildScheduleName,
  formatAtExpression,
  type EventBridgeBatchCloseSchedulerConfig,
} from "./batch-close-scheduler.ts";

const NOW = new Date("2025-01-01T10:00:00.000Z");
const MAX_RECHECKS = 6;
const CONFIG: EventBridgeBatchCloseSchedulerConfig = {
  groupName: "video-summarizer-batch-close",
  targetArn: "arn:aws:lambda:us-east-1:111111111111:function:check",
  roleArn: "arn:aws:iam::111111111111:role/scheduler",
  deadLetterArn: "arn:aws:sqs:us-east-1:111111111111:validator-dlq",
  queueUrl: "https://sqs.us-east-1.amazonaws.com/111111111111/work",
  maxRechecks: MAX_RECHECKS,
};

function conflict(): ConflictException {
  return new ConflictException({
    message: "Schedule already exists",
    $metadata: {},
  } as never);
}

function setup(sendImpl?: (command: CreateScheduleCommand) => Promise<unknown>) {
  const commands: CreateScheduleCommand[] = [];
  const client = {
    send: async (command: CreateScheduleCommand) => {
      commands.push(command);
      return sendImpl === undefined ? {} : sendImpl(command);
    },
  };
  const scheduler = new EventBridgeBatchCloseScheduler(
    client as unknown as ConstructorParameters<typeof EventBridgeBatchCloseScheduler>[0],
    CONFIG,
    () => NOW,
  );
  return { scheduler, commands };
}

describe("buildScheduleName", () => {
  it("is deterministic per (batchId, checkCount)", () => {
    expect(buildScheduleName("abc-123", 2)).toBe("batch-abc-123-c2");
    expect(buildScheduleName("abc-123", 2)).toBe(buildScheduleName("abc-123", 2));
    expect(buildScheduleName("abc-123", 2)).not.toBe(buildScheduleName("abc-123", 3));
  });

  it("rejects batch ids with unsafe characters or excessive length", () => {
    expect(() => buildScheduleName("a/b", 0)).toThrow(RangeError);
    expect(() => buildScheduleName("", 0)).toThrow(RangeError);
    expect(() => buildScheduleName("x".repeat(41), 0)).toThrow(RangeError);
  });
});

describe("formatAtExpression", () => {
  it("formats UTC without milliseconds", () => {
    expect(formatAtExpression(new Date("2025-03-04T05:06:07.890Z"))).toBe(
      "at(2025-03-04T05:06:07)",
    );
  });
});

describe("EventBridgeBatchCloseScheduler.scheduleCheck", () => {
  it("creates a one-time schedule with a BATCH_CHECK payload (Requirement 8.2)", async () => {
    const { scheduler, commands } = setup();
    const runAt = new Date(NOW.getTime() + 600_000);

    await scheduler.scheduleCheck("batch-1", 0, runAt);

    expect(commands).toHaveLength(1);
    const input = commands[0]!.input;
    expect(input.Name).toBe("batch-batch-1-c0");
    expect(input.GroupName).toBe(CONFIG.groupName);
    expect(input.ScheduleExpression).toBe("at(2025-01-01T10:10:00)");
    expect(input.ActionAfterCompletion).toBe("DELETE");
    expect(input.Target?.Arn).toBe(CONFIG.targetArn);
    expect(input.Target?.DeadLetterConfig?.Arn).toBe(CONFIG.deadLetterArn);
    expect(JSON.parse(input.Target?.Input ?? "{}")).toEqual({
      mode: "BATCH_CHECK",
      batchId: "batch-1",
      checkCount: 0,
      queueUrl: CONFIG.queueUrl,
    });
  });

  it("moves a past runAt to the minimum lead time", async () => {
    const { scheduler, commands } = setup();

    await scheduler.scheduleCheck("batch-1", 1, new Date(NOW.getTime() - 3_600_000));

    const expected = new Date(NOW.getTime() + MIN_LEAD_SECONDS * 1000);
    expect(commands[0]!.input.ScheduleExpression).toBe(formatAtExpression(expected));
  });

  it("treats ConflictException as success (Requirement 8.3)", async () => {
    const { scheduler, commands } = setup(async () => {
      throw conflict();
    });

    await expect(scheduler.scheduleCheck("batch-1", 0, NOW)).resolves.toBeUndefined();
    expect(commands).toHaveLength(1);
  });

  it("uses the same schedule name for duplicate calls so the service deduplicates", async () => {
    const { scheduler, commands } = setup();

    await scheduler.scheduleCheck("batch-1", 2, NOW);
    await scheduler.scheduleCheck("batch-1", 2, NOW);

    expect(commands[0]!.input.Name).toBe(commands[1]!.input.Name);
  });

  it("propagates errors other than ConflictException", async () => {
    const { scheduler } = setup(async () => {
      throw new Error("ThrottlingException");
    });

    await expect(scheduler.scheduleCheck("batch-1", 0, NOW)).rejects.toThrow("ThrottlingException");
  });

  describe("checkCount bounds (Requirement 8.3)", () => {
    it.each([0, 1, MAX_RECHECKS])("accepts checkCount %i", async (checkCount) => {
      const { scheduler, commands } = setup();

      await scheduler.scheduleCheck("batch-1", checkCount, NOW);

      expect(commands).toHaveLength(1);
    });

    it.each([-1, MAX_RECHECKS + 1, 1.5, Number.NaN])(
      "rejects checkCount %s without calling the service",
      async (checkCount) => {
        const { scheduler, commands } = setup();

        await expect(scheduler.scheduleCheck("batch-1", checkCount, NOW)).rejects.toThrow(
          RangeError,
        );
        expect(commands).toHaveLength(0);
      },
    );

    it("allows at most maxRechecks + 1 distinct schedules per batch", async () => {
      const { scheduler, commands } = setup();

      for (let checkCount = 0; checkCount <= MAX_RECHECKS + 3; checkCount++) {
        await scheduler.scheduleCheck("batch-1", checkCount, NOW).catch(() => undefined);
      }

      expect(new Set(commands.map((command) => command.input.Name)).size).toBe(MAX_RECHECKS + 1);
    });
  });

  it("rejects an invalid runAt date", async () => {
    const { scheduler, commands } = setup();

    await expect(scheduler.scheduleCheck("batch-1", 0, new Date(Number.NaN))).rejects.toThrow(
      RangeError,
    );
    expect(commands).toHaveLength(0);
  });
});

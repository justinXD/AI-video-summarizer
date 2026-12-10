import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS, resolveConfig } from "../lib/config.ts";
import { BatchStateTable } from "../lib/constructs/batch-state-table.ts";
import { EncryptionKey } from "../lib/constructs/encryption-key.ts";
import { Lambdas } from "../lib/constructs/lambdas.ts";
import { Notifications } from "../lib/constructs/notifications.ts";
import { StorageBuckets } from "../lib/constructs/storage-buckets.ts";
import { WorkQueues } from "../lib/constructs/work-queues.ts";

const SCHEDULER_ROLE_ARN = "arn:aws:iam::123456789012:role/scheduler-role";

interface Built {
  readonly template: Template;
  readonly assemblyDir: string;
}

function build(): Built {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Test", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const { key } = new EncryptionKey(stack, "Cmk");
  const buckets = new StorageBuckets(stack, "Buckets", { encryptionKey: key });
  const queues = new WorkQueues(stack, "Queues", { encryptionKey: key });
  const { table } = new BatchStateTable(stack, "State", { encryptionKey: key });
  const { topic } = new Notifications(stack, "Notif", {
    encryptionKey: key,
    notificationEmailSecretName: "video-summarizer/notification-email",
    notificationEmailSecretKey: "email",
    workDlq: queues.workDlq,
    validatorDlq: queues.validatorDlq,
  });
  new Lambdas(stack, "Lambdas", {
    config: resolveConfig({}),
    encryptionKey: key,
    buckets,
    queues,
    batchStateTable: table,
    notificationTopic: topic,
    scheduler: {
      scheduleGroupName: "video-summarizer-batch-close",
      schedulerRoleArn: SCHEDULER_ROLE_ARN,
    },
  });
  return { template: Template.fromStack(stack), assemblyDir: app.synth().directory };
}

type LambdaResource = ReturnType<Template["findResources"]>[string];

describe("Lambdas construct", () => {
  const { template, assemblyDir } = build();
  const functions = Object.values(template.findResources("AWS::Lambda::Function")).filter(
    (fn) =>
      fn.Properties.Environment?.Variables?.WORK_QUEUE_URL !== undefined ||
      fn.Properties.Environment?.Variables?.TRANSCRIPTS_BUCKET !== undefined,
  );
  const envOf = (variable: string) =>
    functions.find((fn) => variable in (fn.Properties.Environment?.Variables ?? {}))?.Properties;

  const assetHashOf = (fn: LambdaResource): string =>
    String(fn.Properties.Code.S3Key).replace(/\.zip$/, "");
  const assetDirOf = (fn: LambdaResource): string =>
    path.join(assemblyDir, `asset.${assetHashOf(fn)}`);

  const listFiles = (dir: string, prefix = ""): string[] =>
    readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? listFiles(dir, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
    );

  it("crea tres funciones Node 24 arm64 con rol propio", () => {
    expect(functions).toHaveLength(3);
    for (const fn of functions) {
      expect(fn.Properties.Runtime).toBe("nodejs24.x");
      expect(fn.Properties.Architectures).toEqual(["arm64"]);
    }
    const roles = new Set(functions.map((fn) => JSON.stringify(fn.Properties.Role)));
    expect(roles.size).toBe(3);
  });

  it("handlers apuntan al shim index de cada función", () => {
    expect(functions.map((fn) => fn.Properties.Handler).sort()).toEqual([
      "src/lambdas/check-queue-drained/index.handler",
      "src/lambdas/summarize-transcript/index.handler",
      "src/lambdas/validate-and-enqueue/index.handler",
    ]);
  });

  it("las tres funciones comparten un único asset de directorio sin JS transpilado", () => {
    const assetDirs = new Set(functions.map(assetDirOf));
    expect(assetDirs.size).toBe(1);
    const [assetDir] = [...assetDirs];
    expect(existsSync(assetDir!)).toBe(true);
    const files = listFiles(assetDir!);
    expect(JSON.parse(readFileSync(path.join(assetDir!, "package.json"), "utf8"))).toEqual({
      type: "module",
    });
    const scripts = files.filter((file) => /\.(m?js|cjs)$/.test(file)).sort();
    expect(scripts).toEqual([
      "src/lambdas/check-queue-drained/index.mjs",
      "src/lambdas/summarize-transcript/index.mjs",
      "src/lambdas/validate-and-enqueue/index.mjs",
    ]);
    for (const shim of scripts) {
      expect(readFileSync(path.join(assetDir!, shim), "utf8")).toBe(
        'export { handler } from "./handler.ts";\n',
      );
    }
    expect(files).toContain("lib/config.ts");
    expect(files).toContain("src/lambdas/summarize-transcript/handler.ts");
    expect(files.filter((file) => file.endsWith(".test.ts"))).toEqual([]);
    expect(files.some((file) => file.includes("node_modules") || file.includes("cdk.out"))).toBe(
      false,
    );
  });

  it("el hash del asset es estable entre síntesis", () => {
    const again = Object.values(build().template.findResources("AWS::Lambda::Function"));
    const hashesOf = (resources: typeof functions) => new Set(resources.map(assetHashOf));
    expect(hashesOf(again.filter((fn) => fn.Properties.Handler?.startsWith("src/")))).toEqual(
      hashesOf(functions),
    );
  });

  it("SummarizeTranscript: timeout 900 s y variables exactas", () => {
    const props = envOf("TRANSCRIPTS_BUCKET");
    expect(props.Timeout).toBe(900);
    expect(Object.keys(props.Environment.Variables).sort()).toEqual(
      [
        "DEADLINE_SAFETY_MS",
        "MAP_CONCURRENCY",
        "MAP_MAX_OUTPUT_TOKENS",
        "MAP_MODEL_ID",
        "REDUCE_MAX_OUTPUT_TOKENS",
        "REDUCE_MODEL_ID",
        "SINGLE_PASS_MAX_TOKENS",
        "SUMMARIES_BUCKET",
        "TRANSCRIPTS_BUCKET",
      ].sort(),
    );
    expect(props.Environment.Variables.MAP_MODEL_ID).toBe(CONFIG_DEFAULTS.mapModelId);
    expect(props.Environment.Variables.MAP_MAX_OUTPUT_TOKENS).toBe("4000");
    expect(props.Environment.Variables.REDUCE_MAX_OUTPUT_TOKENS).toBe("16000");
  });

  it("ValidateAndEnqueue y CheckQueueDrained exponen las variables que leen los handlers", () => {
    expect(Object.keys(envOf("VALIDATOR_DLQ_ARN").Environment.Variables).sort()).toEqual(
      [
        "BATCH_STATE_TABLE_NAME",
        "CHECK_QUEUE_DRAINED_ARN",
        "MAX_RECHECKS",
        "QUIET_PERIOD_SECONDS",
        "SCHEDULER_ROLE_ARN",
        "SCHEDULE_GROUP_NAME",
        "SUMMARIES_BUCKET_NAME",
        "VALIDATOR_DLQ_ARN",
        "WORK_QUEUE_URL",
      ].sort(),
    );
    const check = envOf("SCHEDULER_TARGET_ARN");
    expect(Object.keys(check.Environment.Variables).sort()).toEqual(
      [
        "BATCH_STATE_TABLE_NAME",
        "MAX_RECHECKS",
        "NOTIFICATION_TOPIC_ARN",
        "QUIET_PERIOD_SECONDS",
        "SCHEDULER_DLQ_ARN",
        "SCHEDULER_ROLE_ARN",
        "SCHEDULER_TARGET_ARN",
        "SCHEDULE_GROUP_NAME",
        "WORK_QUEUE_URL",
      ].sort(),
    );
    expect(JSON.stringify(check.Environment.Variables.SCHEDULER_TARGET_ARN)).toContain(
      ":function:video-summarizer-check-queue-drained",
    );
  });

  it("reintentos asíncronos y destino de fallos hacia validatorDlq", () => {
    template.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      MaximumRetryAttempts: 2,
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
    });
  });

  it("logs con retención y sin comodines de acción", () => {
    template.resourceCountIs("AWS::Logs::LogGroup", 3);
    template.hasResourceProperties("AWS::Logs::LogGroup", { RetentionInDays: 30 });
    const policies = JSON.stringify(template.findResources("AWS::IAM::Policy"));
    expect(policies).toContain("bedrock:InvokeModel");
    expect(policies).not.toContain("bedrock:InvokeModelWithResponseStream");
    expect(policies).not.toMatch(/"Action":"\*"/);
    expect(policies).toContain("scheduler.amazonaws.com");
  });
});

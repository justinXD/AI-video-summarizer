import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "../lib/config.ts";
import { BatchStateTable } from "../lib/constructs/batch-state-table.ts";
import { EncryptionKey } from "../lib/constructs/encryption-key.ts";
import { Lambdas } from "../lib/constructs/lambdas.ts";
import { Notifications } from "../lib/constructs/notifications.ts";
import { VideoStateMachine } from "../lib/constructs/state-machine.ts";
import { StorageBuckets } from "../lib/constructs/storage-buckets.ts";
import { WorkQueues } from "../lib/constructs/work-queues.ts";

interface AslState {
  Type: string;
  Next?: string;
  Default?: string;
  Choices?: { Condition: string; Next: string }[];
  Catch?: { ErrorEquals: string[]; Next: string }[];
  Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[];
  TimeoutSeconds?: number;
  Arguments?: Record<string, unknown>;
  Resource?: string;
  [key: string]: unknown;
}

interface Asl {
  QueryLanguage: string;
  StartAt: string;
  TimeoutSeconds: number;
  States: Record<string, AslState>;
}

function build(): Template {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "Test", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const config = resolveConfig({});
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
  const lambdas = new Lambdas(stack, "Lambdas", {
    config,
    encryptionKey: key,
    buckets,
    queues,
    batchStateTable: table,
    notificationTopic: topic,
    scheduler: {
      scheduleGroupName: "video-summarizer-batch-close",
      schedulerRoleArn: "arn:aws:iam::123456789012:role/scheduler-role",
    },
  });
  new VideoStateMachine(stack, "Sfn", {
    config,
    encryptionKey: key,
    buckets,
    queues,
    batchStateTable: table,
    lambdas,
  });
  return Template.fromStack(stack);
}

/** Resolves `Fn::Join`/`Ref` tokens to a readable string so the ASL can be inspected. */
function renderDefinition(template: Template): { asl: Asl; text: string } {
  const [machine] = Object.values(template.findResources("AWS::StepFunctions::StateMachine"));
  const definition = machine?.Properties.DefinitionString as { "Fn::Join": [string, unknown[]] };
  const text = definition["Fn::Join"][1]
    .map((part) => (typeof part === "string" ? part : "<TOKEN>"))
    .join("");
  return { asl: JSON.parse(text) as Asl, text };
}

/** Collects every `{% ... %}` string found anywhere in the ASL, with its JSON path. */
function collectJsonataExpressions(node: unknown, path = ""): { path: string; expr: string }[] {
  if (typeof node === "string") {
    return /^\{%[\s\S]*%\}$/.test(node.trim()) ? [{ path, expr: node.trim().slice(2, -2) }] : [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => collectJsonataExpressions(item, `${path}/${index}`));
  }
  if (node !== null && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) =>
      collectJsonataExpressions(value, `${path}/${key}`),
    );
  }
  return [];
}

/** Removes string literals so their contents are not mistaken for code. */
const stripStringLiterals = (expr: string): string =>
  expr.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');

/** An object literal key not wrapped in quotes, e.g. `{mode: 1}` or `, jobName: $x`. */
const UNQUOTED_OBJECT_KEY = /[{,]\s*[A-Za-z_]\w*\s*:/;

describe("JSONata de la definición", () => {
  it("no contiene literales de objeto con claves sin comillas (Step Functions los rechaza)", () => {
    const { asl } = renderDefinition(build());
    const expressions = collectJsonataExpressions(asl);
    expect(expressions.length).toBeGreaterThan(10);
    const offenders = expressions
      .filter(({ expr }) => UNQUOTED_OBJECT_KEY.test(stripStringLiterals(expr)))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("el detector reconoce claves sin comillas y acepta claves entre comillas", () => {
    expect(UNQUOTED_OBJECT_KEY.test(stripStringLiterals("{mode: 'X', a: 1}"))).toBe(true);
    expect(UNQUOTED_OBJECT_KEY.test(stripStringLiterals('{"mode": "X", "a": "b: c"}'))).toBe(false);
    expect(UNQUOTED_OBJECT_KEY.test(stripStringLiterals("$a ? $b : $c"))).toBe(false);
  });
});

describe("VideoStateMachine", () => {
  let template: Template;
  let asl: Asl;
  let text: string;

  beforeAll(() => {
    template = build();
    ({ asl, text } = renderDefinition(template));
  });

  it("es Standard con timeout global de 3 horas y logging ERROR sin datos de ejecución", () => {
    template.hasResourceProperties("AWS::StepFunctions::StateMachine", {
      StateMachineType: "STANDARD",
      LoggingConfiguration: { Level: "ERROR", IncludeExecutionData: false },
    });
    expect(asl.TimeoutSeconds).toBe(10_800);
    template.hasResourceProperties("AWS::Logs::LogGroup", { RetentionInDays: 30 });
  });

  it("define los 12 estados del diseño más MarkPending y MarkBatchActivity", () => {
    expect(Object.keys(asl.States).sort()).toEqual(
      [
        "MarkPending",
        "MarkBatchActivity",
        "StartTranscription",
        "WaitTranscription",
        "GetTranscription",
        "CheckTranscriptionStatus",
        "SummarizeTranscript",
        "RecordFailure",
        "CheckQueueDrained",
        "NeedsRecheck",
        "WaitQuietPeriod",
        "IsFailed",
        "Succeeded",
        "Failed",
      ].sort(),
    );
    expect(asl.StartAt).toBe("MarkPending");
    expect(asl.States.MarkBatchActivity!.Next).toBe("StartTranscription");
  });

  describe("MarkPending y MarkBatchActivity", () => {
    const transient = [
      "DynamoDb.ProvisionedThroughputExceededException",
      "DynamoDb.InternalServerErrorException",
      "States.Timeout",
    ];

    it("MarkPending actualiza el video con claves y condición correctas", () => {
      const state = asl.States.MarkPending!;
      expect(state.Resource).toMatch(/:states:::aws-sdk:dynamodb:updateItem$/);
      expect(state.Next).toBe("MarkBatchActivity");
      expect(state.Arguments).toMatchObject({
        Key: {
          pk: { S: '{% "BATCH#" & $states.input.video.batchId %}' },
          sk: { S: '{% "VIDEO#" & $states.input.video.jobName %}' },
        },
        UpdateExpression: "SET #status = :pending, updatedAt = :now REMOVE errorName",
        ConditionExpression: "#status IN (:pending, :failed)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":pending": { S: "PENDING" },
          ":failed": { S: "FAILED" },
          ":now": { S: "{% $now() %}" },
        },
      });
      expect(state.Output).toBe("{% $states.input %}");
    });

    it("MarkBatchActivity avanza lastActivityAt sin retroceder ni tocar el estado del lote", () => {
      const state = asl.States.MarkBatchActivity!;
      expect(state.Arguments).toMatchObject({
        Key: {
          pk: { S: '{% "BATCH#" & $states.input.video.batchId %}' },
          sk: { S: "META" },
        },
        UpdateExpression: "SET lastActivityAt = :now",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(lastActivityAt) OR lastActivityAt < :now)",
      });
      expect(JSON.stringify(state.Arguments)).not.toContain("#status");
      expect(state.Output).toBe("{% $states.input %}");
    });

    it.each([
      ["MarkPending", "MarkBatchActivity"],
      ["MarkBatchActivity", "StartTranscription"],
    ])(
      "%s continúa ante ConditionalCheckFailedException y falla hacia RecordFailure",
      (name, next) => {
        const catches = asl.States[name]!.Catch!;
        expect(catches[0]).toMatchObject({
          ErrorEquals: ["DynamoDb.ConditionalCheckFailedException"],
          Next: next,
          Output: "{% $states.input %}",
        });
        expect(catches[1]).toMatchObject({ ErrorEquals: ["States.ALL"], Next: "RecordFailure" });
        expect(catches).toHaveLength(2);
      },
    );

    it.each(["MarkPending", "MarkBatchActivity"])("%s reintenta errores transitorios", (name) => {
      const state = asl.States[name]!;
      const retried = state.Retry!.flatMap((r) => r.ErrorEquals);
      expect(retried).toEqual(expect.arrayContaining(transient));
      expect(retried).not.toContain("DynamoDb.ConditionalCheckFailedException");
      expect(state.Retry![0]).toMatchObject({ MaxAttempts: 5, BackoffRate: 2 });
      expect(state.TimeoutSeconds).toBe(30);
    });

    it("el rol solo puede hacer dynamodb:UpdateItem sobre la tabla, sin índices ni comodines", () => {
      const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
        (policy) =>
          policy.Properties.PolicyDocument.Statement as {
            Action: string | string[];
            Resource: unknown;
          }[],
      );
      const dynamo = statements.filter((s) =>
        (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a) => a.startsWith("dynamodb:")),
      );
      const sfnDynamo = dynamo.filter((s) => s.Action === "dynamodb:UpdateItem");
      expect(sfnDynamo.length).toBeGreaterThan(0);
      for (const statement of sfnDynamo) {
        expect(statement.Resource).toEqual({
          "Fn::GetAtt": [expect.stringMatching(/Table/), "Arn"],
        });
      }
      expect(JSON.stringify(sfnDynamo)).not.toMatch(/\*|index/);
    });
  });

  it("StartTranscription usa la integración SDK sin diarización ni identificación de idioma", () => {
    const state = asl.States.StartTranscription!;
    expect(state.Resource).toMatch(/:states:::aws-sdk:transcribe:startTranscriptionJob$/);
    expect(state.Arguments).toMatchObject({
      TranscriptionJobName: "{% $states.input.video.jobName %}",
      LanguageCode: "es-US",
    });
    expect(state.Arguments).not.toHaveProperty("Settings");
    expect(text).not.toContain("ShowSpeakerLabels");
    expect(text).not.toContain("IdentifyLanguage");
    expect(JSON.stringify(state.Arguments)).toContain("transcripts/");
    expect(state.Catch).toContainEqual(
      expect.objectContaining({
        ErrorEquals: ["Transcribe.ConflictException"],
        Next: "WaitTranscription",
      }),
    );
  });

  it("sondea cada 60 s con un máximo de 90 intentos", () => {
    expect(asl.States.WaitTranscription).toMatchObject({ Seconds: 60, Next: "GetTranscription" });
    const choices = asl.States.CheckTranscriptionStatus!.Choices!;
    expect(choices.map((c) => c.Next)).toEqual([
      "SummarizeTranscript",
      "RecordFailure",
      "RecordFailure",
    ]);
    expect(choices[2]!.Condition).toContain("$pollAttempts >= 90");
    expect(asl.States.CheckTranscriptionStatus!.Default).toBe("WaitTranscription");
  });

  it("SummarizeTranscript tiene timeout 930 s y los reintentos del diseño", () => {
    const state = asl.States.SummarizeTranscript!;
    expect(state.TimeoutSeconds).toBe(930);
    const retried = state.Retry!.flatMap((r) => r.ErrorEquals);
    expect(retried).toEqual(
      expect.arrayContaining([
        "Lambda.ServiceException",
        "Lambda.AWSLambdaException",
        "Lambda.SdkClientException",
        "Lambda.TooManyRequestsException",
        "ThrottledError",
      ]),
    );
    const throttled = state.Retry!.find((r) => r.ErrorEquals.includes("ThrottledError"));
    expect(throttled?.MaxAttempts).toBe(5);
    expect(
      state.Retry!.find((r) => r.ErrorEquals.includes("Lambda.TooManyRequestsException"))
        ?.MaxAttempts,
    ).toBe(20);
    const serviceRetries = state.Retry!.filter((r) =>
      r.ErrorEquals.includes("Lambda.ServiceException"),
    );
    expect(serviceRetries).toHaveLength(1);
    expect(serviceRetries[0]).toMatchObject({
      IntervalSeconds: 30,
      BackoffRate: 1.5,
      MaxDelaySeconds: 300,
    });
    expect(state.Next).toBe("CheckQueueDrained");
    expect(state.Catch?.[0]?.Next).toBe("RecordFailure");
  });

  it("RecordFailure envía a workDlq el cuerpo original con atributos de error", () => {
    const state = asl.States.RecordFailure!;
    expect(state.Resource).toMatch(/:states:::aws-sdk:sqs:sendMessage$/);
    const args = state.Arguments as {
      MessageBody: string;
      MessageAttributes: Record<string, unknown>;
    };
    expect(args.MessageBody).toBe("{% $string($video) %}");
    expect(Object.keys(args.MessageAttributes).sort()).toEqual([
      "ErrorCause",
      "ErrorName",
      "ExecutionId",
    ]);
    expect(JSON.stringify(args.MessageAttributes.ErrorCause)).toContain("$substring(");
    expect(JSON.stringify(args.MessageAttributes.ErrorCause)).toContain("1000");
    expect(state.Next).toBe("CheckQueueDrained");
  });

  it("CheckQueueDrained recibe el contrato VIDEO_RESULT y encadena el rechequeo", () => {
    const state = asl.States.CheckQueueDrained!;
    const payload = JSON.stringify(state.Arguments);
    for (const field of [
      "VIDEO_RESULT",
      "batchId",
      "jobName",
      "outcome",
      "errorName",
      "queueUrl",
      "recheckCount",
    ]) {
      expect(payload).toContain(field);
    }
    expect(state.Next).toBe("NeedsRecheck");
    expect(asl.States.NeedsRecheck!.Choices![0]).toMatchObject({ Next: "WaitQuietPeriod" });
    expect(asl.States.NeedsRecheck!.Choices![0]!.Condition).toContain("$recheckCount < 6");
    expect(asl.States.NeedsRecheck!.Default).toBe("IsFailed");
    expect(asl.States.WaitQuietPeriod).toMatchObject({
      Seconds: "{% $recheckAfterSeconds %}",
      Next: "CheckQueueDrained",
    });
    expect(asl.States.IsFailed!.Choices![0]!.Next).toBe("Failed");
    expect(asl.States.IsFailed!.Default).toBe("Succeeded");
  });

  it("el rol tiene permisos de mínimo privilegio", () => {
    const policies = Object.values(template.findResources("AWS::IAM::Policy"));
    const sfnPolicy = policies.find((policy) =>
      JSON.stringify(policy.Properties.PolicyDocument).includes("transcribe:StartTranscriptionJob"),
    );
    expect(sfnPolicy).toBeDefined();
    const sfnStatements = sfnPolicy!.Properties.PolicyDocument.Statement as {
      Action: string | string[];
      Resource: unknown;
    }[];
    const actions = sfnStatements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions).toEqual(
      expect.arrayContaining([
        "transcribe:StartTranscriptionJob",
        "transcribe:GetTranscriptionJob",
        "sqs:SendMessage",
        "s3:GetObject",
        "s3:PutObject",
        "lambda:InvokeFunction",
        "kms:Decrypt",
        "kms:GenerateDataKey",
      ]),
    );
    const wildcardResources = sfnStatements.filter((s) => s.Resource === "*");
    // Only CloudWatch Logs delivery APIs cannot be scoped to a resource.
    for (const statement of wildcardResources) {
      const list = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
      expect(list.every((action) => action.startsWith("logs:"))).toBe(true);
    }
    expect(JSON.stringify(sfnStatements)).not.toMatch(/"Action":"\*"/);
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: "transcribe:StartTranscriptionJob" }),
        ]),
      },
    });
  });
});

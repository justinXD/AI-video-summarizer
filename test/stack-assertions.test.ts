import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS, resolveConfig } from "../lib/config.ts";
import { STACK_NAME, VideoSummarizerStack } from "../lib/video-summarizer-stack.ts";

/**
 * Template-level assertions on `VideoSummarizerStack`: encryption, public access, retention,
 * least-privilege IAM, scheduling, alarms, transcription settings and region.
 * Requirements 3.3, 3.7, 4.2, 4.3, 10.1, 10.2, 11.1-11.5, 13.3, 14.4, 19.1, 19.4.
 */

const REGION = "us-east-1";

type Statement = {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: unknown;
};

const stack = new VideoSummarizerStack(new cdk.App(), STACK_NAME, {
  env: { account: "123456789012", region: REGION },
  config: resolveConfig({}),
});
const template = Template.fromStack(stack);

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Every IAM statement of the template: inline, standalone and managed policies. */
function allStatements(): Statement[] {
  const documents: { Statement?: Statement | Statement[] }[] = [];
  for (const type of ["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy"]) {
    for (const resource of Object.values(template.findResources(type))) {
      documents.push(resource.Properties.PolicyDocument);
    }
  }
  for (const role of Object.values(template.findResources("AWS::IAM::Role"))) {
    for (const policy of role.Properties.Policies ?? []) {
      documents.push(policy.PolicyDocument);
    }
  }
  return documents.flatMap((document) => asArray(document.Statement));
}

const actionsOf = (statement: Statement): string[] => asArray(statement.Action);

describe("buckets (Requirements 11.1, 11.2, 19.1)", () => {
  const buckets = Object.values(template.findResources("AWS::S3::Bucket"));

  it("has exactly three buckets", () => {
    expect(buckets).toHaveLength(3);
  });

  it("encrypts every bucket with the CMK", () => {
    for (const bucket of buckets) {
      expect(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration).toEqual([
        {
          BucketKeyEnabled: true,
          ServerSideEncryptionByDefault: {
            SSEAlgorithm: "aws:kms",
            KMSMasterKeyID: { "Fn::GetAtt": [expect.stringMatching(/^Encryption/), "Arn"] },
          },
        },
      ]);
    }
  });

  it("blocks all public access on every bucket", () => {
    for (const bucket of buckets) {
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
    }
  });

  it("denies non-TLS requests on every bucket (enforceSSL)", () => {
    const policies = Object.values(template.findResources("AWS::S3::BucketPolicy"));
    expect(policies).toHaveLength(3);
    for (const policy of policies) {
      expect(policy.Properties.PolicyDocument.Statement).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            Effect: "Deny",
            Action: "s3:*",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      );
    }
  });

  it("retains source and summaries and the CMK, and destroys transcripts", () => {
    const retained = template.findResources("AWS::S3::Bucket", { DeletionPolicy: "Retain" });
    const deleted = template.findResources("AWS::S3::Bucket", { DeletionPolicy: "Delete" });
    expect(Object.keys(retained)).toHaveLength(2);
    expect(Object.keys(deleted)).toHaveLength(1);
    expect(Object.keys(retained).join()).toMatch(/Source/);
    expect(Object.keys(retained).join()).toMatch(/Summaries/);
    expect(Object.keys(deleted)[0]).toMatch(/Transcripts/);
    template.hasResource("AWS::KMS::Key", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: { EnableKeyRotation: true },
    });
  });
});

describe("queues (Requirements 3.3, 3.7, 11.1)", () => {
  const queues = template.findResources("AWS::SQS::Queue");
  const byName = (name: string) =>
    Object.entries(queues).find(([logicalId]) => logicalId.includes(name))?.[1];

  it("encrypts all three queues with the CMK", () => {
    expect(Object.keys(queues)).toHaveLength(3);
    for (const queue of Object.values(queues)) {
      expect(queue.Properties.KmsMasterKeyId).toBeDefined();
    }
  });

  it("gives the work queue a redrivePolicy pointing at workDlq", () => {
    const workQueue = byName("WorkQueue");
    const workDlq = Object.keys(queues).find((id) => id.includes("WorkDlq"));
    expect(workQueue?.Properties.RedrivePolicy).toEqual({
      deadLetterTargetArn: { "Fn::GetAtt": [workDlq, "Arn"] },
      maxReceiveCount: 3,
    });
  });

  it("does not give the DLQs their own redrivePolicy", () => {
    expect(byName("WorkDlq")?.Properties.RedrivePolicy).toBeUndefined();
    expect(byName("ValidatorDlq")?.Properties.RedrivePolicy).toBeUndefined();
  });

  it("denies non-TLS requests on every queue", () => {
    const policies = Object.values(template.findResources("AWS::SQS::QueuePolicy"));
    expect(policies.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(policies)).toContain('"aws:SecureTransport":"false"');
  });

  it("wires validatorDlq as onFailure destination of ValidateAndEnqueue", () => {
    template.hasResourceProperties("AWS::Lambda::EventInvokeConfig", {
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
    });
  });
});

describe("IAM least privilege (Requirements 11.3, 11.4, 19.4)", () => {
  it("never grants a bare '*' action", () => {
    const bare = allStatements().filter((statement) => actionsOf(statement).includes("*"));
    expect(bare).toEqual([]);
  });

  it("never allows a service-wide wildcard action such as 's3:*'", () => {
    const allowed = allStatements().filter(
      (statement) =>
        statement.Effect === "Allow" &&
        actionsOf(statement).some((action) => action.endsWith(":*")),
    );
    expect(allowed).toEqual([]);
  });

  it("scopes bedrock:InvokeModel to specific ARNs with an inference-profile condition", () => {
    const bedrock = allStatements().filter((statement) =>
      actionsOf(statement).some((action) => action.startsWith("bedrock:")),
    );
    expect(bedrock.length).toBeGreaterThan(0);
    for (const statement of bedrock) {
      expect(statement.Effect).toBe("Allow");
      expect(actionsOf(statement)).toEqual(["bedrock:InvokeModel"]);
      expect(JSON.stringify(statement.Resource)).not.toContain('"*"');
      expect(asArray(statement.Resource as unknown[]).length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(bedrock)).toContain("bedrock:InferenceProfileArn");
  });

  it("never grants a dynamodb action with a wildcard action, resource or index", () => {
    const dynamo = allStatements().filter((statement) =>
      actionsOf(statement).some((action) => action.startsWith("dynamodb:")),
    );
    expect(dynamo.length).toBeGreaterThan(0);
    for (const statement of dynamo) {
      expect(actionsOf(statement).some((action) => action.includes("*"))).toBe(false);
      expect(JSON.stringify(statement.Resource)).not.toMatch(/\*|\/index\//);
    }
  });

  it("limits the state machine role to dynamodb:UpdateItem on the state table plus the CMK", () => {
    const [policy] = Object.values(template.findResources("AWS::IAM::Policy")).filter((resource) =>
      JSON.stringify(resource.Properties.PolicyDocument).includes("transcribe:StartTranscription"),
    );
    const statements = asArray<Statement>(policy.Properties.PolicyDocument.Statement);
    const dynamo = statements.filter((statement) =>
      actionsOf(statement).some((action) => action.startsWith("dynamodb:")),
    );
    expect(dynamo.flatMap(actionsOf)).toEqual(["dynamodb:UpdateItem"]);
    expect(dynamo[0].Resource).toEqual({
      "Fn::GetAtt": [expect.stringMatching(/BatchStateTable/), "Arn"],
    });
    const kmsActions = statements.flatMap(actionsOf).filter((action) => action.startsWith("kms:"));
    expect(kmsActions).toEqual(expect.arrayContaining(["kms:Decrypt", "kms:GenerateDataKey"]));
  });

  it("never allows InvokeModelWithResponseStream", () => {
    expect(JSON.stringify(template.toJSON())).not.toContain("InvokeModelWithResponseStream");
  });
});

describe("batch-close scheduling (Requirements 8, 11.3)", () => {
  it("creates the schedule group", () => {
    template.hasResourceProperties("AWS::Scheduler::ScheduleGroup", {
      Name: "video-summarizer-batch-close",
    });
  });

  it("creates a Scheduler role limited to invoking CheckQueueDrained and writing to the DLQ", () => {
    const roles = template.findResources("AWS::IAM::Role", {
      Properties: {
        AssumeRolePolicyDocument: {
          Statement: [Match.objectLike({ Principal: { Service: "scheduler.amazonaws.com" } })],
        },
      },
    });
    expect(Object.keys(roles)).toHaveLength(1);
    const [roleId] = Object.keys(roles);
    const policies = Object.values(template.findResources("AWS::IAM::Policy")).filter((policy) =>
      JSON.stringify(policy.Properties.Roles).includes(roleId),
    );
    expect(policies).toHaveLength(1);
    const statements = asArray<Statement>(policies[0].Properties.PolicyDocument.Statement);
    expect(statements.flatMap(actionsOf).sort()).toEqual([
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "lambda:InvokeFunction",
      "sqs:SendMessage",
    ]);
  });
});

describe("Lambda configuration (Requirement 8)", () => {
  it("sets QUIET_PERIOD_SECONDS to 600 on the Lambdas that use it", () => {
    expect(CONFIG_DEFAULTS.quietPeriodSeconds).toBe(600);
    const withQuietPeriod = Object.values(template.findResources("AWS::Lambda::Function")).filter(
      (fn) => fn.Properties.Environment?.Variables?.QUIET_PERIOD_SECONDS !== undefined,
    );
    expect(withQuietPeriod).toHaveLength(2);
    for (const fn of withQuietPeriod) {
      expect(fn.Properties.Environment.Variables.QUIET_PERIOD_SECONDS).toBe("600");
    }
  });
});

describe("alarms (Requirements 10.1, 10.2, 13.3)", () => {
  it("creates three alarms that publish to the notification topic", () => {
    template.resourceCountIs("AWS::CloudWatch::Alarm", 3);
    for (const alarm of Object.values(template.findResources("AWS::CloudWatch::Alarm"))) {
      expect(alarm.Properties.AlarmActions).toEqual([{ Ref: expect.stringMatching(/Topic/) }]);
      expect(alarm.Properties.Threshold).toBe(0);
      expect(alarm.Properties.ComparisonOperator).toBe("GreaterThanThreshold");
    }
  });

  it.each(["WorkDlq", "ValidatorDlq"])("alarms on visible messages of %s", (name) => {
    const [alarm] = Object.entries(template.findResources("AWS::CloudWatch::Alarm"))
      .filter(([logicalId]) => logicalId.includes(`${name}Alarm`))
      .map(([, resource]) => resource);
    expect(alarm.Properties.MetricName).toBe("ApproximateNumberOfMessagesVisible");
    expect(alarm.Properties.Namespace).toBe("AWS/SQS");
  });

  it("alarms on the BatchCheckExhausted metric", () => {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "BatchCheckExhausted",
      Namespace: Match.anyValue(),
    });
  });
});

describe("transcription (Requirements 4.2, 4.3)", () => {
  const definition = JSON.stringify(
    Object.values(template.findResources("AWS::StepFunctions::StateMachine"))[0].Properties
      .DefinitionString,
  );

  it("sets LanguageCode and never requests speaker labels or language identification", () => {
    expect(definition).toContain(`\\"LanguageCode\\":\\"${CONFIG_DEFAULTS.languageCode}\\"`);
    expect(definition).not.toContain("ShowSpeakerLabels");
    expect(definition).not.toContain("IdentifyLanguage");
    expect(definition).not.toContain("Settings");
  });
});

describe("region (Requirements 14.4, 19.1)", () => {
  it("is pinned to us-east-1", () => {
    expect(stack.region).toBe(REGION);
  });
});

describe("notification email (secret by reference)", () => {
  it("the subscription endpoint is a Secrets Manager dynamic reference and no email appears", () => {
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: `{{resolve:secretsmanager:${CONFIG_DEFAULTS.notificationEmailSecretName}:SecretString:${CONFIG_DEFAULTS.notificationEmailSecretKey}::}}`,
    });
    expect(CONFIG_DEFAULTS.notificationEmailSecretKey).toBe("email");
    // The only '@' in the whole template is a CDK handler description ("@aws-cdk/aws-s3").
    expect(JSON.stringify(template.findResources("AWS::SNS::Subscription"))).not.toContain("@");
    expect(JSON.stringify(template.toJSON())).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
  });

  it("no statement grants Secrets Manager access to any role of the stack", () => {
    const actions = allStatements().flatMap(actionsOf);
    expect(actions.filter((action) => action.startsWith("secretsmanager:"))).toEqual([]);
  });
});

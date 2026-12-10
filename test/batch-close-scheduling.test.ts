import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as kms from "aws-cdk-lib/aws-kms";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { describe, expect, it } from "vitest";
import {
  BATCH_CLOSE_SCHEDULE_GROUP_NAME,
  BatchCloseScheduling,
} from "../lib/constructs/batch-close-scheduling.ts";
import { CHECK_QUEUE_DRAINED_FUNCTION_NAME } from "../lib/constructs/lambdas.ts";

function synth(): Template {
  const stack = new Stack(new App(), "Test");
  const key = new kms.Key(stack, "Key");
  const dlq = new sqs.Queue(stack, "Dlq", { encryptionMasterKey: key });
  new BatchCloseScheduling(stack, "Scheduling", { validatorDlq: dlq, encryptionKey: key });
  return Template.fromStack(stack);
}

describe("BatchCloseScheduling", () => {
  const template = synth();

  it("creates the schedule group with the fixed name", () => {
    template.resourceCountIs("AWS::Scheduler::ScheduleGroup", 1);
    template.hasResourceProperties("AWS::Scheduler::ScheduleGroup", {
      Name: BATCH_CLOSE_SCHEDULE_GROUP_NAME,
    });
  });

  it("creates a role assumable only by scheduler.amazonaws.com", () => {
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: "sts:AssumeRole",
            Principal: { Service: "scheduler.amazonaws.com" },
          }),
        ],
      },
    });
  });

  it("grants only invoke on CheckQueueDrained, SendMessage on the DLQ and KMS", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    const statements = Object.values(policies).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement as Array<Record<string, unknown>>,
    );
    const actions = statements.flatMap((statement) => statement.Action as string | string[]);
    expect([...actions].sort()).toEqual([
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "lambda:InvokeFunction",
      "sqs:SendMessage",
    ]);

    const invoke = statements.find((statement) => statement.Action === "lambda:InvokeFunction");
    expect(JSON.stringify(invoke?.Resource)).toContain(CHECK_QUEUE_DRAINED_FUNCTION_NAME);
    expect(JSON.stringify(statements)).not.toContain('"*"');
  });
});

import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../lib/config.ts";
import { STACK_NAME, VideoSummarizerStack } from "../lib/video-summarizer-stack.ts";

function synthesize(): Template {
  const app = new cdk.App();
  const stack = new VideoSummarizerStack(app, STACK_NAME, {
    env: { account: "123456789012", region: "us-east-1" },
    config: resolveConfig({}),
  });
  // `Template.fromStack` synthesizes the stack, which fails on dependency cycles.
  return Template.fromStack(stack);
}

describe("VideoSummarizerStack", () => {
  const template = synthesize();

  it("synthesizes without dependency cycles and composes the full pipeline", () => {
    template.resourceCountIs("AWS::KMS::Key", 1);
    template.resourceCountIs("AWS::S3::Bucket", 3);
    template.resourceCountIs("AWS::StepFunctions::StateMachine", 1);
    template.resourceCountIs("AWS::Pipes::Pipe", 1);
    template.resourceCountIs("AWS::Scheduler::ScheduleGroup", 1);
    template.resourceCountIs("AWS::SNS::Subscription", 1);
  });

  it("notifies ValidateAndEnqueue of every ObjectCreated event in the source bucket", () => {
    template.hasResourceProperties("Custom::S3BucketNotifications", {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: [
          Match.objectLike({ Events: ["s3:ObjectCreated:*"], LambdaFunctionArn: Match.anyValue() }),
        ],
      },
    });
  });

  it("retains the CMK, source and summaries and destroys transcripts", () => {
    const retained = template.findResources("AWS::S3::Bucket", { DeletionPolicy: "Retain" });
    expect(Object.keys(retained)).toHaveLength(2);
    template.hasResource("AWS::KMS::Key", { DeletionPolicy: "Retain" });
    template.hasResource("AWS::DynamoDB::Table", { DeletionPolicy: "Delete" });
  });

  it("wires the scheduler group and role into the Lambdas", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          SCHEDULE_GROUP_NAME: "video-summarizer-batch-close",
          SCHEDULER_ROLE_ARN: Match.anyValue(),
        }),
      },
    });
  });

  it("uses a fixed logical stack name and region without stage suffixes", () => {
    expect(STACK_NAME).toBe("VideoSummarizerStack");
  });
});

import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { describe, expect, it } from "vitest";
import { EncryptionKey } from "../lib/constructs/encryption-key.ts";
import { PIPE_INPUT_TEMPLATE, QueuePipe } from "../lib/constructs/queue-pipe.ts";
import { WorkQueues } from "../lib/constructs/work-queues.ts";

function build(): Template {
  const stack = new cdk.Stack(new cdk.App(), "Test", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const { key } = new EncryptionKey(stack, "Cmk");
  const queues = new WorkQueues(stack, "Queues", { encryptionKey: key });
  const stateMachine = new sfn.StateMachine(stack, "Machine", {
    stateMachineType: sfn.StateMachineType.STANDARD,
    definitionBody: sfn.DefinitionBody.fromChainable(new sfn.Succeed(stack, "Done")),
  });
  new QueuePipe(stack, "Pipe", { encryptionKey: key, queues, stateMachine });
  return Template.fromStack(stack);
}

describe("QueuePipe", () => {
  const template = build();

  it("crea un pipe SQS -> Standard con batchSize 1 y FIRE_AND_FORGET", () => {
    template.resourceCountIs("AWS::Pipes::Pipe", 1);
    template.hasResourceProperties("AWS::Pipes::Pipe", {
      Source: Match.anyValue(),
      Target: Match.anyValue(),
      SourceParameters: { SqsQueueParameters: { BatchSize: 1 } },
      TargetParameters: {
        InputTemplate: '{"messageId": "<$.messageId>", "video": <$.body>}',
        StepFunctionStateMachineParameters: { InvocationType: "FIRE_AND_FORGET" },
      },
    });
    expect(PIPE_INPUT_TEMPLATE).toContain('"video": <$.body>');
  });

  it("el rol del pipe tiene mínimo privilegio sin comodines", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"],
            Resource: Match.anyValue(),
          }),
          Match.objectLike({ Action: "states:StartExecution" }),
          Match.objectLike({ Action: "kms:Decrypt" }),
        ]),
      },
    });
    const policies = template.findResources("AWS::IAM::Policy");
    const pipePolicy = Object.entries(policies).find(([id]) => id.includes("PipeRole"));
    expect(pipePolicy).toBeDefined();
    const statements = pipePolicy?.[1].Properties.PolicyDocument.Statement as {
      Action: string | string[];
      Resource: unknown;
    }[];
    expect(statements).toHaveLength(3);
    for (const { Action, Resource } of statements) {
      expect([Action].flat().every((action) => !action.includes("*"))).toBe(true);
      expect(Resource).not.toBe("*");
    }
  });

  it("el rol solo puede ser asumido por pipes.amazonaws.com de la propia cuenta", () => {
    template.hasResourceProperties("AWS::IAM::Role", {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: "pipes.amazonaws.com" },
            Condition: { StringEquals: { "aws:SourceAccount": "123456789012" } },
          }),
        ],
      },
    });
  });
});

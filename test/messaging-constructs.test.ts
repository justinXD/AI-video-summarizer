import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { BatchStateTable } from "../lib/constructs/batch-state-table.ts";
import { EncryptionKey } from "../lib/constructs/encryption-key.ts";
import { Notifications } from "../lib/constructs/notifications.ts";
import { WorkQueues } from "../lib/constructs/work-queues.ts";

const SECRET_NAME = "video-summarizer/notification-email";
const SECRET_KEY = "email";

function build(): Template {
  const stack = new cdk.Stack(new cdk.App(), "Test");
  const { key } = new EncryptionKey(stack, "Cmk");
  const queues = new WorkQueues(stack, "Queues", { encryptionKey: key });
  new BatchStateTable(stack, "State", { encryptionKey: key });
  new Notifications(stack, "Notif", {
    encryptionKey: key,
    notificationEmailSecretName: SECRET_NAME,
    notificationEmailSecretKey: SECRET_KEY,
    workDlq: queues.workDlq,
    validatorDlq: queues.validatorDlq,
  });
  return Template.fromStack(stack);
}

describe("messaging constructs", () => {
  const template = build();

  it("cola de trabajo con redrive (3 recepciones) y visibilidad de 120 s", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 120,
      RedrivePolicy: { maxReceiveCount: 3, deadLetterTargetArn: Match.anyValue() },
    });
  });

  it("las tres colas se cifran con la CMK y exigen SSL", () => {
    const queues = template.findResources("AWS::SQS::Queue");
    expect(Object.keys(queues)).toHaveLength(3);
    for (const queue of Object.values(queues)) {
      expect(queue.Properties.KmsMasterKeyId).toBeDefined();
    }
    template.resourceCountIs("AWS::SQS::QueuePolicy", 3);
    expect(JSON.stringify(template.findResources("AWS::SQS::QueuePolicy"))).toContain(
      "aws:SecureTransport",
    );
  });

  it("tabla on-demand, cifrada, con TTL y DESTROY", () => {
    template.hasResource("AWS::DynamoDB::Table", {
      Properties: {
        BillingMode: "PAY_PER_REQUEST",
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        SSESpecification: { SSEEnabled: true, SSEType: "KMS", KMSMasterKeyId: Match.anyValue() },
        TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
      },
      DeletionPolicy: "Delete",
    });
  });

  it("topic cifrado con suscripción de correo y SSL obligatorio", () => {
    template.hasResourceProperties("AWS::SNS::Topic", { KmsMasterKeyId: Match.anyValue() });
    template.hasResourceProperties("AWS::SNS::Subscription", {
      Protocol: "email",
      Endpoint: `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:${SECRET_KEY}::}}`,
    });
    expect(JSON.stringify(template.findResources("AWS::SNS::TopicPolicy"))).toContain(
      "aws:SecureTransport",
    );
  });

  it("alarmas sobre ambas DLQ y BatchCheckExhausted con acción al topic", () => {
    template.resourceCountIs("AWS::CloudWatch::Alarm", 3);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      Threshold: 0,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 1,
      Period: 60,
      AlarmActions: [Match.anyValue()],
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "VideoSummarizer",
      MetricName: "BatchCheckExhausted",
      Threshold: 0,
      AlarmActions: [Match.anyValue()],
    });
  });

  it("la clave permite a CloudWatch usarla para publicar en el topic", () => {
    expect(JSON.stringify(template.findResources("AWS::KMS::Key"))).toContain(
      "cloudwatch.amazonaws.com",
    );
  });

  it("la plantilla nunca contiene una dirección de correo", () => {
    expect(JSON.stringify(template.toJSON())).not.toContain("@");
  });
});

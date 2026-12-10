/** Tema SNS de notificación por correo y alarmas. */

import { Duration, SecretValue } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as sns from "aws-cdk-lib/aws-sns";
import type * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import { METRICS_NAMESPACE } from "../../src/shared/metrics.ts";

const ALARM_PERIOD = Duration.minutes(1);
const ALARM_SUBJECT_PREFIX = "[Video Summarizer] Fallas en procesamiento";

/** Propiedades de notificaciones. */
export interface NotificationsProps {
  /** CMK used to encrypt the topic. */
  readonly encryptionKey: kms.IKey;
  /**
   * Name (not ARN) of the Secrets Manager key-value (JSON) secret holding the recipient address.
   * It is referenced by name: the stack neither creates it nor ever sees its value.
   */
  readonly notificationEmailSecretName: string;
  /** JSON key inside the secret whose value is the address (e.g. `email`). No ':' allowed. */
  readonly notificationEmailSecretKey: string;
  /** DLQ receiving undeliverable Pipe messages and failed executions. */
  readonly workDlq: sqs.IQueue;
  /** DLQ receiving failed async invocations and failed Scheduler deliveries. */
  readonly validatorDlq: sqs.IQueue;
}

/**
 * SNS topic `notifications` with its email subscription and the CloudWatch
 * alarms that publish to it (design, Componente 8).
 *
 * Alarms: visible messages > 0 on each DLQ, and `BatchCheckExhausted` > 0
 * (EMF metric). Alarm and topic are in the same stack, so alarm actions need
 * the key policy statement for `cloudwatch.amazonaws.com` added here.
 *
 * The email subscription's `Endpoint` is a CloudFormation dynamic reference
 * (`{{resolve:secretsmanager:NAME:SecretString:KEY::}}`, `KEY` = JSON key), so the synthesized
 * template never contains the address. Operational consequences:
 * - The secret must exist before the first deploy, or CloudFormation fails.
 * - CloudFormation resolves the reference only when it creates or updates the
 *   subscription. Editing the secret alone changes nothing; to rotate, point
 *   `notificationEmailSecretName` at a new secret (which replaces the
 *   subscription). See docs/OPERATIONS.md.
 * - The CloudFormation execution role needs `secretsmanager:GetSecretValue`
 *   on the secret (the standard CDK bootstrap grants AdministratorAccess).
 *
 * Email subscribers must confirm the SNS confirmation message before
 * receiving anything.
 */
export class Notifications extends Construct {
  public readonly topic: sns.Topic;
  public readonly workDlqAlarm: cloudwatch.Alarm;
  public readonly validatorDlqAlarm: cloudwatch.Alarm;
  public readonly batchCheckExhaustedAlarm: cloudwatch.Alarm;

  /**
   * @param scope Parent scope.
   * @param id Construct id.
   * @param props Topic key, DLQs and the name of the secret with the address.
   */
  constructor(scope: Construct, id: string, props: NotificationsProps) {
    super(scope, id);

    this.topic = new sns.Topic(this, "Topic", {
      masterKey: props.encryptionKey,
      enforceSSL: true,
    });
    // unsafeUnwrap only renders the dynamic-reference string; the address is never read here.
    new sns.CfnSubscription(this, "EmailSubscription", {
      topicArn: this.topic.topicArn,
      protocol: sns.SubscriptionProtocol.EMAIL,
      endpoint: SecretValue.secretsManager(props.notificationEmailSecretName, {
        jsonField: props.notificationEmailSecretKey,
      }).unsafeUnwrap(),
    });

    props.encryptionKey.grant(
      new iam.ServicePrincipal("cloudwatch.amazonaws.com"),
      "kms:Decrypt",
      "kms:GenerateDataKey*",
    );

    const action = new cloudwatchActions.SnsAction(this.topic);

    this.workDlqAlarm = this.createDlqAlarm("WorkDlqAlarm", props.workDlq, "workDlq");
    this.validatorDlqAlarm = this.createDlqAlarm(
      "ValidatorDlqAlarm",
      props.validatorDlq,
      "validatorDlq",
    );
    this.batchCheckExhaustedAlarm = new cloudwatch.Alarm(this, "BatchCheckExhaustedAlarm", {
      alarmDescription: `${ALARM_SUBJECT_PREFIX}: se agotaron los rechequeos de un lote (BatchCheckExhausted).`,
      metric: new cloudwatch.Metric({
        namespace: METRICS_NAMESPACE,
        metricName: "BatchCheckExhausted",
        statistic: cloudwatch.Stats.SUM,
        period: ALARM_PERIOD,
      }),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    for (const alarm of [
      this.workDlqAlarm,
      this.validatorDlqAlarm,
      this.batchCheckExhaustedAlarm,
    ]) {
      alarm.addAlarmAction(action);
    }
  }

  private createDlqAlarm(id: string, queue: sqs.IQueue, label: string): cloudwatch.Alarm {
    return new cloudwatch.Alarm(this, id, {
      alarmDescription: `${ALARM_SUBJECT_PREFIX}: hay mensajes en ${label}.`,
      metric: queue.metricApproximateNumberOfMessagesVisible({
        statistic: cloudwatch.Stats.MAXIMUM,
        period: ALARM_PERIOD,
      }),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}

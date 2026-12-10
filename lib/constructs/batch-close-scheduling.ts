/** Programación del cierre diferido de lotes. */

import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import type * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import { buildCheckQueueDrainedArn } from "./lambdas.ts";

/** Name of the schedule group that holds every one-time batch-close schedule. */
export const BATCH_CLOSE_SCHEDULE_GROUP_NAME = "video-summarizer-batch-close";

const SCHEDULER_SERVICE_PRINCIPAL = "scheduler.amazonaws.com";

/** Propiedades de la programación. */
export interface BatchCloseSchedulingProps {
  /** Queue that receives Scheduler deliveries that failed after retries. */
  readonly validatorDlq: sqs.IQueue;
  /** CMK encrypting `validatorDlq`; the Scheduler role may only use it to write to the DLQ. */
  readonly encryptionKey: kms.IKey;
}

/**
 * Schedule group and execution role used by EventBridge Scheduler to close batches.
 *
 * - `ValidateAndEnqueue` and `CheckQueueDrained` create one-time schedules in this group.
 * - Each schedule invokes `CheckQueueDrained` as the target, assuming `role`.
 *
 * The role is least-privilege: it may only invoke `CheckQueueDrained` (by deterministic ARN,
 * so there is no CloudFormation cycle with `Lambdas`, which consumes `roleArn`) and send failed
 * deliveries to `validatorDlq`.
 *
 * `iam:PassRole` on this role is NOT granted here: it is granted to the two Lambda execution
 * roles in `lambdas.ts` (`allowScheduling`), restricted to this role's ARN and conditioned on
 * `iam:PassedToService = scheduler.amazonaws.com`. `roleArn` is the value that wiring expects
 * in `SchedulerWiring.schedulerRoleArn`.
 */
export class BatchCloseScheduling extends Construct {
  public readonly scheduleGroup: scheduler.CfnScheduleGroup;
  public readonly role: iam.Role;
  /** Value for `SchedulerWiring.scheduleGroupName`. */
  public readonly scheduleGroupName: string;
  /** Value for `SchedulerWiring.schedulerRoleArn`. */
  public readonly roleArn: string;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Dependencias.
   */
  constructor(scope: Construct, id: string, props: BatchCloseSchedulingProps) {
    super(scope, id);

    this.scheduleGroup = new scheduler.CfnScheduleGroup(this, "Group", {
      name: BATCH_CLOSE_SCHEDULE_GROUP_NAME,
    });
    this.scheduleGroupName = BATCH_CLOSE_SCHEDULE_GROUP_NAME;

    this.role = new iam.Role(this, "Role", {
      description: "Assumed by EventBridge Scheduler to invoke CheckQueueDrained",
      assumedBy: new iam.ServicePrincipal(SCHEDULER_SERVICE_PRINCIPAL),
    });
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: "InvokeCheckQueueDrained",
        actions: ["lambda:InvokeFunction"],
        resources: [buildCheckQueueDrainedArn(this)],
      }),
    );
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: "SendFailuresToValidatorDlq",
        actions: ["sqs:SendMessage"],
        resources: [props.validatorDlq.queueArn],
      }),
    );
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: "EncryptForValidatorDlq",
        actions: ["kms:GenerateDataKey", "kms:Encrypt"],
        resources: [props.encryptionKey.keyArn],
      }),
    );
    this.roleArn = this.role.roleArn;
  }
}

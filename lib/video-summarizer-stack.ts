/** Stack principal: compone las construcciones de almacenamiento, cola, Lambdas, máquina de estados, notificaciones y programación. */

import { Stack, type StackProps } from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import type { Construct } from "constructs";
import type { VideoSummarizerConfig } from "./config.ts";
import { BatchCloseScheduling } from "./constructs/batch-close-scheduling.ts";
import { BatchStateTable } from "./constructs/batch-state-table.ts";
import { EncryptionKey } from "./constructs/encryption-key.ts";
import { Lambdas } from "./constructs/lambdas.ts";
import { Notifications } from "./constructs/notifications.ts";
import { QueuePipe } from "./constructs/queue-pipe.ts";
import { VideoStateMachine } from "./constructs/state-machine.ts";
import { StorageBuckets } from "./constructs/storage-buckets.ts";
import { WorkQueues } from "./constructs/work-queues.ts";

/** Logical name of the single stack: no stage and no suffix (Requirement 14.1). */
export const STACK_NAME = "VideoSummarizerStack";

/** Propiedades del stack. */
export interface VideoSummarizerStackProps extends StackProps {
  /** Validated configuration; see `resolveConfig` in `lib/config.ts`. */
  readonly config: VideoSummarizerConfig;
}

/**
 * The only stack of the application. It composes the constructs in `lib/constructs/`
 * and owns all cross-construct wiring.
 *
 * Retention policy (design, Componente 1), implemented inside each construct:
 * - RETAIN: CMK, `source` and `summaries` buckets (user data; the key must outlive the buckets).
 * - DESTROY: `transcripts` (auto-delete), state table, queues, topic, logs (intermediate or
 *   possibly sensitive data that must not outlive the stack).
 *
 * Dependency-cycle decisions:
 * 1. S3 notification -> Lambda -> bucket: `ValidateAndEnqueue` reads `source`, and `source`
 *    notifies `ValidateAndEnqueue`. The notification is added with `addEventNotification`
 *    after both exist; CDK places it in a separate custom resource
 *    (`BucketNotificationsHandler`) that depends on the Lambda permission, so the bucket
 *    resource itself never depends on the function. The Lambda role policy only references
 *    the bucket ARN, which gives a one-way edge (role -> bucket).
 * 2. Lambdas <-> Scheduler role: `CheckQueueDrained` needs the role ARN and the role needs the
 *    function ARN. The function has a fixed name and the ARN is built from it
 *    (`buildCheckQueueDrainedArn`), so neither resource references the other.
 *    `BatchCloseScheduling` is created before `Lambdas` and only exposes strings to it.
 * 3. State machine -> Lambdas -> queues: the dependency is strictly one-directional; the
 *    Pipe is created last and depends on the queue and the state machine only.
 * 4. One CMK for all stores: the key policy is never edited with references to consumers.
 *    Consumers grant themselves access through their identity policies (the default key policy
 *    delegates to IAM), so the key never depends on them.
 *
 * Region: fixed by the caller to `us-east-1` through `props.env` (Requirement 14.3).
 */
export class VideoSummarizerStack extends Stack {
  public readonly buckets: StorageBuckets;
  public readonly lambdas: Lambdas;
  public readonly stateMachine: VideoStateMachine;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Configuración validada y propiedades del stack.
   */
  constructor(scope: Construct, id: string, props: VideoSummarizerStackProps) {
    super(scope, id, props);
    const { config } = props;

    const encryption = new EncryptionKey(this, "Encryption");
    const key = encryption.key;

    this.buckets = new StorageBuckets(this, "Buckets", { encryptionKey: key });
    const queues = new WorkQueues(this, "Queues", { encryptionKey: key });
    const batchState = new BatchStateTable(this, "BatchState", { encryptionKey: key });
    const notifications = new Notifications(this, "Notifications", {
      encryptionKey: key,
      notificationEmailSecretName: config.notificationEmailSecretName,
      notificationEmailSecretKey: config.notificationEmailSecretKey,
      workDlq: queues.workDlq,
      validatorDlq: queues.validatorDlq,
    });
    const scheduling = new BatchCloseScheduling(this, "BatchCloseScheduling", {
      validatorDlq: queues.validatorDlq,
      encryptionKey: key,
    });

    this.lambdas = new Lambdas(this, "Lambdas", {
      config,
      encryptionKey: key,
      buckets: this.buckets,
      queues,
      batchStateTable: batchState.table,
      notificationTopic: notifications.topic,
      scheduler: {
        scheduleGroupName: scheduling.scheduleGroupName,
        schedulerRoleArn: scheduling.roleArn,
      },
    });
    // Schedules can only be created once the group exists.
    this.lambdas.node.addDependency(scheduling.scheduleGroup);

    // Every ObjectCreated event (no suffix filter) so invalid files can be validated and rejected.
    this.buckets.source.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(this.lambdas.validateAndEnqueue),
    );

    this.stateMachine = new VideoStateMachine(this, "StateMachine", {
      config,
      encryptionKey: key,
      buckets: this.buckets,
      queues,
      batchStateTable: batchState.table,
      lambdas: this.lambdas,
    });

    new QueuePipe(this, "QueuePipe", {
      encryptionKey: key,
      queues,
      stateMachine: this.stateMachine.stateMachine,
    });
  }
}

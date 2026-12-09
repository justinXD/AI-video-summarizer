/** Cola de trabajo y su cola de mensajes fallidos. */

import { Duration } from "aws-cdk-lib";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

/** Times a message may be received before SQS moves it to `workDlq`. */
export const WORK_QUEUE_MAX_RECEIVE_COUNT = 3;
/** Visibility timeout of the work queue, in seconds. */
export const WORK_QUEUE_VISIBILITY_TIMEOUT_SECONDS = 120;
const WORK_QUEUE_RETENTION_DAYS = 4;
const DLQ_RETENTION_DAYS = 14;

/** Propiedades de las colas. */
export interface WorkQueuesProps {
  /** CMK used for SSE-KMS on all three queues. */
  readonly encryptionKey: kms.IKey;
}

/**
 * SQS queues of the pipeline. All are SSE-KMS encrypted with the shared CMK
 * and reject non-TLS requests.
 *
 * - `workQueue`: one message per video; redrives to `workDlq` after 3 receives.
 * - `workDlq`: undeliverable Pipe messages and failed executions (14 days).
 * - `validatorDlq`: `onFailure` destination of `ValidateAndEnqueue` and of
 *   failed Scheduler deliveries (14 days).
 */
export class WorkQueues extends Construct {
  public readonly workQueue: sqs.Queue;
  public readonly workDlq: sqs.Queue;
  public readonly validatorDlq: sqs.Queue;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Clave de cifrado.
   */
  constructor(scope: Construct, id: string, props: WorkQueuesProps) {
    super(scope, id);

    const common = {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: props.encryptionKey,
      enforceSSL: true,
    } satisfies sqs.QueueProps;

    this.workDlq = new sqs.Queue(this, "WorkDlq", {
      ...common,
      retentionPeriod: Duration.days(DLQ_RETENTION_DAYS),
    });

    this.validatorDlq = new sqs.Queue(this, "ValidatorDlq", {
      ...common,
      retentionPeriod: Duration.days(DLQ_RETENTION_DAYS),
    });

    this.workQueue = new sqs.Queue(this, "WorkQueue", {
      ...common,
      visibilityTimeout: Duration.seconds(WORK_QUEUE_VISIBILITY_TIMEOUT_SECONDS),
      retentionPeriod: Duration.days(WORK_QUEUE_RETENTION_DAYS),
      deadLetterQueue: { queue: this.workDlq, maxReceiveCount: WORK_QUEUE_MAX_RECEIVE_COUNT },
    });
  }
}

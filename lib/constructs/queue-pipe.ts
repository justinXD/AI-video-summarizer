/** Pipe de EventBridge de la cola de trabajo hacia la máquina de estados. */

import { Stack } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as pipes from "aws-cdk-lib/aws-pipes";
import type * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { Construct } from "constructs";
import type { WorkQueues } from "./work-queues.ts";

/** One message per execution: each video has its own state machine run (Requirement 4.1). */
export const PIPE_BATCH_SIZE = 1;

/**
 * Pipe input transformation. Produces the state machine input `{ messageId, video }`.
 *
 * ASSUMPTION (to verify in the manual integration test, task 14.2): EventBridge Pipes
 * parses an SQS `body` that is valid JSON into an object, so `<$.body>` is inserted
 * unquoted as a JSON object. If it were delivered as a string, `video` would be a
 * string and the state machine would fail at `$states.input.video.jobName`.
 */
export const PIPE_INPUT_TEMPLATE = '{"messageId": "<$.messageId>", "video": <$.body>}';

/** Propiedades del pipe. */
export interface QueuePipeProps {
  readonly encryptionKey: kms.IKey;
  readonly queues: Pick<WorkQueues, "workQueue">;
  readonly stateMachine: sfn.IStateMachine;
}

/**
 * Connects `workQueue` to the Standard state machine with EventBridge Pipes
 * (design, Componente 3). Uses the L1 `CfnPipe`.
 *
 * Delivery is `FIRE_AND_FORGET` (Standard workflows cannot be invoked synchronously
 * by Pipes), so the Pipe deletes the message once the execution has started. Failures
 * after that are recorded by the state machine itself in `workDlq`; messages the Pipe
 * cannot deliver are retried by SQS and end in `workDlq` through the queue's redrive policy.
 *
 * Security: the Pipe role is limited to receive/delete/get-attributes on the work queue,
 * `states:StartExecution` on this state machine and `kms:Decrypt` on the CMK.
 */
export class QueuePipe extends Construct {
  public readonly pipe: pipes.CfnPipe;
  public readonly role: iam.Role;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Cola, máquina de estados y clave.
   */
  constructor(scope: Construct, id: string, props: QueuePipeProps) {
    super(scope, id);
    const { encryptionKey, queues, stateMachine } = props;
    const stack = Stack.of(this);

    this.role = new iam.Role(this, "Role", {
      assumedBy: new iam.ServicePrincipal("pipes.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
      }),
    });
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"],
        resources: [queues.workQueue.queueArn],
      }),
    );
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["states:StartExecution"],
        resources: [stateMachine.stateMachineArn],
      }),
    );
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: [encryptionKey.keyArn],
      }),
    );

    this.pipe = new pipes.CfnPipe(this, "Pipe", {
      roleArn: this.role.roleArn,
      source: queues.workQueue.queueArn,
      sourceParameters: { sqsQueueParameters: { batchSize: PIPE_BATCH_SIZE } },
      target: stateMachine.stateMachineArn,
      targetParameters: {
        inputTemplate: PIPE_INPUT_TEMPLATE,
        stepFunctionStateMachineParameters: { invocationType: "FIRE_AND_FORGET" },
      },
    });
    // The pipe validates its role on creation: the inline policy must exist first.
    this.pipe.node.addDependency(this.role);
  }
}

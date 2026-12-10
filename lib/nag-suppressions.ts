/** Supresiones justificadas de cdk-nag para el stack. */

import type { Stack } from "aws-cdk-lib";
import { NagSuppressions, type NagPackSuppression } from "cdk-nag";

/**
 * Justified cdk-nag (AwsSolutionsChecks) suppressions for `VideoSummarizerStack`.
 *
 * Rules:
 * - Each suppression is scoped to one construct path (never the whole stack) and, for IAM5/IAM4,
 *   to the exact finding through `appliesTo`.
 * - The `reason` states why the finding is inherent to the design. Anything fixable is fixed in
 *   the infrastructure code instead of being listed here.
 * - A new finding that is not listed here makes `cdk synth` fail (see `bin/app.ts`).
 *
 * Construct logical IDs contain hashes, so `appliesTo` entries use regular expressions anchored
 * on the stable part of each ARN.
 */

const STACK_PREFIX = "/VideoSummarizerStack";

/** Builds an `appliesTo` regular expression from a pattern body (without slashes). */
function regex(pattern: string): { regex: string } {
  return { regex: `/^${pattern}$/` };
}

const BUCKET_OBJECTS_SUFFIX = String.raw`\.Arn>\/`;

/** Resource-level wildcards on object keys of the project buckets (prefix-scoped). */
const SOURCE_OBJECTS = regex(
  String.raw`Resource::<BucketsSource[A-F0-9]+${BUCKET_OBJECTS_SUFFIX}\*`,
);
const SUMMARIES_OBJECTS = regex(
  String.raw`Resource::<BucketsSummaries[A-F0-9]+${BUCKET_OBJECTS_SUFFIX}summaries\/\*`,
);
const TRANSCRIPTS_OBJECTS = regex(
  String.raw`Resource::<BucketsTranscripts[A-F0-9]+${BUCKET_OBJECTS_SUFFIX}transcripts\/\*`,
);
const SCHEDULE_GROUP_SCHEDULES = regex(
  String.raw`Resource::arn:<AWS::Partition>:scheduler:us-east-1:[0-9<>A-Za-z:.:-]+:schedule\/video-summarizer-batch-close\/\*`,
);

const OBJECT_KEY_REASON =
  "Object-level S3 access cannot be expressed without a key wildcard: object keys are unknown " +
  "at deploy time. The wildcard is limited to this bucket and, where applicable, to the fixed " +
  "key prefix; the actions are limited to what the function needs.";

const SCHEDULE_NAME_REASON =
  "Schedule names are generated at runtime per (batchId, checkCount), so the schedule ARN " +
  "cannot be enumerated. The wildcard is restricted to the dedicated group " +
  "video-summarizer-batch-close.";

function suppress(stack: Stack, path: string, suppressions: NagPackSuppression[]): void {
  NagSuppressions.addResourceSuppressionsByPath(stack, `${STACK_PREFIX}/${path}`, suppressions);
}

/**
 * Applies every justified suppression to the stack. Call before `app.synth()`.
 *
 * @param stack - The deployed stack, already fully constructed.
 */
export function applyNagSuppressions(stack: Stack): void {
  suppressStorage(stack);
  suppressBatchStateTable(stack);
  suppressQueues(stack);
  suppressLambdas(stack);
  suppressStateMachine(stack);
  suppressBucketNotificationsHandlerRole(stack);
}

function suppressStorage(stack: Stack): void {
  const reason =
    "Server access logging is not enabled: it requires an additional log bucket (more cost and " +
    "attack surface) for a single-account, single-user workflow. Object-level activity is " +
    "available through CloudTrail if the account enables data events, and all access is " +
    "restricted to the roles of this stack through the CMK and bucket policies.";
  for (const bucket of ["Source", "Summaries", "Transcripts"]) {
    suppress(stack, `Buckets/${bucket}/Resource`, [{ id: "AwsSolutions-S1", reason }]);
  }
}

function suppressBatchStateTable(stack: Stack): void {
  suppress(stack, "BatchState/Table/Resource", [
    {
      id: "AwsSolutions-DDB3",
      reason:
        "The table only holds transient batch bookkeeping (hashed ids, statuses) that expires " +
        "through TTL and can be rebuilt from the source bucket; point-in-time recovery would " +
        "add cost without protecting any irreplaceable data.",
    },
  ]);
}

function suppressQueues(stack: Stack): void {
  suppress(stack, "Queues/ValidatorDlq/Resource", [
    {
      id: "AwsSolutions-SQS3",
      reason:
        "This queue is itself a dead-letter queue: it receives failed asynchronous Lambda " +
        "invocations and failed schedule deliveries and is monitored by an alarm. Giving a DLQ " +
        "its own DLQ would only move the same problem one level down.",
    },
  ]);
}

function suppressLambdas(stack: Stack): void {
  const runtimeReason =
    "nodejs24.x is a supported LTS runtime; AwsSolutions-L1 flags it only because the installed " +
    "aws-cdk-lib also defines nodejs26.x. The code runs as TypeScript through Node's native type " +
    "stripping and was verified on nodejs24.x in the target account. Moving to nodejs26.x is a " +
    "separate change that must be validated the same way.";
  for (const fn of ["ValidateAndEnqueue", "SummarizeTranscript", "CheckQueueDrained"]) {
    suppress(stack, `Lambdas/${fn}/Resource`, [{ id: "AwsSolutions-L1", reason: runtimeReason }]);
  }
  suppress(stack, "Lambdas/ValidateAndEnqueueRole/DefaultPolicy/Resource", [
    {
      id: "AwsSolutions-IAM5",
      reason: `${OBJECT_KEY_REASON} Read-only (GetObject) on the source bucket and HeadObject on summaries/.`,
      appliesTo: [SOURCE_OBJECTS, SUMMARIES_OBJECTS],
    },
    {
      id: "AwsSolutions-IAM5",
      reason:
        "kms:GenerateDataKey* and kms:ReEncrypt* are the action patterns CDK grants for " +
        "encrypted SQS/S3 access. The resource is the single project CMK, not a wildcard.",
      appliesTo: ["Action::kms:GenerateDataKey*", "Action::kms:ReEncrypt*"],
    },
    {
      id: "AwsSolutions-IAM5",
      reason: SCHEDULE_NAME_REASON,
      appliesTo: [SCHEDULE_GROUP_SCHEDULES],
    },
  ]);

  suppress(stack, "Lambdas/SummarizeTranscriptRole/DefaultPolicy/Resource", [
    {
      id: "AwsSolutions-IAM5",
      reason: `${OBJECT_KEY_REASON} Reads transcripts/ and writes summaries/ only.`,
      appliesTo: [TRANSCRIPTS_OBJECTS, SUMMARIES_OBJECTS],
    },
  ]);

  suppress(stack, "Lambdas/CheckQueueDrainedRole/DefaultPolicy/Resource", [
    {
      id: "AwsSolutions-IAM5",
      reason: SCHEDULE_NAME_REASON,
      appliesTo: [SCHEDULE_GROUP_SCHEDULES],
    },
  ]);
}

function suppressStateMachine(stack: Stack): void {
  suppress(stack, "StateMachine/StateMachine/Resource", [
    {
      id: "AwsSolutions-SF1",
      reason:
        "Logging level is ERROR on purpose, with execution data excluded (Requirement 12.3): " +
        "logging ALL events would write transcript-related input and output to logs.",
    },
    {
      id: "AwsSolutions-SF2",
      reason:
        "X-Ray tracing is not part of the approved design. Execution history, ERROR logs and " +
        "alarms already cover troubleshooting for a linear pipeline of three Lambdas.",
    },
  ]);

  suppress(stack, "StateMachine/StateMachine/Role/DefaultPolicy/Resource", [
    {
      id: "AwsSolutions-IAM5",
      reason:
        "CloudWatch Logs delivery actions (CreateLogDelivery, PutResourcePolicy, etc.) do not " +
        "support resource-level permissions. This is the policy CDK generates for state machine logging.",
      appliesTo: ["Resource::*"],
    },
    {
      id: "AwsSolutions-IAM5",
      reason: `${OBJECT_KEY_REASON} Transcribe reads the source video and writes transcripts/ only.`,
      appliesTo: [SOURCE_OBJECTS, TRANSCRIPTS_OBJECTS],
    },
    {
      id: "AwsSolutions-IAM5",
      reason:
        "Transcription job names are derived per video (sum-<hash>), so only the prefix is known at " +
        "deploy time. The wildcard is limited to jobs named sum-*.",
      appliesTo: [
        regex(
          String.raw`Resource::arn:<AWS::Partition>:transcribe:us-east-1:[0-9<>A-Za-z:.:-]+:transcription-job\/sum-\*`,
        ),
      ],
    },
    {
      id: "AwsSolutions-IAM5",
      reason:
        "The ':*' suffix is added by CDK so the state machine can invoke any published version " +
        "or alias of the two specific functions it calls; it is not a wildcard over functions.",
      appliesTo: [
        regex(String.raw`Resource::<LambdasSummarizeTranscript[A-F0-9]+\.Arn>:\*`),
        regex(String.raw`Resource::<LambdasCheckQueueDrained[A-F0-9]+\.Arn>:\*`),
      ],
    },
  ]);
}

/** Singleton role created by CDK for `addEventNotification`; it cannot be replaced from here. */
function suppressBucketNotificationsHandlerRole(stack: Stack): void {
  const handler = stack.node.children.find((child) =>
    child.node.id.startsWith("BucketNotificationsHandler"),
  );
  if (handler === undefined) {
    return;
  }
  NagSuppressions.addResourceSuppressions(
    handler,
    [
      {
        id: "AwsSolutions-IAM4",
        reason:
          "Role of the CDK-managed custom resource that configures the S3 notification. It only " +
          "needs AWSLambdaBasicExecutionRole for logging and is not defined by this project's code.",
        appliesTo: [
          "Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
      },
    ],
    true,
  );
}

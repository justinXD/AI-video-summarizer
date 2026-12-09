/** Retención de logs común a todo el stack. */

import { RetentionDays } from "aws-cdk-lib/aws-logs";

/**
 * Retention applied to every CloudWatch log group of the stack (Lambda
 * functions and the state machine), so logs never accumulate indefinitely.
 */
export const LOG_RETENTION = RetentionDays.ONE_MONTH;

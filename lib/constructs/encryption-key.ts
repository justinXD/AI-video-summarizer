/** Clave KMS gestionada por el cliente. */

import { RemovalPolicy } from "aws-cdk-lib";
import * as kms from "aws-cdk-lib/aws-kms";
import { Construct } from "constructs";

/**
 * Customer-managed KMS key shared by every data store of the stack
 * (S3 buckets, SQS queues, DynamoDB table, SNS topic).
 *
 * Annual rotation is enabled. The key is RETAIN: if it were deleted with the
 * stack, the retained `source` and `summaries` buckets would become unreadable.
 */
export class EncryptionKey extends Construct {
  public readonly key: kms.Key;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   */
  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.key = new kms.Key(this, "Key", {
      description: "CMK for the video seminar summarizer data stores",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }
}

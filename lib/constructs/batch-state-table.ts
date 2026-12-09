/** Tabla DynamoDB del estado de lotes. */

import { RemovalPolicy } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import type * as kms from "aws-cdk-lib/aws-kms";
import { Construct } from "constructs";

/** Attribute holding the epoch-seconds expiry used by the table TTL. */
export const BATCH_STATE_TTL_ATTRIBUTE = "expiresAt";

/** Propiedades de la tabla. */
export interface BatchStateTableProps {
  /** CMK used for table encryption. */
  readonly encryptionKey: kms.IKey;
}

/**
 * `batch-state` table: per-batch counters and per-video status (see design,
 * Componente 7). On-demand capacity, encrypted with the shared CMK, items
 * expire through TTL on `expiresAt`, and the table is destroyed with the
 * stack. Keys: partition `pk`, sort `sk` (both strings).
 */
export class BatchStateTable extends Construct {
  public readonly table: dynamodb.Table;

  /**
   * @param scope Ámbito padre.
   * @param id Identificador.
   * @param props Clave de cifrado.
   */
  constructor(scope: Construct, id: string, props: BatchStateTableProps) {
    super(scope, id);

    this.table = new dynamodb.Table(this, "Table", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      timeToLiveAttribute: BATCH_STATE_TTL_ATTRIBUTE,
      removalPolicy: RemovalPolicy.DESTROY,
    });
  }
}

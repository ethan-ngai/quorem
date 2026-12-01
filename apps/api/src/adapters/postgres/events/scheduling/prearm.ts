/** @file prearm.ts @description Durable activation receipts and lock-fenced cleanup. @module events */
import { sql } from "drizzle-orm";
import type { ConnectionScope, Transaction } from "@quorem/database/core";
import type { Receipts } from "../../../../modules/events/scheduling/scheduling.ts";
type Run = <T>(fn: (scope: ConnectionScope) => Promise<T>) => Promise<T>;
const options = { statementTimeoutMs: 5000, lockTimeoutMs: 1000 };
export type ReceiptPurpose = "deadline" | "execution";
export function prearmReceipts(run: Run, purpose: ReceiptPurpose = "deadline"): Receipts {
  return {
    async create(id: string, shard: number) {
      if (!Number.isInteger(shard) || shard < 0 || shard > 255)
        throw new RangeError("Invalid shard");
      await run((scope) =>
        scope.transaction(options, async (tx) => {
          await tx.execute(
            sql`INSERT INTO deadline_prearms(id,purpose,shard,expires_at) VALUES (${id}::uuid,${purpose},${shard},clock_timestamp()+interval '10 seconds')`,
          );
        }),
      );
    },
    async acknowledge(ids) {
      if (!ids.length) return;
      if (ids.length > 64) throw new RangeError("Invalid receipt acknowledgement");
      await run((scope) =>
        scope.transaction(options, async (tx) => {
          await tx.execute(
            sql`DELETE FROM deadline_prearms WHERE id=ANY(${sql.param(ids)}::uuid[]) AND purpose=${purpose} AND committed_at IS NOT NULL`,
          );
        }),
      );
    },
    async inspect(shard) {
      if (!Number.isInteger(shard) || shard < 0 || shard > 255)
        throw new RangeError("Invalid receipt scan");
      return run((scope) =>
        scope.transaction(options, async (tx) => {
          // Skipped locks may belong to an in-flight activation. Always retry those receipts.
          const { rows } = await tx.execute<{ committed: string[]; retry: boolean }>(sql`
            WITH candidates AS MATERIALIZED (
              SELECT id FROM deadline_prearms WHERE purpose=${purpose} AND shard=${shard}
              ORDER BY expires_at,id LIMIT 64
            ), locked AS MATERIALIZED (
              SELECT r.id,r.committed_at,r.expires_at FROM candidates c JOIN deadline_prearms r USING(id)
              ORDER BY r.id FOR UPDATE OF r SKIP LOCKED
            ), checked AS MATERIALIZED (
              SELECT id,committed_at IS NOT NULL AS committed,expires_at<=clock_timestamp() AS expired
              FROM locked
            ), discarded AS (
              DELETE FROM deadline_prearms r USING checked c
              WHERE r.id=c.id AND NOT c.committed AND c.expired
            )
            SELECT COALESCE(array_agg(id::text) FILTER (WHERE committed),ARRAY[]::text[]) AS committed,
              (SELECT count(*) FROM candidates)>=64 OR count(*)<(SELECT count(*) FROM candidates)
                OR COALESCE(bool_or(NOT committed AND NOT expired),false) AS retry
            FROM checked`);
          return rows[0];
        }),
      );
    },
  };
}
/** Lock and consume the receipt inside the same transaction that activates the deadline. */
export async function consumePrearm(
  tx: Transaction,
  id: string,
  shard: number,
  purpose: ReceiptPurpose = "deadline",
): Promise<void> {
  await tx.execute(
    sql`SELECT id FROM deadline_prearms WHERE id=${id}::uuid AND purpose=${purpose} AND shard=${shard} FOR UPDATE`,
  );
  const result = await tx.execute(
    sql`UPDATE deadline_prearms SET committed_at=clock_timestamp() WHERE id=${id}::uuid AND purpose=${purpose} AND shard=${shard} AND committed_at IS NULL AND expires_at > clock_timestamp() RETURNING id`,
  );
  if (result.rows.length !== 1) throw new Error("Deadline prearm unavailable");
}

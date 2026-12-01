/** @file postgres-rate-limit.ts @description Shared persistent auth rate windows. @module auth */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Transaction } from "@quorem/database/core";
import { auth } from "@quorem/database/schema";

const rate = auth.rate_limitInQuorem_auth;
const retry = sql`GREATEST(1,CEIL(EXTRACT(EPOCH FROM expires_at-clock_timestamp())))::integer`;

export function authRateBucket(scope: string, subject: string) {
  return createHash("sha256")
    .update(JSON.stringify([scope, subject]))
    .digest("hex");
}

export async function takeAuthRate(
  tx: Transaction,
  bucket: string,
  { limit, seconds }: { limit: number; seconds: number },
) {
  const { rows } = await tx.execute<{ retry: number; expires_at: string }>(sql`
    INSERT INTO ${rate} AS r(bucket,used,expires_at)
    VALUES(${bucket},1,clock_timestamp()+${seconds}*interval '1 second')
    ON CONFLICT(bucket) DO UPDATE SET
      used=CASE WHEN r.expires_at<=clock_timestamp() THEN 1 ELSE r.used+1 END,
      expires_at=CASE WHEN r.expires_at<=clock_timestamp()
        THEN clock_timestamp()+${seconds}*interval '1 second' ELSE r.expires_at END
    WHERE r.expires_at<=clock_timestamp() OR r.used<${limit}
    RETURNING ${retry} AS retry, expires_at::text AS expires_at`);
  if (rows[0])
    return { allowed: true as const, retryAfter: rows[0].retry, expiresAt: rows[0].expires_at };
  // A rejected upsert still locks the conflicting row until the caller finishes.
  const blocked = await tx.execute<{ retry: number }>(
    sql`SELECT ${retry} AS retry FROM ${rate} WHERE bucket=${bucket}`,
  );
  return { allowed: false as const, retryAfter: blocked.rows[0]?.retry ?? seconds };
}

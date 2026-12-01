/** @file deadlines.ts @description Database-clock match and party deadline discovery. @module events */
import { reviewPending } from "../../matches/review/pending.ts";
import { matchSubmissionDeadline } from "../../matches/rules/ledger.ts";
import { sql, type SQL } from "drizzle-orm";
import type { ConnectionScope } from "@quorem/database/core";
import type { DeadlineStore } from "../../../../modules/events/scheduling/scheduling.ts";
type Run = <T>(fn: (scope: ConnectionScope) => Promise<T>) => Promise<T>;
const options = { statementTimeoutMs: 5000, lockTimeoutMs: 1000, readOnly: true };
const due = sql`CASE WHEN m.started_at IS NULL THEN m.expires_at WHEN m.finalizing_at IS NOT NULL THEN m.finalizing_at + interval '2 minutes' ELSE ${matchSubmissionDeadline(sql`m`)} END`;
const shardOf = (id: SQL, shards: number) =>
  sql`mod((('x'||substr(${id}::text,1,8))::bit(32)::bigint),${shards})`;

/** Discover only shards with a deadline or a receipt to repair. */
export async function occupiedDeadlineShards(run: Run, shards: number): Promise<number[]> {
  if (!Number.isSafeInteger(shards) || shards < 1 || shards > 256)
    throw new RangeError("Invalid shard count");
  return run((scope) =>
    scope.transaction(options, async (tx) => {
      const { rows } = await tx.execute<{ shard: number }>(sql`
        SELECT ${shardOf(sql`id`, shards)}::int AS shard FROM matches WHERE state NOT IN ('completed','cancelled')
        UNION SELECT ${shardOf(sql`match_id`, shards)}::int FROM match_reconciliation_pending
        UNION SELECT ${shardOf(sql`id`, shards)}::int FROM parties WHERE disbanded_at IS NULL
        UNION SELECT shard FROM deadline_prearms WHERE purpose='deadline' AND shard<${shards}`);
      return rows.map(({ shard }) => shard);
    }),
  );
}

const candidates = (shard: number, shards: number) => {
  if (
    !Number.isSafeInteger(shards) ||
    shards < 1 ||
    shards > 256 ||
    !Number.isSafeInteger(shard) ||
    shard < 0 ||
    shard >= shards
  )
    throw new RangeError("Invalid shard");
  return sql`WITH pending AS (
    SELECT m.id::text AS id,NULL::text AS generation,${due} AS due FROM matches m
    WHERE m.state NOT IN ('completed','cancelled') AND ${shardOf(sql`m.id`, shards)}=${shard}
      AND NOT EXISTS (SELECT FROM match_reconciliation_pending p WHERE p.match_id=m.id)
    UNION ALL
    SELECT p.match_id::text,p.generation::text,statement_timestamp()
    FROM match_reconciliation_pending p WHERE ${shardOf(sql`p.match_id`, shards)}=${shard}
    UNION ALL
    SELECT 'party:'||p.id::text,NULL::text,LEAST(p.countdown_ends_at,
      (SELECT min(l.expires_at) FROM realtime_presence_leases l WHERE l.topic='/parties/'||p.id::text),
      CASE WHEN EXISTS(SELECT 1 FROM matches m WHERE m.id=p.current_match_id AND m.state IN ('completed','cancelled')) THEN clock_timestamp()+CASE WHEN ${reviewPending(sql`p.current_match_id`)} THEN interval '2 seconds' ELSE interval '0 seconds' END END,
      (SELECT min(GREATEST(pm.last_seen_at+interval '5 minutes',COALESCE((SELECT max(l.expires_at) FROM realtime_presence_leases l WHERE l.subject=pm.owner_id),'-infinity'::timestamptz))) FROM party_members pm WHERE pm.party_id=p.id),
      (SELECT min(COALESCE(GREATEST((SELECT max(l.expires_at) FROM platform_presence_leases l WHERE l.owner_id=pm.owner_id),(SELECT max(l.expires_at) FROM realtime_presence_leases l WHERE l.subject=pm.owner_id)),clock_timestamp())) FROM party_members pm WHERE pm.party_id=p.id AND pm.ready))
    FROM parties p WHERE p.disbanded_at IS NULL AND ${shardOf(sql`p.id`, shards)}=${shard}
  )`;
};
export function postgresDeadlines(run: Run): DeadlineStore {
  return {
    async candidates(shard, shards, limit) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
        throw new RangeError("Invalid batch");
      return run((scope) =>
        scope.transaction(options, async (tx) =>
          (
            await tx.execute(
              sql`${candidates(shard, shards)} SELECT id,generation FROM pending WHERE due<=clock_timestamp() ORDER BY due,id LIMIT ${limit}`,
            )
          ).rows.map((row) => ({
            id: String(row.id),
            generation: typeof row.generation === "string" ? row.generation : null,
          })),
        ),
      );
    },
    async delay(shard, shards) {
      return run((scope) =>
        scope.transaction(options, async (tx) => {
          const result = await tx.execute(
            sql`${candidates(shard, shards)} SELECT CEIL(EXTRACT(EPOCH FROM (min(due)-clock_timestamp()))*1000)::bigint AS delay FROM pending`,
          );
          return result.rows[0]?.delay == null ? null : Math.max(0, Number(result.rows[0].delay));
        }),
      );
    },
  };
}

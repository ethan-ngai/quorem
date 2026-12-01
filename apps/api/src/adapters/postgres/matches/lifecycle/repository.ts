import { executeRuleAction } from "../rules/actions.ts";
import {
  effectiveEvent,
  matchSubmissionDeadline,
  competitiveSubject,
  recordRuleEvent,
  victoryCost,
} from "../rules/ledger.ts";
import { reviewPending } from "../review/pending.ts";
/** @file repository.ts @description Transactional match lifecycle and idempotency. @module matches */
import { sql } from "drizzle-orm";
import { readinessSettings, type ReportMatchRuleRequest } from "@quorem/contracts/match-rules";
import type { ConnectionScope, Transaction } from "@quorem/database/core";
import { ApplicationError } from "../../../../application/error.ts";
import type { Principal } from "../../../../modules/identity/model.ts";
import {
  normalizeSettings,
  type Lifecycle,
  type Settings,
} from "../../../../modules/matches/lifecycle/model.ts";
import {
  activateDeadline,
  matchDeadlineShard,
  type Coordinator,
  type Receipts,
} from "../../../../modules/events/scheduling/scheduling.ts";
import { consumePrearm } from "../../events/scheduling/prearm.ts";
import { capabilitiesInTransaction } from "../../access/repository.ts";
import { guestMayReadMatch } from "../../identity/guest.ts";
import { selectMatchCandidate, validateSelectedMatchProblem } from "../selection/repository.ts";
import { finishMatch, matchEvent, reconcileMatch } from "../reconcile/repository.ts";
import { digest, fingerprint, inviteCipher, settingsBody, token } from "./crypto.ts";
type Run = <T>(fn: (scope: ConnectionScope) => Promise<T>) => Promise<T>;
const options = { statementTimeoutMs: 5000, lockTimeoutMs: 1000 };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missing = () => new ApplicationError("not_found", "Match not found", 404);
const transition = (message: string) => new ApplicationError("invalid_transition", message, 409);
export type MatchRecord = {
  host: string;
  state: string;
  mode: string;
  started: boolean;
  outcome: unknown;
  access: string;
  settings: Settings;
};
/** Locks the current owner before the aggregate. */
export async function lockMatchOwner(tx: Transaction, who: Principal) {
  const row = (
    await tx.execute<{ kind: string }>(
      sql`SELECT kind FROM users WHERE id=${who.userId} AND NOT disabled FOR NO KEY UPDATE`,
    )
  ).rows[0];
  if (!row || (row.kind === "guest") !== (who.kind === "guest")) throw missing();
}
/** Locks host authority before the aggregate; recheck the host after locking the match. */
export async function lockMatchHost(tx: Transaction, id: string): Promise<string> {
  if (!uuid.test(id)) throw missing();
  const row = (
    await tx.execute<{ host: string }>(
      sql`SELECT h.id AS host FROM matches m JOIN users h ON h.id=m.host_owner_id AND NOT h.disabled WHERE m.id=${id}::uuid FOR SHARE OF h`,
    )
  ).rows[0];
  if (!row) throw missing();
  return row.host;
}
/** Caller must lock the owner first for mutating commands. */
export async function lockMatch(tx: Transaction, id: string): Promise<MatchRecord> {
  if (!uuid.test(id)) throw missing();
  const row = (
    await tx.execute<{
      host: string;
      state: string;
      mode: string;
      started: boolean;
      outcome: unknown;
      access: string;
      settings: Settings;
    }>(
      sql`SELECT host_owner_id AS host,state,mode,started_at IS NOT NULL AS started,outcome,access_mode AS access,jsonb_strip_nulls(jsonb_build_object('questionFilters',question_filters,'admissionLocked',admission_locked,'accessMode',access_mode,'mode',mode,'difficulties',difficulties,'questionSelection',NULLIF(question_selection,'random'),'selectedProblemVersionId',selected_publication_id::text,'rules',rules,'difficulty',difficulties[1],'durationMinutes',duration_minutes)) AS settings FROM matches WHERE id=${id}::uuid FOR UPDATE`,
    )
  ).rows[0];
  if (!row) throw missing();
  return row;
}
/** Revalidates scoped guest credentials and current membership under the match lock. */
export async function requireMatchMember(tx: Transaction, who: Principal, id: string) {
  if (who.kind === "guest" && !(await guestMayReadMatch(tx, who, id))) throw missing();
  if (
    !(
      await tx.execute(
        sql`SELECT 1 FROM match_participants p JOIN matches m ON m.id=p.match_id JOIN users h ON h.id=m.host_owner_id AND NOT h.disabled WHERE p.match_id=${id}::uuid AND p.owner_id=${who.userId}`,
      )
    ).rows.length
  )
    throw missing();
}
/** Caller has authorized membership and holds the aggregate lock. */
export async function matchSnapshot(tx: Transaction, id: string, owner: string): Promise<unknown> {
  const row = (
    await tx.execute<{ data: unknown }>(
      sql`SELECT jsonb_strip_nulls(jsonb_build_object('id',m.id,'partyId',m.party_id,'reviewPending',${reviewPending(sql`m.id`)},'shareFinalCode',m.review_final_code AND m.share_code_after_match,'version',m.version::text,'state',m.state,'serverNow',clock_timestamp(),'hostUserId',h.participant_id,'expiresAt',m.expires_at,'questionFilters',m.question_filters,'admissionLocked',m.admission_locked,'accessMode',m.access_mode,'mode',m.mode,'factionNames',m.faction_names,'difficulties',m.difficulties,'questionSelection',NULLIF(m.question_selection,'random'),'selectedProblemVersionId',m.selected_publication_id,'rules',m.rules,'difficulty',COALESCE(v.difficulty,m.difficulties[1]),'durationMinutes',m.duration_minutes,'startedAt',m.started_at,'deadline',m.deadline,'submissionDeadline',NULLIF(${matchSubmissionDeadline(sql`m`)},m.deadline),'finalizingAt',m.finalizing_at,'problemVersionId',m.publication_id,'outcome',m.outcome,'drawOfferId',CASE WHEN m.state='active' AND m.draw_offer_owner_id IS NOT NULL THEN m.draw_offer_id END,'drawOfferUserId',CASE WHEN m.state='active' THEN (SELECT participant_id FROM users WHERE id=m.draw_offer_owner_id) END,'participants',COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('userId',u.participant_id,'team',p.team,'competitorId',COALESCE(p.competitor_id,p.owner_id),'displayName',u.display_name,'color',NULLIF(u.profile_color,0),'image',NULLIF(u.profile_image,''),'ready',p.ready,'presence',CASE WHEN EXISTS (SELECT 1 FROM realtime_presence_leases lease WHERE lease.topic='/matches/'||m.id::text AND lease.subject=p.owner_id AND lease.expires_at>clock_timestamp()) THEN 'online' ELSE 'offline' END,'workspaceId',CASE WHEN p.owner_id=${owner} THEN p.workspace_id END,'submissionState',NULLIF(p.submission_state,''),'forfeited',p.forfeited,'guest',u.kind='guest','bestScore',CASE WHEN m.started_at IS NOT NULL AND v.id IS NOT NULL THEN jsonb_build_object('passed',p.best_passed,'total',CASE WHEN v.odyssey IS NOT NULL THEN (SELECT count(*) FROM problem_odyssey_cases WHERE publication_id=v.id) ELSE (SELECT count(*) FROM problem_test_cases WHERE publication_id=v.id) END) END)) ORDER BY p.seat) FROM match_participants p JOIN users u ON u.id=p.owner_id WHERE p.match_id=m.id),'[]'::jsonb),'ruleEvents',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',e.id,'userId',u.participant_id,'kind',e.kind,'action',e.action,'competitorId',e.competitor_id,'seconds',e.seconds,'points',e.points,'awaySeconds',e.away_seconds,'occurredAt',e.occurred_at) ORDER BY e.occurred_at,e.id) FROM (SELECT * FROM match_rule_events history WHERE history.match_id=m.id AND history.action IN ('announce','penalty') AND (history.kind<>'submission' OR history.action='penalty') ORDER BY history.occurred_at DESC LIMIT 100) e JOIN users u ON u.id=e.owner_id WHERE ${effectiveEvent(sql`e`)}),'[]'::jsonb))) AS data FROM matches m JOIN users h ON h.id=m.host_owner_id LEFT JOIN question_publications v ON v.id=m.publication_id WHERE m.id=${id}::uuid`,
    )
  ).rows[0];
  if (!row) throw missing();
  const data = row.data as {
    participants: Array<Record<string, unknown> & { competitorId: string }>;
  };
  const totals = (
    await tx.execute<{
      subject: string;
      seconds: number;
      points: number;
      adjusted: number;
      cooldown: string | null;
      revealed: string[];
    }>(sql`
    SELECT COALESCE(p.competitor_id,p.owner_id) AS subject,
      COALESCE(sum(e.seconds),0)::int AS seconds,COALESCE(sum(e.points),0)::int AS points,
      p.best_percentage-COALESCE(sum(e.points),0) AS adjusted,
      max(e.occurred_at) FILTER(WHERE e.kind='submission') + make_interval(secs=>COALESCE((m.rules->'submissions'->>'cooldownSeconds')::int,0)) AS cooldown,
      COALESCE(array_agg(DISTINCT e.kind) FILTER(WHERE e.kind IN ('topics','complexity')),'{}') AS revealed
    FROM match_participants p JOIN matches m ON m.id=p.match_id
    LEFT JOIN match_rule_events e ON e.match_id=p.match_id AND e.competitor_id=COALESCE(p.competitor_id,p.owner_id) AND ${effectiveEvent(sql`e`)}
    WHERE p.match_id=${id}::uuid GROUP BY p.match_id,p.owner_id,m.id
  `)
  ).rows;
  for (const participant of data.participants) {
    const total = totals.find((t) => t.subject === participant.competitorId)!;
    Object.assign(participant, {
      penaltySeconds: total.seconds,
      penaltyPoints: total.points,
      adjustedScore: total.adjusted,
      ...(total.cooldown ? { cooldownUntil: total.cooldown } : {}),
      revealedAssistance: total.revealed,
    });
  }
  return data;
}
export async function hosting(tx: Transaction, owner: string, mode: string) {
  const user = (
    await tx.execute<{ kind: string }>(
      sql`SELECT kind FROM users WHERE id=${owner} AND NOT disabled`,
    )
  ).rows[0];
  if (user?.kind !== "account")
    throw new ApplicationError("forbidden", "An account is required to host", 403);
  if (mode === "guests_allowed" && !(await capabilitiesInTransaction(tx, owner)).hostGuests)
    throw new ApplicationError(
      "entitlement_required",
      "Guest hosting requires an eligible plan",
      403,
    );
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => JSON.stringify(k) + ":" + stable(v))
      .join(",")}}`;
  return JSON.stringify(value);
}
export async function start(tx: Transaction, id: string, m: MatchRecord) {
  await hosting(tx, m.host, m.access);
  const people = (
    await tx.execute<{ owner: string }>(
      sql`SELECT owner_id AS owner FROM match_participants WHERE match_id=${id}::uuid ORDER BY seat`,
    )
  ).rows;
  const chosen = await selectMatchCandidate(
    tx,
    m.host,
    m.settings,
    people.map((person) => person.owner),
    id,
  );
  await tx.execute(
    sql`UPDATE matches SET state='active',review_final_code=true,publication_id=${chosen.id}::uuid,started_at=clock_timestamp(),deadline=clock_timestamp()+make_interval(mins=>duration_minutes) WHERE id=${id}::uuid`,
  );
  for (const person of people) {
    const workspace = crypto.randomUUID();
    await tx.execute(
      sql`INSERT INTO workspaces(id,owner_id,publication_id,language,kind,match_id) VALUES(${workspace}::uuid,${person.owner},${chosen.id}::uuid,${chosen.sql ? "postgresql" : "python"},'match',${id}::uuid)`,
    );
    await tx.execute(
      sql`UPDATE match_participants SET workspace_id=${workspace}::uuid WHERE match_id=${id}::uuid AND owner_id=${person.owner}`,
    );
  }
}
/** Shared transaction owner for match command idempotency and encrypted invitation replay. */
export function matchCommandOwner(run: Run, inviteKey: Uint8Array) {
  const cipher = inviteCipher(inviteKey);
  const transact = <T>(f: (tx: Transaction) => Promise<T>) =>
    run((scope) => scope.transaction(options, f));
  async function command(
    who: Principal,
    route: string,
    key: string,
    body: unknown,
    action: (tx: Transaction) => Promise<unknown>,
    receipt?: { id: string; shard: number },
    replayGuard?: (tx: Transaction, value: unknown) => Promise<void>,
    bodyHash?: string,
  ) {
    if (!key || new TextEncoder().encode(key).length > 128)
      throw new ApplicationError("invalid_input", "Idempotency-Key required", 400);
    const hash = bodyHash ?? (await fingerprint(body));
    return transact(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${who.userId + ":" + route + ":" + key},740040))`,
      );
      await lockMatchOwner(tx, who);
      const prior = (
        await tx.execute<{ hash: string; response: unknown }>(
          sql`SELECT body_hash AS hash,response FROM match_idempotency WHERE owner_id=${who.userId} AND route=${route} AND key=${key} AND expires_at>clock_timestamp()`,
        )
      ).rows[0];
      if (prior) {
        if (prior.hash !== hash)
          throw new ApplicationError(
            "idempotency_conflict",
            "Key was used for a different command",
            409,
          );
        const value =
          route === "create" || route === "rotate"
            ? await cipher.open(prior.response)
            : prior.response;
        if (replayGuard) await replayGuard(tx, value);
        else if (
          route !== "create" &&
          route.includes(":") &&
          (who.kind === "guest" || !route.startsWith("leave:"))
        ) {
          const matchId = route.slice(route.indexOf(":") + 1);
          await lockMatch(tx, matchId);
          await requireMatchMember(tx, who, matchId);
        }
        if (receipt) await consumePrearm(tx, receipt.id, receipt.shard);
        return value;
      }
      const value = await action(tx);
      if (receipt) await consumePrearm(tx, receipt.id, receipt.shard);
      const stored = route === "create" || route === "rotate" ? await cipher.seal(value) : value;
      await tx.execute(
        sql`INSERT INTO match_idempotency(owner_id,route,key,body_hash,response,expires_at) VALUES(${who.userId},${route},${key},${hash},${JSON.stringify(stored)}::jsonb,clock_timestamp()+interval '24 hours') ON CONFLICT(owner_id,route,key) DO UPDATE SET body_hash=EXCLUDED.body_hash,response=EXCLUDED.response,expires_at=EXCLUDED.expires_at`,
      );
      return value;
    });
  }
  return command;
}
export function matchLifecycle(
  run: Run,
  deps: {
    inviteKey: Uint8Array;
    receipts: Pick<Receipts, "create">;
    coordinator: Coordinator;
    shards: number;
    guestCreation: boolean;
  },
): Lifecycle {
  if (!Number.isInteger(deps.shards) || deps.shards < 1 || deps.shards > 256)
    throw new RangeError("Invalid shard count");
  const shard = (id: string) => matchDeadlineShard(id, deps.shards);
  const transact = <T>(f: (tx: Transaction) => Promise<T>) =>
    run((scope) => scope.transaction(options, f));
  const command = matchCommandOwner(run, deps.inviteKey);
  const arm = <T>(id: string, fn: (receipt: { id: string; shard: number }) => Promise<T>) =>
    activateDeadline(deps.receipts, deps.coordinator, shard(id), (fence) =>
      fn({ id: fence, shard: shard(id) }),
    );
  return {
    async ruleAction(who, id, key, input) {
      const perform = (receipt?: { id: string; shard: number }) =>
        command(
          who,
          `rule-action:${id}`,
          key,
          input,
          async (tx) => {
            await lockMatch(tx, id);
            await requireMatchMember(tx, who, id);
            await reconcileMatch(tx, id);
            const m = await lockMatch(tx, id);
            if (m.state !== "active") throw transition("Match is not active");
            const result = await executeRuleAction(tx, id, who.userId, m.settings.rules, input);
            if (result.revealed && !result.quote.alreadyRevealed)
              await matchEvent(tx, id, "match.updated");
            return result;
          },
          receipt,
        );
      return (await (input.approval?.seconds && uuid.test(id)
        ? arm(id, perform)
        : perform())) as import("@quorem/contracts/match-rules").RuleActionResult;
    },
    async create(who, key, input) {
      const s = normalizeSettings(input);
      if (s.mode === "factions")
        throw new ApplicationError(
          "invalid_input",
          "Create a private lobby to organize Factions teams",
          400,
        );
      if (s.accessMode === "guests_allowed" && !deps.guestCreation)
        throw new ApplicationError(
          "guest_hosting_paused",
          "Guest hosting is temporarily paused",
          409,
        );
      const id = crypto.randomUUID();
      return arm(id, (receipt) =>
        command(
          who,
          "create",
          key,
          settingsBody(s),
          async (tx) => {
            await hosting(tx, who.userId, s.accessMode);
            await validateSelectedMatchProblem(tx, who.userId, s);
            if (
              (await tx.execute(sql`SELECT 1 FROM match_reservations WHERE owner_id=${who.userId}`))
                .rows.length
            )
              throw new ApplicationError("user_busy", "Another match is active", 409);
            const secret = token(),
              hash = await digest(secret);
            await tx.execute(
              sql`INSERT INTO matches(id,host_owner_id,invite_hash,expires_at,duration_minutes,state,mode,difficulties,selected_publication_id,rules,access_mode,admission_locked,question_filters,question_selection) VALUES(${id}::uuid,${who.userId},${hash},clock_timestamp()+interval '24 hours',${s.durationMinutes},'waiting',${s.mode},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(s.difficulties)}::jsonb)),NULLIF(${s.selectedProblemVersionId ?? ""},'')::uuid,${JSON.stringify(s.rules)}::jsonb,${s.accessMode},${s.admissionLocked},${JSON.stringify(s.questionFilters)}::jsonb,${s.questionSelection ?? "random"})`,
            );
            await tx.execute(
              sql`INSERT INTO match_participants(match_id,owner_id,seat) VALUES(${id}::uuid,${who.userId},1)`,
            );
            await tx.execute(
              sql`INSERT INTO match_reservations(owner_id,match_id) VALUES(${who.userId},${id}::uuid)`,
            );
            await matchEvent(tx, id, "match.updated");
            return { id, state: "waiting", inviteUrl: `/invite/${secret}` };
          },
          receipt,
        ),
      );
    },
    async read(who, id) {
      return transact(async (tx) => {
        await lockMatchOwner(tx, who);
        await lockMatch(tx, id);
        await requireMatchMember(tx, who, id);
        await reconcileMatch(tx, id);
        return matchSnapshot(tx, id, who.userId);
      });
    },
    async current(who) {
      return transact(async (tx) => {
        await lockMatchOwner(tx, who);
        const row = (
          await tx.execute<{ id: string }>(
            sql`SELECT r.match_id::text AS id FROM match_reservations r JOIN match_participants p ON p.match_id=r.match_id AND p.owner_id=r.owner_id WHERE r.owner_id=${who.userId} AND NOT p.forfeited`,
          )
        ).rows[0];
        if (!row) return null;
        await lockMatch(tx, row.id);
        await requireMatchMember(tx, who, row.id);
        await reconcileMatch(tx, row.id);
        const m = await lockMatch(tx, row.id);
        return m.outcome ? null : matchSnapshot(tx, row.id, who.userId);
      });
    },
    async mutate(who, id, key, action, input) {
      const body = action === "settings" ? normalizeSettings(input) : input;
      if (action === "ready" && typeof body !== "boolean")
        throw new ApplicationError("invalid_input", "Ready is required", 400);
      const ruleEvent = action === "rule-events" ? (body as ReportMatchRuleRequest) : undefined;
      const returned = ruleEvent?.departureId !== undefined ? ruleEvent : undefined;
      if (!uuid.test(id)) throw missing();
      // Keep the original receipt fingerprint for departure and clipboard reports.
      const payload =
        action === "settings"
          ? settingsBody(body as Settings)
          : ruleEvent
            ? (returned ?? ruleEvent.kind)
            : action === "ready" ||
                action === "accept-draw" ||
                action === "decline-draw" ||
                action === "revoke-draw"
              ? body
              : {};
      const perform = (receipt?: { id: string; shard: number }) =>
        command(
          who,
          `${action}:${id}`,
          key,
          payload,
          async (tx) => {
            let m = await lockMatch(tx, id);
            await requireMatchMember(tx, who, id);
            if (action !== "forfeit") {
              await reconcileMatch(tx, id);
              m = await lockMatch(tx, id);
            }
            const closed = m.outcome !== null;
            let suppressEvent = false;
            if (action === "settings") {
              const s = body as Settings;
              if (s.accessMode === "guests_allowed" && !deps.guestCreation)
                throw new ApplicationError(
                  "guest_hosting_paused",
                  "Guest hosting is temporarily paused",
                  409,
                );
              if (
                m.host !== who.userId &&
                (m.settings.rules.settingsEditors !== "everyone" ||
                  s.rules.settingsEditors !== m.settings.rules.settingsEditors ||
                  s.accessMode !== m.settings.accessMode ||
                  s.admissionLocked !== m.settings.admissionLocked)
              )
                throw new ApplicationError(
                  "forbidden",
                  "Only the host can change lobby permissions",
                  403,
                );
              if (m.started || closed) throw transition("Match settings are fixed");
              const count = Number(
                (
                  await tx.execute<{ n: string }>(
                    sql`SELECT count(*)::text AS n FROM match_participants WHERE match_id=${id}::uuid`,
                  )
                ).rows[0].n,
              );
              if (count > (s.mode === "free-for-all" ? 8 : 2))
                throw transition("Too many players for this mode");
              await hosting(tx, m.host, s.accessMode);
              await validateSelectedMatchProblem(tx, m.host, s);
              if (
                s.accessMode === "accounts_only" &&
                (
                  await tx.execute(
                    sql`SELECT 1 FROM match_participants p JOIN users u ON u.id=p.owner_id WHERE p.match_id=${id}::uuid AND u.kind='guest' LIMIT 1`,
                  )
                ).rows.length
              )
                throw transition("Remove guests before disabling guest access");
              if (stable(settingsBody(m.settings)) === stable(settingsBody(s)))
                suppressEvent = true;
              else if (stable(readinessSettings(m.settings)) === stable(readinessSettings(s)))
                await tx.execute(
                  sql`UPDATE matches SET admission_locked=${s.admissionLocked},rules=${JSON.stringify(s.rules)}::jsonb WHERE id=${id}::uuid`,
                );
              else {
                await tx.execute(
                  sql`UPDATE matches SET duration_minutes=${s.durationMinutes},mode=${s.mode},difficulties=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(s.difficulties)}::jsonb)),selected_publication_id=NULLIF(${s.selectedProblemVersionId ?? ""},'')::uuid,rules=${JSON.stringify(s.rules)}::jsonb,access_mode=${s.accessMode},admission_locked=${s.admissionLocked},question_filters=${JSON.stringify(s.questionFilters)}::jsonb,question_selection=${s.questionSelection ?? "random"},state='waiting' WHERE id=${id}::uuid`,
                );
                await tx.execute(
                  sql`UPDATE match_participants SET ready=false WHERE match_id=${id}::uuid`,
                );
              }
            } else if (action === "ready") {
              if (!["waiting", "ready"].includes(m.state))
                throw transition("Match has started or closed");
              await tx.execute(
                sql`UPDATE match_participants SET ready=${body as boolean},presence='offline' WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
              );
              const counts = (
                await tx.execute<{ total: number; ready: number }>(
                  sql`SELECT count(*)::int AS total,count(*) FILTER(WHERE ready)::int AS ready FROM match_participants WHERE match_id=${id}::uuid`,
                )
              ).rows[0];
              if (m.mode === "showdown" && counts.total === 2 && counts.ready === 2)
                await start(tx, id, m);
              else
                await tx.execute(
                  sql`UPDATE matches SET state=${counts.ready ? "ready" : "waiting"} WHERE id=${id}::uuid`,
                );
            } else if (action === "start") {
              if (m.host !== who.userId)
                throw new ApplicationError("forbidden", "Only the host can start", 403);
              if (m.mode !== "free-for-all" || !["waiting", "ready"].includes(m.state))
                throw transition("Match cannot start");
              const c = (
                await tx.execute<{ total: number; ready: number }>(
                  sql`SELECT count(*)::int AS total,count(*) FILTER(WHERE ready)::int AS ready FROM match_participants WHERE match_id=${id}::uuid`,
                )
              ).rows[0];
              if (c.total < 2 || c.total !== c.ready) throw transition("All players must be ready");
              await start(tx, id, m);
            } else if (returned) {
              const resource = `${who.userId}:${returned.departureId}`;
              const updated = await tx.execute(sql`
                UPDATE match_rule_events SET away_seconds=${returned.awaySeconds}
                WHERE match_id=${id}::uuid AND owner_id=${who.userId} AND kind='focus'
                  AND resource_key=${resource} AND away_seconds IS NULL
                RETURNING id
              `);
              suppressEvent = !updated.rows.length;
            } else if (ruleEvent) {
              if (m.state !== "active") throw transition("Match is not active");
              const { kind } = ruleEvent;
              const [participant] = (
                await tx.execute<{ forfeited: boolean; allowed: boolean }>(
                  sql`SELECT forfeited,(last_rule_event_at IS NULL OR last_rule_event_at<=clock_timestamp()-interval '2 seconds') AS allowed FROM match_participants WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                )
              ).rows;
              if (participant.forfeited) throw transition("Participant forfeited");
              const action = m.settings.rules[kind];
              if (
                !["announce", "penalty"].includes(action) ||
                (kind !== "focus" && !participant.allowed)
              )
                suppressEvent = true;
              else {
                const subject = await competitiveSubject(tx, id, who.userId);
                const warnings =
                  kind === "focus"
                    ? Number(
                        (
                          await tx.execute<{ n: number }>(
                            sql`SELECT count(*)::int AS n FROM match_rule_events WHERE match_id=${id}::uuid AND competitor_id=${subject} AND kind='focus'`,
                          )
                        ).rows[0].n,
                      )
                    : Infinity;
                const charged =
                  action === "penalty" && warnings >= m.settings.rules.focusFreeWarnings;
                await recordRuleEvent(tx, {
                  match: id,
                  actor: who.userId,
                  subject,
                  kind,
                  resource: kind === "focus" ? `${who.userId}:${key}` : undefined,
                  action: charged ? "penalty" : "announce",
                  cost: charged
                    ? victoryCost(
                        m.settings.rules,
                        m.settings.rules.behavioralSeconds,
                        m.settings.rules.behavioralPoints,
                      )
                    : { seconds: 0, points: 0 },
                });
                if (kind !== "focus")
                  await tx.execute(
                    sql`UPDATE match_participants SET last_rule_event_at=clock_timestamp() WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                  );
              }
            } else if (action === "leave") {
              if (!closed) {
                if (m.started)
                  await tx.execute(
                    sql`UPDATE match_participants SET presence='offline' WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                  );
                else if (m.host === who.userId)
                  await finishMatch(tx, id, "cancelled", null, "host_left");
                else {
                  await tx.execute(
                    sql`UPDATE match_participants SET ready=false,presence='offline' WHERE match_id=${id}::uuid`,
                  );
                  await tx.execute(
                    sql`DELETE FROM match_reservations WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                  );
                  await tx.execute(sql`UPDATE matches SET state='waiting' WHERE id=${id}::uuid`);
                }
              }
            } else if (
              action === "offer-draw" ||
              action === "accept-draw" ||
              action === "decline-draw" ||
              action === "revoke-draw"
            ) {
              if (m.mode !== "showdown" || m.state !== "active")
                throw transition("Draw offers require an active Showdown");
              const [draw] = (
                await tx.execute<{
                  offer: string | null;
                  offerId: string | null;
                  eligible: boolean;
                }>(
                  sql`SELECT m.draw_offer_owner_id AS offer, m.draw_offer_id AS "offerId",
                    ${matchSubmissionDeadline(sql`m`)}>clock_timestamp()
                      AND (SELECT count(*) FROM match_participants WHERE match_id=m.id AND NOT forfeited)=2
                      AND EXISTS (SELECT 1 FROM match_participants WHERE match_id=m.id AND owner_id=${who.userId} AND NOT forfeited) AS eligible
                    FROM matches m WHERE m.id=${id}::uuid`,
                )
              ).rows;
              if (!draw?.eligible) throw transition("The draw window has closed");
              if (action === "offer-draw") {
                if (draw.offer && draw.offer !== who.userId)
                  throw transition("Your opponent has already offered a draw");
                suppressEvent = draw.offer === who.userId;
                if (!suppressEvent)
                  await tx.execute(
                    sql`UPDATE matches SET draw_offer_owner_id=${who.userId},draw_offer_id=gen_random_uuid() WHERE id=${id}::uuid`,
                  );
              } else {
                if (!draw.offer || draw.offerId !== body)
                  throw transition("This draw offer is no longer pending");
                if ((draw.offer === who.userId) !== (action === "revoke-draw"))
                  throw transition("You cannot take this action on the draw offer");
                if (action === "accept-draw") {
                  await finishMatch(tx, id, "draw", null, "agreed_draw");
                } else {
                  await tx.execute(
                    sql`UPDATE matches SET draw_offer_owner_id=NULL,draw_offer_id=NULL WHERE id=${id}::uuid`,
                  );
                }
              }
            } else if (action === "forfeit" && !closed) {
              if (m.mode === "factions")
                throw new ApplicationError("forbidden", "Team concession requires a vote", 403);
              if (!m.started)
                await finishMatch(tx, id, "cancelled", null, "forfeit_without_opponent");
              else {
                await tx.execute(
                  sql`UPDATE match_participants SET forfeited=true WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                );
                await tx.execute(
                  sql`DELETE FROM match_reservations WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
                );
                const remaining = (
                  await tx.execute<{ n: number; winner: string | null }>(
                    sql`SELECT count(*)::int AS n,min(owner_id) AS winner FROM match_participants WHERE match_id=${id}::uuid AND NOT forfeited`,
                  )
                ).rows[0];
                if (remaining.n === 1)
                  await finishMatch(tx, id, "win", remaining.winner, "forfeit");
                else if (!remaining.n)
                  await finishMatch(tx, id, "cancelled", null, "forfeit_without_opponent");
                else await reconcileMatch(tx, id);
              }
            }
            m = await lockMatch(tx, id);
            if (!suppressEvent) {
              if (returned) await matchEvent(tx, id, "match.updated");
              else if (!closed)
                await matchEvent(tx, id, m.outcome ? "match.completed" : "match.updated");
            }
            const result = await matchSnapshot(tx, id, who.userId);
            if (action === "leave" && who.userId !== m.host && !m.started && !m.outcome) {
              await tx.execute(
                sql`DELETE FROM match_participants WHERE match_id=${id}::uuid AND owner_id=${who.userId}`,
              );
              const v = result as { participants: { userId: string }[] };
              const user = (
                await tx.execute<{ id: string }>(
                  sql`SELECT participant_id AS id FROM users WHERE id=${who.userId}`,
                )
              ).rows[0];
              v.participants = v.participants.filter((p) => p.userId !== user.id);
            }
            return result;
          },
          receipt,
        );
      return action === "ready" ||
        action === "start" ||
        action === "rule-events" ||
        action === "forfeit" ||
        action === "accept-draw"
        ? arm(id, perform)
        : perform();
    },
  };
}

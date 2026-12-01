# PostgreSQL hot queries

## December 2026 audit

On December 1, Neon suspended after five idle minutes. The primary was configured for 0.25–3 CU. PostgreSQL reported autovacuum enabled, 4 MiB `work_mem`, 901 server connections allowed, four cumulative temporary files, zero recorded deadlocks, and zero other client backends at the snapshot. The two largest cumulative sequential-read totals, 2.93 billion rows on runner snapshot cases and 2.13 billion on runner job inputs, were identical ten minutes later. That mostly quiet window does not attribute historical scans to current SQL. The active 15-minute sample logged two deadline alarms with 31 and 40 database calls. The Neon probe found `pg_stat_statements` available and uninstalled. Cloudflare denied the separate zone analytics query. [Database counters and Neon history](https://github.com/ethan-ngai/quorem/actions/runs/46763822660) · [Worker traffic](https://github.com/ethan-ngai/quorem/actions/runs/46764529241) · [Settings and grants](https://github.com/ethan-ngai/quorem/actions/runs/46765497879)

| Area | Changes and audit disposition |
| --- | --- |
| Deadlines, outboxes and retention | Batch receipt inspection and acknowledgement for Node and Workers. Locked receipts request another pass. Schedule the next Worker alarm before acknowledgement. Read repair records and active matches separately, reuse retention checkouts across individually committed statements, and combine blob deletion and acknowledgement after obtaining blob locks. |
| Judging and admission | Probe undelivered intents and unfinished jobs separately. Index the intent-to-job FK, guest attempt usage by submission, and the sparse match winner reference. Preserve scope capacity, lock order, teardown and attempt fencing. Runner hash FKs already have covering indexes. |
| Catalog, authoring, recommendations and dashboard | Use typed publication IDs and arrays. Check direct company membership through existing keys, share the detail projection, and gate topic visibility in the same detail query. Match selection filters sealed candidates in PostgreSQL and rechecks only the pinned choice. Recommendations and the dashboard still assemble owner-scoped histories for their ranking and streak semantics. |
| Auth, identity and mail | Share the fixed-window upsert. The row lock and unique bucket key serialize rate-limit writers. Keep live cookie, guest scope and expiry checks. |
| Workspaces, matches, parties, Factions and interviews | Preserve current owner/member/epoch checks, transaction boundaries and durable notices. Account/user histories, active-work exclusion and document delta queries already have appropriate leading keys. |
| Admin, imports, backfills and migrations | Admin queries are bounded on the response side. Catalog evidence remains an operator import. Maintain separate checked migration ledgers. Schema parity checks now cover RLS and mirror company observation constraint names. |
| Connections and settings | Keep the bounded Node checkout and Worker Hyperdrive paths. The snapshot supplies no case for higher connection limits, memory, altered autovacuum, or disabled scale-to-zero. |

On disposable PostgreSQL 18, a synthetic ledger with 100,000 jobs and intents, 12 unfinished jobs and four undelivered intents went from 1,671 shared buffers and 18.36 ms to 52 shared buffers and 0.05 ms for the execution deadline portion of the recovery query. A single child lookup by job ID fell from 935 shared buffers to four. These are single-run local plans. The receipt sweep now uses one inspection and up to one acknowledgement transaction per shard, replacing a list transaction and up to two transactions per receipt. The regular retention statements reuse seven checkouts where they previously used 27.

Production had one runtime login, no runtime-owned tables, write grants on 114 tables, and no RLS-enabled tables. The release now reconciles prior grants, permits catalog and solved-progress reads, and limits generated outbox writes to delivery metadata and retention. The retired cursor and JWKS tables remain operator-readable. The attempt inventory and stage genesis use default-deny RLS for nonowners, and the runtime cannot execute elevated trigger functions directly. User-owned rows still use the authorization rules in the product and auth repositories. Per-user RLS requires a verified principal contract across every connection entry point, including guest scopes and service work. [Production grants](https://github.com/ethan-ngai/quorem/actions/runs/46765497879) · [PostgreSQL row security](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)

After promotion, compare matched active windows using Worker database calls and PostgreSQL counter deltas. Installing `pg_stat_statements` separately on Neon would enable statement attribution. [Neon extension documentation](https://neon.com/docs/extensions/pg_stat_statements)

Work ledger [#733](https://github.com/ethan-ngai/quorem/issues/733).

## October 2026 audit

Work ledger: [#194](https://github.com/ethan-ngai/quorem/issues/194).

### Changes

- Bind UUID lookup parameters as UUIDs; do not cast indexed interview, submission or workspace IDs to text. Invalid/noncanonical-length IDs still return `not_found`; standard uppercase UUIDs resolve normally. `uuidLookup` provides the shared conversion for callers, including queue fencing.
- Add `entitlement_grants_unrevoked(user_id, feature) WHERE revoked_at IS NULL`: socket commands need current grants, not revoked history.
- Add `interview_execution_question(session_id, question_epoch, submission_id)`: current-question result lookup skips earlier question histories before joining submissions/jobs.
- Qualify `ORDER BY interview_outbox.sequence`: the selected `sequence::text` otherwise shadows the numeric column, producing lexical order and an unnecessary sort. The regression covers sequence 2, 10 and 100.

These indexes are included in the product schema baseline. Index creation in transactional migrations can lock populated tables; measure migration duration against hosted data before claiming interruption-free rollout.

### Local evidence

Measured 2026-10-25 with PostgreSQL in the local `quorem-postgres-1` Docker container, using separate disposable database `quorem_indexes_194`. `TestHotQueryPlans` builds 5,000 synthetic users and rooms, 300,000 grant rows (59 revoked and one unrevoked per synthetic user), 110,000 submissions/jobs/interview executions, 100,000 versioned document updates, and 5,000 presence rows. The target room has 10,000 execution records across questions; only its last eight belong to its current question. Jobs have 109,900 completed and 100 pending rows. Only 64 outbox rows remain unpublished.

The test runs `ANALYZE`, then captures `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`. Before plans temporarily hide the two new indexes in a rolled-back transaction and use the old SQL. After plans use the new SQL/indexes. No planner indexes/scan modes are forced. The document lookup uses the production query constant; latest-result and outbox queries likewise share their production constants. Other probes reproduce the listed hot predicate/join/order shapes. Synthetic rows are removed afterward.

Single-run execution times and total shared buffer hits plus reads from the top plan node:

| Query                               | Before ms / buffers | After ms / buffers | Observed plan change                                                                                               |
| ----------------------------------- | ------------------: | -----------------: | ------------------------------------------------------------------------------------------------------------------ |
| Document authorization/version read |          0.459 / 75 |         0.048 / 15 | Typed room key and unrevoked-grant index; the old plan could already reach the room PK through its membership join |
| Owner-scoped submission lookup      |          0.113 / 25 |          0.007 / 4 | Owner-history bitmap scan/filter becomes submission PK lookup                                                      |
| Latest current-question result      |         1.034 / 298 |         0.052 / 71 | Session-history bitmap/hash filtering becomes question-epoch index lookup                                          |
| Host entitlement existence          |          0.035 / 63 |          0.008 / 3 | All-history grant bitmap becomes unrevoked-grant index lookup                                                      |
| Pending interview outbox batch      |        5.074 / 2203 |        0.173 / 395 | Lexical sequence sort removed; numeric ordered index produces the limited batch directly                           |

These are local plan observations, not median benchmarks, production latency estimates, or capacity claims. Later probes benefit from pages warmed by earlier probes. Recently updated outbox index entries have not been vacuumed, affecting buffer counts. Buffer reductions, index conditions and removed sorts support the changes independently of millisecond ratios; repeat on the hosted data distribution for production evidence.

### Existing indexes retained

Observed after plans, without adding duplicate indexes:

| Path                                | Index / evidence                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------- |
| Identity binding plus user lookup   | `identity_bindings_pkey(issuer,subject)` and `users_pkey`; 0.033 ms / 6 buffers          |
| Incremental document pull           | `interview_updates_pkey(session_id,epoch,version)`; 0.025 ms / 23 buffers for 20 updates |
| Presence by room                    | `interview_presence_pkey(session_id,user_id,client_id)`; 0.009 ms / 3 buffers            |
| Membership authorization            | Existing room/user PK and `interview_members_user` partial index                         |
| Owner execution exclusion           | `owner_busy` partial unique index; 0.020 ms / 2 buffers                                  |
| Global pending-job count            | `jobs_claim` partial index-only scan; 0.021 ms / 4 buffers for 100 pending jobs          |
| Ready-job selection shape           | `jobs_claim` ordered scan plus incremental tie sort; 0.028 ms / 4 buffers                |
| Match and interview pending notices | Existing partial sequence indexes; interview SQL fixed rather than another index added   |
| Interview guest credential          | Existing token-hash PK and unique owner key                                              |

The separate Better Auth schema has session token uniqueness, `auth_session_user`, identity provider/account uniqueness, user/email keys, assurance-session PKs, and indexes for account ownership and expiry cleanup. The table above measures the product identity binding, not Better Auth request latency.

The claim probe isolates job eligibility/order/locking; it is not the complete claim transaction with authorization/fixture joins or global admission serialization. Indexes do not remove required transactional serialization. Queue mutation/fencing and wakeup changes are owned by the separate worker change.

### Reproduce

Use a separate disposable database: integration tests truncate fixtures. Never use the active development database.

```sh
docker exec quorem-postgres-1 createdb -U quorem quorem_indexes_194
QUOREM_TEST_DATABASE_URL='postgres://quorem:quorem@localhost:54329/quorem_indexes_194?sslmode=disable' \
QUOREM_TEST_QUERY_PLANS=1 \
go test ./apps/api/internal/adapters/postgres -run '^TestHotQueryPlans$' -count=1 -v
```

The local fixture credentials above are public development defaults. Save the emitted JSON plans when comparing environments. Ordinary PostgreSQL regressions also cover malformed lookup IDs, uppercase UUIDs and numeric outbox ordering.

BEGIN READ ONLY;

SELECT statement_timestamp() AS sampled_at, stats_reset, xact_commit, xact_rollback,
       blks_read, blks_hit, temp_files, temp_bytes, deadlocks
FROM pg_stat_database WHERE datname = current_database();

SELECT name, setting, unit, source FROM pg_settings
WHERE name IN ('autovacuum', 'autovacuum_analyze_scale_factor', 'autovacuum_vacuum_scale_factor',
               'effective_cache_size', 'idle_in_transaction_session_timeout', 'lock_timeout',
               'max_connections', 'shared_buffers', 'statement_timeout', 'track_io_timing', 'work_mem')
ORDER BY name;
SET LOCAL statement_timeout = '10s';

SELECT COALESCE(state, 'unknown') AS state, COALESCE(wait_event_type, 'none') AS wait,
       count(*) AS connections
FROM pg_stat_activity
WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
GROUP BY 1, 2 ORDER BY 1, 2;

-- Report effective privileges and RLS without printing role names or application rows.
WITH runtime AS (
  SELECT oid FROM pg_roles WHERE rolcanlogin AND rolname ~ '^quorem_hono_runtime_[a-f0-9]{12,32}$'
), relations AS (
  SELECT c.oid,c.relrowsecurity,n.nspname,c.relname,c.relowner
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname IN ('public','quorem_auth') AND c.relkind IN ('r','p')
)
SELECT count(DISTINCT r.oid) AS runtime_logins,
       count(DISTINCT rel.oid) FILTER (WHERE rel.relrowsecurity) AS rls_tables,
       count(DISTINCT rel.oid) FILTER (WHERE r.oid=rel.relowner) AS runtime_owned_tables,
       count(DISTINCT rel.oid) FILTER (WHERE has_table_privilege(r.oid,rel.oid,'INSERT,UPDATE,DELETE')) AS runtime_writable_tables
FROM relations rel LEFT JOIN runtime r ON true;

WITH runtime AS (
  SELECT oid FROM pg_roles WHERE rolcanlogin AND rolname ~ '^quorem_hono_runtime_[a-f0-9]{12,32}$'
)
SELECT n.nspname AS schema, c.relname AS relation, c.relrowsecurity AS rls,
       bool_or(has_table_privilege(r.oid,c.oid,'SELECT')) AS runtime_read,
       bool_or(has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE')) AS runtime_table_write,
       bool_or(has_any_column_privilege(r.oid,c.oid,'UPDATE')) AS runtime_column_update
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN runtime r ON true
WHERE (n.nspname,c.relname) IN (
  ('public','schema_migrations'), ('quorem_auth','schema_migrations'), ('quorem_auth','jwks'),
  ('public','execution_attempt_inventory'), ('public','stage_genesis'), ('public','runner_input_gc_state'),
  ('public','foundational_topics'), ('public','company_tiers'), ('public','company_question_snapshots'),
  ('public','company_question_observations'), ('public','match_question_solves'),
  ('public','party_outbox'), ('public','team_outbox')
)
GROUP BY 1,2,3 ORDER BY 1,2;

SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_stat_statements') AS has_statements,
       EXISTS (SELECT FROM pg_available_extensions WHERE name = 'pg_stat_statements') AS statements_available,
       COALESCE((SELECT nspname FROM pg_extension JOIN pg_namespace ON pg_namespace.oid = extnamespace
                 WHERE extname = 'pg_stat_statements'), '') AS statements_schema
\gset
\echo pg_stat_statements installed=:has_statements available=:statements_available
\if :has_statements
-- Use fixed labels; statement text and values must never reach Actions logs.
SELECT queryid, calls, round(total_exec_time::numeric) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms, shared_blks_read, shared_blks_hit,
       CASE
         WHEN query ILIKE '%runner_blob_rechecks%' OR query ILIKE '%runner_input_gc_state%' THEN 'input blob reclamation'
         WHEN query ILIKE '%execution_dispatch_intents%' THEN 'execution dispatch'
         WHEN query ILIKE '%outbox%' THEN 'outbox'
         WHEN query ILIKE '%deadline_prearms%' THEN 'deadline prearms'
         WHEN query ILIKE '%submissions%' THEN 'submissions'
         WHEN query ILIKE '%question_publications%' THEN 'catalog'
         WHEN query ILIKE '%quorem_auth%' THEN 'auth'
         WHEN query ILIKE '%set_config%' THEN 'transaction settings'
         ELSE 'other'
       END AS family
FROM :"statements_schema".pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND toplevel
ORDER BY total_exec_time DESC LIMIT 30;
\endif

SELECT schemaname, relname, n_live_tup, n_dead_tup, seq_scan, seq_tup_read, idx_scan,
       pg_relation_size(relid) AS heap_bytes
FROM pg_stat_user_tables
ORDER BY seq_tup_read DESC NULLS LAST LIMIT 25;

SELECT relname, indexrelname, idx_scan, pg_relation_size(indexrelid) AS bytes
FROM pg_stat_user_indexes
WHERE idx_scan = 0
ORDER BY bytes DESC LIMIT 20;

ROLLBACK;

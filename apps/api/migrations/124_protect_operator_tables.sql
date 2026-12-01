-- These tables are maintained by the schema owner and its triggers.
ALTER TABLE public.execution_attempt_inventory ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stage_genesis ENABLE ROW LEVEL SECURITY;

ALTER FUNCTION public.record_execution_attempt() SET search_path TO pg_catalog, pg_temp;
ALTER FUNCTION public.notify_party_snapshot() SET search_path TO pg_catalog, pg_temp;
ALTER FUNCTION public.notify_team_change() SET search_path TO pg_catalog, pg_temp;

REVOKE EXECUTE ON FUNCTION public.record_execution_attempt(),
  public.retain_match_question_solve(), public.notify_party_snapshot(), public.notify_team_change()
  FROM PUBLIC;

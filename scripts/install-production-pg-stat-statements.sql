BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
CREATE SCHEMA IF NOT EXISTS quorem_diagnostics;
REVOKE ALL ON SCHEMA quorem_diagnostics FROM PUBLIC;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA quorem_diagnostics;
COMMIT;

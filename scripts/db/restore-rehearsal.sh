#!/usr/bin/env bash
# Restore rehearsal: proves that a backup can really be loaded.
#
# A backup nobody has restored is a hope, not a backup. This script follows the
# same path as the README's disaster-recovery steps, on a throwaway database:
#   1. build the schema from supabase/migrations,
#   2. load the backup's data into it,
#   3. check that the core tables arrived with rows in them.
# It fails when the archive is damaged, when production has drifted from the
# migrations (a table or column the migrations do not create), or when a core
# table comes back empty.
#
# Usage:
#   scripts/db/restore-rehearsal.sh <backup.dump> <URL of a THROWAWAY local Postgres 17 database>
#
# The target must be an EMPTY database on this machine (localhost/127.0.0.1).
# Everything in it is created by this script. Never point it at a real project.
# Needs psql and pg_restore 17 on PATH (or PG_BIN=/path/to/bin).
#
# REHEARSAL_PUBLIC_LOG=1 (set in CI, where the log is public): when loading
# fails, print only the name of the table that failed. Postgres error messages
# can quote the row they stopped at.
set -euo pipefail

DUMP=${1:?usage: restore-rehearsal.sh <backup.dump> <throwaway database URL>}
TARGET=${2:?usage: restore-rehearsal.sh <backup.dump> <throwaway database URL>}
PG_BIN=${PG_BIN:+$PG_BIN/}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# The application's own schemas. auth and storage belong to the Supabase
# platform; a plain Postgres only has a stand-in for them (see the shim below).
SCHEMAS=(public recording_private worker_private)
# Tables that hold user work: an empty one means the backup is not usable.
MUST_HAVE_ROWS=(public.profiles public.documents)

case "$TARGET" in
  *@localhost:*|*@localhost/*|*@127.0.0.1:*|*@127.0.0.1/*|*//localhost:*|*//localhost/*|*//127.0.0.1:*|*//127.0.0.1/*) ;;
  *) echo "Refusing: the rehearsal target must be a throwaway database on localhost." >&2; exit 2 ;;
esac
[ -s "$DUMP" ] || { echo "Backup file not found or empty: $DUMP" >&2; exit 2; }

sql() { PGOPTIONS='-c client_min_messages=error' "${PG_BIN}psql" -X -q -A -t -v ON_ERROR_STOP=1 "$TARGET" "$@"; }

existing=$(sql -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'")
if [ "$existing" != "0" ]; then
  echo "Refusing: the target database already has $existing table(s). Use a new, empty database." >&2
  exit 2
fi

echo "1/3 Building the schema from supabase/migrations"
# Stand-in for what every Supabase project provides (roles, auth.users, storage).
sql -f "$ROOT/tests/fixtures/supabase-platform-shim.sql" > /dev/null
for migration in "$ROOT"/supabase/migrations/*.sql; do
  sql -f "$migration" > /dev/null || { echo "Migration failed: $(basename "$migration")" >&2; exit 1; }
done
# Rows the migrations insert themselves (plan settings and the like) would
# collide with the same rows in the backup.
sql -c "DO \$\$ DECLARE t record; BEGIN
  FOR t IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname = ANY (string_to_array('$(IFS=,; echo "${SCHEMAS[*]}")', ','))
  LOOP EXECUTE format('TRUNCATE TABLE %I.%I CASCADE', t.schemaname, t.tablename); END LOOP; END \$\$;"

echo "2/3 Loading the backup's data"
schema_args=()
for schema in "${SCHEMAS[@]}"; do schema_args+=("--schema=$schema"); done
# replica mode: triggers (ownership guards, notifications) and foreign keys to
# the platform's tables do not fire while loading, as in the README steps.
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
if ! PGOPTIONS='-c session_replication_role=replica' "${PG_BIN}pg_restore" --dbname "$TARGET" \
  --data-only --no-owner --exit-on-error "${schema_args[@]}" "$DUMP" 2> "$WORK/restore.err"; then
  if [ "${REHEARSAL_PUBLIC_LOG:-}" = "1" ]; then
    failed=$(sed -n 's/^Command was: COPY \([A-Za-z0-9_."]*\) .*/\1/p' "$WORK/restore.err" | head -n 1)
    echo "Loading the backup failed${failed:+ at table $failed}. Details are withheld from this public log:" >&2
    echo "download the backup and run this script on your own machine to see them." >&2
  else
    cat "$WORK/restore.err" >&2
  fi
  exit 1
fi

echo "3/3 Checking what arrived"
# Every table the backup has data for must exist after the restore. (pg_restore
# stops at the first one that does not; this also catches an empty archive.)
"${PG_BIN}pg_restore" --list "$DUMP" > "$WORK/toc.txt"
tables=$(grep -c " TABLE DATA \(public\|recording_private\|worker_private\) " "$WORK/toc.txt" || true)
if [ "$tables" -lt 1 ]; then echo "The backup holds no application tables." >&2; exit 1; fi
loaded=$(sql -c "SELECT count(*) FROM pg_stat_user_tables WHERE schemaname = ANY (string_to_array('$(IFS=,; echo "${SCHEMAS[*]}")', ','))")
for table in "${MUST_HAVE_ROWS[@]}"; do
  # Only "empty or not" is printed: this log is public.
  has_rows=$(sql -c "SELECT EXISTS (SELECT 1 FROM $table)")
  if [ "$has_rows" != "t" ]; then echo "Restored table $table is empty." >&2; exit 1; fi
done
echo "Rehearsal passed: data for $tables table(s) loaded into a schema of $loaded table(s) built from the migrations; core tables have rows."

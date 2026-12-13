#!/usr/bin/env bash
# Step 17: the architecture check. It enforces the five rules in ARCHITECTURE.md (A1 to A5) on
# src/, and CI runs it on every push. Run it with `npm run check:architecture` (Windows and Linux),
# or `bash scripts/check-architecture.sh [step-folder]` in Git Bash or any Linux shell.
#
# Exit codes: 0 every rule holds; 1 at least one rule is broken (each one printed as
# [rule] file:line: text); 2 the check itself could not run (a folder or file it relies on is
# missing, or a search failed). Code 2 is a failure too: the check never passes by not looking.
#
# WHAT IT CANNOT CATCH. It reads source text with grep, line by line, so it does not understand
# TypeScript. It misses:
#   - an import it cannot see as text: a re-export from an allowed file, a module name built at run
#     time, or an import split over several lines;
#   - logic moved INTO an allowed file (tenant-db.ts can still do anything it likes);
#   - a KV key or Durable Object name computed somewhere else and passed in through a variable;
#   - a secret read through a computed property, such as env[name];
#   - tool input fields named outside its list (it checks the common spellings of org and user ids);
#   - anything that happens only at run time. The tests (cross-tenant suite, scopes, audit) cover that.
# Each limit is listed with its rule in ARCHITECTURE.md.
#
# ARCH_CHECK_GREP overrides the grep binary. It exists only so test-node/architecture.test.ts can
# prove that a failing search fails the check; nothing else sets it.

set -u -o pipefail

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
GREP="${ARCH_CHECK_GREP:-grep}"
VIOLATIONS=0
MATCHES=""

check_error() {
  echo "ARCHITECTURE CHECK ERROR: $1" >&2
  echo "The check could not run, so it fails. Fix the cause and run it again." >&2
  exit 2
}

cd "$ROOT" 2>/dev/null || check_error "step folder not found: $ROOT"

require_dir() { [ -d "$1" ] || check_error "expected folder $1 is missing (moved or renamed? update ARCHITECTURE.md and this script together, in their own commit)"; }
require_file() { [ -f "$1" ] || check_error "expected file $1 is missing (moved or renamed? update ARCHITECTURE.md and this script together, in their own commit)"; }

for dir in src src/db src/tools src/state src/auth src/security; do require_dir "$dir"; done
for file in src/db/tenant-db.ts src/tenant.ts src/state/user-state.ts src/auth/index.ts src/security/confirmations.ts src/env.d.ts; do require_file "$file"; done

# search PATTERN PATH...: sets MATCHES to "file:line:text" lines (empty when nothing matches).
# grep exits 0 on a match, 1 on no match and 2 (or more) on an error; anything but 0 or 1 stops the check.
search() {
  local pattern="$1"
  shift
  local status
  MATCHES="$("$GREP" -rnE --include='*.ts' --include='*.tsx' --include='*.mts' --exclude='*.generated.ts' -e "$pattern" "$@" 2>/dev/null)"
  status=$?
  if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
    check_error "a search failed (grep exit $status). Pattern: $pattern"
  fi
  if [ "$status" -eq 1 ]; then MATCHES=""; fi
  return 0
}

# drop_lines PATTERN: removes matching lines from MATCHES (grep -v exits 1 when every line goes).
drop_lines() {
  local status kept
  [ -n "$MATCHES" ] || return 0
  kept="$(printf "%s\n" "$MATCHES" | "$GREP" -vE "$1")"
  status=$?
  if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then check_error "a search failed (grep exit $status) while filtering"; fi
  MATCHES="$kept"
}

# expect PATTERN FILE WHAT: the rule's own allowed file must positively match, so a broken search
# (or code that moved) cannot make a rule pass by finding nothing anywhere.
expect() {
  search "$1" "$2"
  [ -n "$MATCHES" ] || check_error "$3 not found in $2: the search is not working, or the code moved. Rule cannot be checked."
}

# report RULE ALLOWED_REGEX HINT: every line of MATCHES whose file does not match ALLOWED_REGEX is a violation.
report() {
  local rule="$1" allowed="$2" hint="$3" line file
  [ -n "$MATCHES" ] || return 0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file="${line%%:*}"
    if [ -n "$allowed" ] && printf '%s\n' "$file" | "$GREP" -qE "$allowed"; then continue; fi
    printf '[%s] %s\n      %s\n' "$rule" "$(printf '%s' "$line" | cut -c1-160)" "$hint"
    VIOLATIONS=$((VIOLATIONS + 1))
  done <<< "$MATCHES"
}

# A1: only the tenant database module imports a PostgreSQL driver.
DRIVER='(from[[:space:]]+|import[[:space:]]*\(?[[:space:]]*|require[[:space:]]*\([[:space:]]*)["'"'"'](pg|pg/[^"'"'"']+|pg-pool|pg-native|postgres|@neondatabase/[^"'"'"']+)["'"'"']'
expect "$DRIVER" src/db/tenant-db.ts "A1: the pg import"
search "$DRIVER" src
report "A1 database driver" '^src/db/tenant-db\.ts$' "Only src/db/tenant-db.ts may import a database driver. Use forTenant(...) or forEnvelope(...) from src/db/tenant-db.ts instead."

# A2: only the tenant database module opens, ends or rolls back a transaction, or sets the tenant.
# A savepoint inside the managed transaction (ROLLBACK TO SAVEPOINT, RELEASE SAVEPOINT) is allowed.
TRANSACTION='["'"'"'`][[:space:]]*(BEGIN|COMMIT|ROLLBACK|START[[:space:]]+TRANSACTION|END[[:space:]]+TRANSACTION)\b|set_config'
expect 'set_config' src/db/tenant-db.ts "A2: set_config"
expect '"BEGIN' src/db/tenant-db.ts "A2: BEGIN"
search "$TRANSACTION" src
drop_lines 'ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT'
report "A2 transaction or tenant setting" '^src/db/tenant-db\.ts$' "Only src/db/tenant-db.ts may run BEGIN, COMMIT, ROLLBACK or set_config. Tools get a TenantDb that can only run queries."

# A3: Durable Object names and KV keys come from the tenant helpers in src/tenant.ts.
expect 'idFromName\(tenantObjectName\(' src/state/user-state.ts "A3: idFromName(tenantObjectName(...))"
expect '`org:' src/tenant.ts "A3: the org: prefix"
search '\.(idFromName|idFromString|newUniqueId|getByName)\(' src
drop_lines 'idFromName\(tenantObjectName\('
report "A3 Durable Object name" '' "Name a Durable Object only with idFromName(tenantObjectName(...)) from src/tenant.ts."
search '\.(idFromName|idFromString|newUniqueId|getByName)\(' src
report "A3 Durable Object name" '^src/state/user-state\.ts$' "Only src/state/user-state.ts opens a Durable Object (userStateFor)."
search '["'"'"'`]org:' src
report "A3 tenant key prefix" '^src/tenant\.ts$' "Build tenant keys with tenantKey(...) or tenantObjectName(...) from src/tenant.ts, never by hand."
search '\.[A-Z][A-Z0-9_]*_KV\.(get|getWithMetadata|put|delete|list)\(' src
if [ -n "$MATCHES" ]; then
  KV_FILES="$(printf '%s\n' "$MATCHES" | cut -d: -f1 | sort -u)"
  KV_MISSES=""
  while IFS= read -r kv_file; do
    [ -n "$kv_file" ] || continue
    "$GREP" -qE 'tenantKey\(' "$kv_file"
    status=$?
    if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then check_error "a search failed (grep exit $status) in $kv_file"; fi
    if [ "$status" -eq 1 ]; then
      KV_MISSES="$KV_MISSES$(printf '%s\n' "$MATCHES" | "$GREP" -F "$kv_file:")"$'\n'
    fi
  done <<< "$KV_FILES"
  MATCHES="$KV_MISSES"
  report "A3 KV key" '' "A file that reads or writes KV must build its keys with tenantKey(...) from src/tenant.ts."
fi

# A4: no tool input names the company or the user; both come from the verified token.
search '\b(orgId|org_id|userId|user_id|tenantId|tenant_id|companyId|company_id|organizationId|organization_id|actorId|actor_id)[[:space:]]*:[[:space:]]*z\.' src/tools
report "A4 tool input identity" '' "Tools take no company or user id as input: use the tenant from tenantFrom(ctx) (the verified token)."

# A5: each secret is read only by the module it belongs to (env.d.ts declares its type).
expect 'env\.BETTER_AUTH_SECRET' src/auth/index.ts "A5: env.BETTER_AUTH_SECRET"
expect 'env\.REQUEST_STATE_HMAC_KEY' src/security/confirmations.ts "A5: env.REQUEST_STATE_HMAC_KEY"
search 'BETTER_AUTH_SECRET' src
report "A5 secret access" '^src/(auth/.*|env\.d\.ts)$' "BETTER_AUTH_SECRET belongs to src/auth/ only."
search 'REQUEST_STATE_HMAC_KEY' src
report "A5 secret access" '^src/(security/confirmations\.ts|env\.d\.ts)$' "REQUEST_STATE_HMAC_KEY belongs to src/security/confirmations.ts only."

if [ "$VIOLATIONS" -gt 0 ]; then
  echo "architecture check: FAILED, $VIOLATIONS violation(s) of ARCHITECTURE.md (rules A1 to A5)." >&2
  exit 1
fi
echo "architecture check: passed (rules A1 to A5, ARCHITECTURE.md)."
exit 0

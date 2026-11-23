#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

fail() {
  local exit_code="$1"
  shift
  log_error "$*"
  exit "$exit_code"
}

usage() {
  echo "Usage: $0 <env-file> check|apply|verify-member --transition-id <uuid>" >&2
  exit 2
}

[[ $# -eq 2 || $# -eq 4 ]] || usage
ENV_FILE="$1"
MODE="$2"
[[ "$MODE" == "check" || "$MODE" == "apply" || "$MODE" == "verify-member" ]] || usage
if [[ "$MODE" == "verify-member" ]]; then
  [[ $# -eq 4 && "$3" == "--transition-id" && "$4" =~ ^[0-9a-fA-F-]{36}$ ]] || usage
else
  [[ $# -eq 2 ]] || usage
fi

load_env_file "$ENV_FILE"
[[ "${APP_AUTH_MODE:-entra}" == entra ]] || fail 2 "Bootstrap requires APP_AUTH_MODE=entra; simple mode is not recovery."
validate_required \
  "AZURE_TENANT_ID" \
  "AZURE_SUBSCRIPTION_ID" \
  "SQL_RG" \
  "SQL_SERVER_NAME" \
  "SQL_DATABASE_NAME" \
  "ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID" \
  "ENTRA_ADMIN_APP_ROLE_ID" \
  "ENTRA_BOOTSTRAP_ORGANIZATION_NAME" \
  "ENTRA_BOOTSTRAP_DEPARTMENT_NAME"
if ! (validate_azure_context); then
  fail 3 "Active tenant/subscription does not match the selected environment; no discovery or mutation."
fi
if [[ "$MODE" == "verify-member" ]]; then
  validate_required ENTRA_ADMIN_ENVIRONMENT_KEY ENTRA_ADMIN_SQL_TARGET_KEY ENTRA_VERIFICATION_MEMBER_OBJECT_ID
  node "$(to_native_script_path "$SCRIPT_DIR/reconcile-entra-administration.mjs")" verify-member --transition-id "$4" \
    || fail 7 "administration_transition_incomplete: member verification paused; no production authority or fallback."
  exit 0
fi
select_administration_principal
if [[ "$ENTRA_ADMIN_PRINCIPAL_MODE" == group ]]; then
  if [[ "$MODE" == apply ]]; then
    fail 7 "administration_transition_incomplete: group apply requires durable fencing and fresh SQL/all-stack candidate receipts; current authority is unchanged."
  fi
  if preflight="$(node "$(to_native_script_path "$SCRIPT_DIR/reconcile-entra-administration.mjs")" preflight)"; then
    :
  else
    preflight_exit="$?"
    fail "$preflight_exit" "Group/directory/operator/runtime preflight failed; no fallback or mutation."
  fi
  printf '%s\n' "$preflight"
  [[ -n "${ENTRA_VERIFICATION_MEMBER_OBJECT_ID:-}" ]] \
    || fail 7 "human_verification_required: explicitly select the direct member-as-self verifier; schema/context/generation/cleanup are unverified."
  export SQL_SERVER_FQDN="${SQL_SERVER_FQDN:-${SQL_SERVER_NAME}.database.windows.net}"
  group_summary="$(node "$(to_native_script_path "$SCRIPT_DIR/seed-entra-admin-data.mjs")" check)" \
    || fail 6 "Group SQL/schema/context inspection failed. Verify the interactive identity and authorized SQL network path."
  printf '%s\n' "$group_summary"
  converged="$(node -e 'const p=JSON.parse(process.argv[1]),s=JSON.parse(process.argv[2]); process.stdout.write(p.sqlAdministratorMatches && !p.applicationIncomplete.length && s.authorityContextReady===true && s.cleanupComplete===true && s.identityDisabled!==true ? "true":"false")' "$preflight" "$group_summary")"
  [[ "$converged" == true ]] || fail 7 "administration_transition_incomplete: schema/context/generation or cleanup has not converged; no production readiness."
  log_success "Group bootstrap components checked; this is not all-stack deployment certification."
  exit 0
fi
validate_required ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID

query_tsv() {
  local output
  if ! output="$(az "$@" --output tsv 2>/dev/null | tr -d '\r')"; then
    fail 4 "Azure validation failed while running: az $*"
  fi
  printf '%s' "$output"
}

# `az ad user show` omits accountEnabled/userType/mail from its default projection,
# so read the bootstrap principal through Graph with an explicit $select instead.
bootstrap_user_query() {
  query_tsv rest --method GET \
    --url "https://graph.microsoft.com/v1.0/users/$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID?\$select=id,accountEnabled,userType,userPrincipalName,displayName,mail" \
    --query "$1"
}

bootstrap_user_id="$(bootstrap_user_query id)"
bootstrap_user_enabled="$(bootstrap_user_query accountEnabled)"
bootstrap_user_type="$(bootstrap_user_query userType)"
bootstrap_username="$(bootstrap_user_query userPrincipalName)"
bootstrap_full_name="$(bootstrap_user_query displayName)"
bootstrap_email="$(bootstrap_user_query mail)"

[[ "$bootstrap_user_id" == "$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID" ]] \
  || fail 4 "The bootstrap object does not resolve to the configured tenant user."
[[ "${bootstrap_user_enabled,,}" == "true" ]] \
  || fail 4 "The bootstrap tenant user is disabled."
[[ "$bootstrap_user_type" == "Member" ]] \
  || fail 4 "The bootstrap principal must be a tenant member user."
[[ -n "$bootstrap_username" && -n "$bootstrap_full_name" ]] \
  || fail 4 "The bootstrap tenant user is missing a username or display name."
bootstrap_email="${bootstrap_email:-$bootstrap_username}"

sql_admin_object_id="$(query_tsv sql server ad-admin list \
  --resource-group "$SQL_RG" \
  --server "$SQL_SERVER_NAME" \
  --query '[0].sid')"
[[ "$sql_admin_object_id" == "$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID" ]] \
  || fail 4 "The configured bootstrap user is not the Azure SQL Microsoft Entra administrator."

admin_role_value="$(query_tsv ad sp show \
  --id "$ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID" \
  --query "appRoles[?id=='$ENTRA_ADMIN_APP_ROLE_ID'] | [0].value")"
admin_role_enabled="$(query_tsv ad sp show \
  --id "$ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID" \
  --query "appRoles[?id=='$ENTRA_ADMIN_APP_ROLE_ID'] | [0].isEnabled")"
[[ "$admin_role_value" == "admin" && "${admin_role_enabled,,}" == "true" ]] \
  || fail 4 "ENTRA_ADMIN_APP_ROLE_ID is not the enabled Admin role on the configured API service principal."

GRAPH_ASSIGNMENTS_URL="https://graph.microsoft.com/v1.0/servicePrincipals/$ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID/appRoleAssignedTo"

graph_assignment_count() {
  node --input-type=module -e '
import {pathToFileURL} from "node:url";
const m=await import(pathToFileURL(process.argv[1]).href);
const count=await m.readDirectAdminAssignmentCount({
  graph:(url,init)=>m.azureCliJson(["rest","--method",init.method,"--url",url,"--output","json"]),
  resourceId:process.env.ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID,
  principalId:process.env.ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID,
  appRoleId:process.env.ENTRA_ADMIN_APP_ROLE_ID,
});
process.stdout.write(String(count));
' "$(to_native_script_path "$SCRIPT_DIR/reconcile-entra-administration.mjs")" \
    || fail 5 "Complete direct individual Admin assignment evidence is unavailable; no first-page or group-derived shortcut."
}

ensure_graph_assignment() {
  local count
  count="$(graph_assignment_count)"
  [[ "$count" == "0" ]] || {
    [[ "$count" == "1" ]] || fail 7 "Multiple direct Admin app-role assignments exist for the bootstrap user."
    return
  }

  local body
  body="{\"principalId\":\"$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID\",\"resourceId\":\"$ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID\",\"appRoleId\":\"$ENTRA_ADMIN_APP_ROLE_ID\"}"
  az rest \
    --method post \
    --url "$GRAPH_ASSIGNMENTS_URL" \
    --headers 'Content-Type=application/json' \
    --body "$body" \
    --output none >/dev/null \
    || fail 5 "Microsoft Graph rejected the direct Admin app-role assignment."
}

# Git Bash callers must export MSYS_NO_PATHCONV=1 for ARM scope arguments, which also
# stops automatic path translation, so node would read "/c/..." as "C:\c\...".
to_native_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s' "$1"
  fi
}

run_sql_seed() {
  local sql_mode="$1"
  local token_file output seed_script
  token_file="$(mktemp)"
  seed_script="$(to_native_path "$SCRIPT_DIR/seed-entra-admin-data.mjs")"
  local cli_type cli_id
  cli_type="$(query_tsv account show --query user.type)"
  [[ "${cli_type,,}" == user ]] || fail 6 "SQL human bootstrap requires the interactive CLI credential, not a workload."
  cli_id="$(query_tsv rest --method GET --url 'https://graph.microsoft.com/v1.0/me?$select=id' --query id)"
  [[ "$cli_id" == "$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID" ]] || fail 6 "Interactive SQL identity differs from the selected bootstrap individual."
  if ! az account get-access-token \
    --subscription "$AZURE_SUBSCRIPTION_ID" \
    --resource 'https://database.windows.net/' \
    --query accessToken \
    --output tsv 2>/dev/null | tr -d '\r' > "$token_file"; then
    rm -f "$token_file"
    fail 6 "Unable to acquire an Azure SQL access token."
  fi

  if ! output="$(
    AZURE_TENANT_ID="$AZURE_TENANT_ID" \
    ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID="$ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID" \
    ENTRA_BOOTSTRAP_ADMIN_USERNAME="$bootstrap_username" \
    ENTRA_BOOTSTRAP_ADMIN_FULL_NAME="$bootstrap_full_name" \
    ENTRA_BOOTSTRAP_ADMIN_EMAIL="$bootstrap_email" \
    ENTRA_BOOTSTRAP_ORGANIZATION_NAME="$ENTRA_BOOTSTRAP_ORGANIZATION_NAME" \
    ENTRA_BOOTSTRAP_DEPARTMENT_NAME="$ENTRA_BOOTSTRAP_DEPARTMENT_NAME" \
    SQL_SERVER_FQDN="${SQL_SERVER_FQDN:-${SQL_SERVER_NAME}.database.windows.net}" \
    SQL_DATABASE_NAME="$SQL_DATABASE_NAME" \
    SQL_TOKEN_FILE="$(to_native_path "$token_file")" \
    node "$seed_script" "$sql_mode"
  )"; then
    rm -f "$token_file"
    fail 6 "The shared SQL bootstrap $sql_mode operation failed."
  fi
  rm -f "$token_file"
  printf '%s' "$output"
}

sql_is_ready() {
  node -e '
const result = JSON.parse(process.argv[1]);
const fields = [
  "userReady", "organizationReady", "departmentReady",
  "organizationMembershipReady", "departmentMembershipReady", "roleAssignmentReady",
];
process.stdout.write(fields.every(field => Boolean(result[field])) ? "true" : "false");
' "$1"
}

if [[ "$MODE" == "apply" ]]; then
  prior_summary="$(run_sql_seed check)"
  committed_mode="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).committedMode ?? "")' "$prior_summary")"
  [[ "$committed_mode" != group ]] || fail 4 "Committed group mode forbids restoring a personal/global Admin source."
  ensure_graph_assignment
  run_sql_seed apply >/dev/null
fi

graph_count="$(graph_assignment_count)"
sql_summary="$(run_sql_seed check)"
committed_mode="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).committedMode ?? "")' "$sql_summary")"
[[ "$committed_mode" != group ]] \
  || fail 7 "Explicit individual rollback requires a verified pending candidate and fenced promotion; committed group authority is unchanged."
sql_ready="$(sql_is_ready "$sql_summary")"
graph_ready=false
[[ "$graph_count" == "1" ]] && graph_ready=true

printf '{"mode":"%s","graphAssignmentReady":%s,"sql":%s}\n' \
  "$MODE" "$graph_ready" "$sql_summary"

if [[ "$graph_ready" != "true" || "$sql_ready" != "true" ]]; then
  fail 7 "Bootstrap state is not converged. Run: $0 $ENV_FILE apply"
fi

log_success "Bootstrap Admin Graph and shared SQL authorization state is converged"
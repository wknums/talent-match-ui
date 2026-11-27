#!/usr/bin/env bash
set -euo pipefail
set +x
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
profile="${1:?Environment profile required}"
phase="${2:?Foundation phase required}"
exec 3>&1
exec 1>&2
declare -A expected_selection
selection_keys=(AZURE_TENANT_ID AZURE_SUBSCRIPTION_ID ENVIRONMENT PROJECT_NAME RESOURCE_GROUP STACK_TARGET APP_AUTH_MODE \
  ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID ENTRA_ADMIN_ENVIRONMENT_KEY \
  ENTRA_ADMIN_SQL_TARGET_KEY SQL_RG SQL_SERVER_NAME SQL_DATABASE_NAME AZ_SQL_REUSE ENTRA_REUSE \
  ALLOW_CREATE_AZURE_SQL AZ_SQL_ALLOW_IDENTITY_UPGRADE ENTRA_GRANT_RUNTIME_READER_CONSENT AZ_VNET_REUSE)
for key in "${selection_keys[@]}"; do expected_selection["$key"]="${!key:-}"; done
load_env_file "$profile"
for key in "${selection_keys[@]}"; do
  actual="${!key:-}"
  expected="${expected_selection[$key]}"
  case "$key" in
    ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID|ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID)
      actual="${actual,,}"; expected="${expected,,}";;
  esac
  [[ "$actual" == "$expected" ]] || log_fatal "The selected profile changed before foundation provisioning: $key. Replan with the intended profile."
done
validate_azure_context
unset TF_WORKSPACE TF_DATA_DIR TF_CLI_ARGS TF_CLI_ARGS_init TF_CLI_ARGS_plan TF_CLI_ARGS_apply
unset ARM_CLIENT_ID ARM_CLIENT_SECRET ARM_CLIENT_CERTIFICATE_PATH ARM_CLIENT_CERTIFICATE_PASSWORD \
  ARM_USE_OIDC ARM_OIDC_TOKEN ARM_OIDC_TOKEN_FILE_PATH ARM_USE_MSI ARM_USE_AKS_WORKLOAD_IDENTITY
export ARM_USE_CLI=true
validate_required FOUNDATION_ADMIN_ID FOUNDATION_ADMIN_LOGIN
export_tf_vars
validate_reuse_coordinates
export TF_VAR_entra_administration_stage=prepare
export TF_VAR_entra_prior_sql_admin_object_id="$FOUNDATION_ADMIN_ID"
export TF_VAR_entra_prior_sql_admin_login="$FOUNDATION_ADMIN_LOGIN"
# Identities must be known and consent inventoried before any runtime grant.
export TF_VAR_entra_grant_runtime_reader_consent=false
case "$phase" in
  sql)
    import_existing_resource_group "$SCRIPT_DIR/../terraform/live/shared"
    run_terraform "$SCRIPT_DIR/../terraform/live/shared" apply sql-bootstrap
    persist_deployment_profile "$profile" sql
    ;;
  shared)
    run_terraform "$SCRIPT_DIR/../terraform/live/shared" apply shared-bootstrap
    persist_deployment_profile "$profile" shared
    ;;
  sync-shared) persist_deployment_profile "$profile" shared ;;
  *) log_fatal "Unknown foundation phase." ;;
esac
load_env_file "$profile"
node -e '
const keys=["SQL_RG","SQL_SERVER_NAME","SQL_DATABASE_NAME","SQL_SERVER_FQDN",
 "ENTRA_ADMIN_ENVIRONMENT_KEY","ENTRA_ADMIN_SQL_TARGET_KEY","ENTRA_API_APP_CLIENT_ID",
 "ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID","ENTRA_API_IDENTIFIER_URI","ENTRA_API_SCOPE",
 "ENTRA_API_SCOPE_ID","ENTRA_STACK_A_CLIENT_ID","ENTRA_STACK_B_CLIENT_ID",
 "ENTRA_RUNTIME_READER_STACK_A_CLIENT_ID","ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID",
 "ENTRA_RUNTIME_READER_STACK_A_PRINCIPAL_ID","ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID",
 "SQL_SERVER_IDENTITY_PRINCIPAL_ID","BULK_AUTH_KEY_URI","MICROSOFT365_SOURCE_CLIENT_ID"];
console.log(JSON.stringify(Object.fromEntries(keys.filter(key=>process.env[key]).map(key=>[key,process.env[key]]))));
' >&3

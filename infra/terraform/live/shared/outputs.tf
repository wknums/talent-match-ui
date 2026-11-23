# =============================================================================
# Shared Root Outputs
# =============================================================================
# All outputs are stable regardless of whether resources are created or reused.

output "resource_group_name" {
  description = "Managed resource group name"
  value       = azurerm_resource_group.main.name
}

output "entra_api_app_client_id" {
  description = "Protected API application client ID"
  value       = module.entra.api_app_client_id
}

output "entra_api_service_principal_object_id" {
  description = "Protected API enterprise application object ID"
  value       = module.entra.api_service_principal_object_id
}

output "entra_api_identifier_uri" {
  description = "Protected API identifier URI"
  value       = module.entra.api_identifier_uri
}

output "entra_api_scope" {
  description = "Delegated protected-API scope value"
  value       = module.entra.api_scope
}

output "entra_api_scope_id" {
  description = "Delegated protected-API scope UUID"
  value       = module.entra.api_scope_id
}

output "entra_stack_a_client_id" {
  description = "Stack A SPA application client ID"
  value       = module.entra.stack_a_client_id
}

output "entra_stack_b_client_id" {
  description = "Stack B SPA application client ID"
  value       = module.entra.stack_b_client_id
}

output "entra_app_role_ids" {
  description = "Stable protected-API app-role UUIDs"
  value       = module.entra.app_role_ids
}

output "entra_role_group_object_ids" {
  description = "Created role-group object IDs"
  value       = module.entra.role_group_object_ids
}

output "app_service_plan_id" {
  description = "Shared App Service plan ID"
  value       = module.app_service_plan.id
}

output "sql_server_fqdn" {
  description = "SQL Server fully qualified domain name"
  value       = module.sql.server_fqdn
}

output "sql_database_name" {
  description = "SQL database name"
  value       = module.sql.database_name
}

output "key_vault_uri" {
  description = "Key Vault URI"
  value       = module.key_vault.vault_uri
}

output "key_vault_name" {
  description = "Key Vault name"
  value       = module.key_vault.name
}

output "key_vault_id" {
  description = "Created or reused Key Vault resource ID, or empty when disabled"
  value       = module.key_vault.id
}

output "apim_id" {
  description = "Created or reused API Management resource ID, or empty when disabled"
  value       = module.apim.id
}

output "apim_gateway_url" {
  description = "API Management gateway URL"
  value       = module.apim.gateway_url
}

output "app_insights_id" {
  description = "Created or reused Application Insights ID, or empty when disabled"
  value       = module.app_insights.id
}

output "app_insights_connection_string" {
  description = "Shared Application Insights connection string for both application stacks"
  value       = module.app_insights.connection_string
  sensitive   = true
}

output "identity_stack_a_id" {
  description = "Stack A managed identity resource ID"
  value       = module.identities.stack_a_id
}

output "identity_stack_b_id" {
  description = "Stack B managed identity resource ID"
  value       = module.identities.stack_b_id
}

output "identity_stack_a_principal_id" {
  description = "Stack A managed identity principal ID"
  value       = module.identities.stack_a_principal_id
}

output "identity_stack_b_principal_id" {
  description = "Stack B managed identity principal ID"
  value       = module.identities.stack_b_principal_id
}

output "identity_stack_a_client_id" {
  description = "Stack A managed identity client ID"
  value       = module.identities.stack_a_client_id
}

output "identity_stack_b_client_id" {
  description = "Stack B managed identity client ID"
  value       = module.identities.stack_b_client_id
}

output "sql_server_id" {
  description = "SQL Server resource ID"
  value       = module.sql.server_id
}

output "sql_server_name" {
  description = "SQL Server name"
  value       = module.sql.server_name
}

output "integration_subnet_id" {
  description = "Delegated subnet ID for App Service VNet Integration"
  value       = var.reuse_vnet ? module.networking[0].integration_subnet_id : ""
}

output "sql_private_endpoint_id" {
  description = "Created SQL private endpoint ID, or empty when reusing one"
  value       = var.reuse_vnet ? module.networking[0].sql_private_endpoint_id : ""
}

output "bulk_auth_key_uri" {
  description = "Versionless URI of the bulk scoring wrapping key (BULK_AUTH_KEY_URI); empty when bulk scoring is not enabled"
  value       = module.key_vault.bulk_auth_key_uri
}

output "key_vault_private_endpoint_id" {
  description = "Key Vault private endpoint ID; empty when VNet integration is disabled"
  value       = var.reuse_vnet ? module.networking[0].key_vault_private_endpoint_id : ""
}

output "source_connector_client_id" {
  description = "Client ID of the multi-tenant delegated Microsoft 365 source connector"
  value       = module.entra.source_connector_client_id
}

output "source_connector_redirect_uris" {
  description = "Registered Web callbacks on the created or reused Microsoft 365 source connector"
  value       = module.entra.source_connector_redirect_uris
}

output "entra_stack_a_redirect_uris" {
  description = "Configured Stack A SPA redirect URIs, or empty when unselected"
  value       = module.entra.stack_a_redirect_uris
}

output "entra_stack_b_redirect_uris" {
  description = "Configured Stack B SPA redirect URIs, or empty when unselected"
  value       = module.entra.stack_b_redirect_uris
}
output "entra_system_admin_group_object_id" {
  value = module.entra.system_admin_group_object_id
}
output "entra_runtime_verification_principal_ids" {
  value = module.entra.runtime_verification_principal_ids
}
output "entra_administration_stage" {
  value = module.entra.administration_stage
}
output "sql_directory_resolution_principal_id" {
  value = module.sql.directory_resolution_principal_id
}
output "entra_admin_environment_key" {
  value = var.entra_admin_environment_key != "" ? var.entra_admin_environment_key : var.environment
}
output "entra_admin_sql_target_key" {
  value = var.entra_admin_sql_target_key != "" ? var.entra_admin_sql_target_key : "${module.sql.server_id}/databases/${module.sql.database_name}"
}

# =============================================================================
# Stack A Composition Module
# =============================================================================
# Composes a Node.js/Express App Service host for Stack A using the shared
# app-service building block and stable shared-root inputs.

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
    }
  }
}

module "app_service" {
  source = "../foundation/app-service"

  name                           = "app-${var.project_name}-${var.app_name_infix}-${var.environment}"
  location                       = var.location
  resource_group_name            = var.resource_group_name
  service_plan_id                = var.app_service_plan_id
  identity_id                    = var.identity_id
  identity_client_id             = var.identity_client_id
  app_insights_connection_string = var.app_insights_connection_string

  node_version     = "22-lts"
  always_on        = var.environment != "dev"
  app_command_line = "node server/index.js"

  virtual_network_subnet_id = var.virtual_network_subnet_id
  allowed_ips               = var.allowed_ips

  app_settings = merge(
    {
      "WEBSITE_NODE_DEFAULT_VERSION"   = "~22"
      "SCM_DO_BUILD_DURING_DEPLOYMENT" = "false"
      "ENABLE_ORYX_BUILD"              = "false"
      "STORAGE_PROVIDER"               = "azuresql"
      "AZURE_SQL_AUTH_MODE"            = "entra"
      "AZURE_SQL_SERVER_FQDN"          = var.sql_server_fqdn
      "AZURE_SQL_DATABASE_NAME"        = var.sql_database_name
      "AZURE_CLIENT_ID"                = var.identity_client_id
      "KEY_VAULT_URI"                  = var.key_vault_uri
      "APIM_GATEWAY_URL"               = var.apim_gateway_url
      "AWR_API_KEY"                    = var.use_key_vault_secret_refs ? "@Microsoft.KeyVault(SecretUri=${var.key_vault_uri}secrets/awr-api-key)" : var.awr_api_key
    },
    var.extra_app_settings,
    {
      "ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID" = var.entra_system_admin_group_object_id
      "ENTRA_BOOTSTRAP_ORGANIZATION_NAME"  = var.entra_bootstrap_organization_name
      "ENTRA_BOOTSTRAP_DEPARTMENT_NAME"    = var.entra_bootstrap_department_name
      "ENTRA_ADMIN_ENVIRONMENT_KEY"        = var.entra_admin_environment_key
      "ENTRA_ADMIN_SQL_TARGET_KEY"         = var.entra_admin_sql_target_key
      "ENTRA_RUNTIME_READER_CLIENT_ID"     = var.identity_client_id
    }
  )

  tags = var.tags
}

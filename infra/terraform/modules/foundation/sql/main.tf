# =============================================================================
# Foundation Module: Azure SQL (reuse-aware)
# =============================================================================

# --- Data sources for reused SQL ---
data "azurerm_mssql_server" "existing" {
  count               = var.reuse ? 1 : 0
  name                = var.existing_name
  resource_group_name = var.existing_resource_group
}

data "azurerm_mssql_database" "existing" {
  count     = var.reuse ? 1 : 0
  name      = var.existing_database_name
  server_id = data.azurerm_mssql_server.existing[0].id
}

locals {
  group_prepare = var.administration_stage == "prepare" && (var.system_admin_group_object_id != "" || var.prior_admin_object_id != "")
  # Even fresh deployments stage an explicitly selected operator, never grant
  # candidate production authority before the orchestrated SQL switch.
  administrator_object_id = local.group_prepare ? var.prior_admin_object_id : (var.system_admin_group_object_id != "" ? var.system_admin_group_object_id : var.aad_admin_object_id)
  administrator_login     = local.group_prepare ? var.prior_admin_login : var.aad_admin_login
}

# --- Managed SQL Server ---
resource "azurerm_mssql_server" "main" {
  count                         = var.reuse ? 0 : 1
  name                          = var.name
  resource_group_name           = var.resource_group_name
  location                      = var.location
  version                       = "12.0"
  minimum_tls_version           = "1.2"
  public_network_access_enabled = true
  administrator_login           = var.admin_password != "" ? var.admin_login : null
  administrator_login_password  = var.admin_password != "" ? var.admin_password : null
  # Resolution reads are separately consented; enabling identity grants no Graph role.
  identity {
    type = "SystemAssigned"
  }

  azuread_administrator {
    login_username              = local.administrator_login
    object_id                   = local.administrator_object_id
    azuread_authentication_only = var.admin_password == ""
  }

  tags = var.tags

  lifecycle {
    precondition {
      condition     = !local.group_prepare || (var.prior_admin_object_id != "" && var.prior_admin_login != "")
      error_message = "Preparation must preserve an inventoried working SQL administrator; switch only after fenced preparation."
    }
    precondition {
      condition     = contains(["prepare", "sql_switched", "authority_committed", "retire"], var.administration_stage)
      error_message = "SQL administrator changes require an explicit transition stage."
    }
  }
}

# --- Managed SQL Database ---
resource "azurerm_mssql_database" "main" {
  count     = var.reuse ? 0 : 1
  name      = var.database_name
  server_id = azurerm_mssql_server.main[0].id
  sku_name  = var.database_sku

  tags = var.tags
}

# --- Firewall rule to allow Azure services (managed only) ---
resource "azurerm_mssql_firewall_rule" "allow_azure" {
  count            = var.reuse ? 0 : 1
  name             = "AllowAzureServices"
  server_id        = azurerm_mssql_server.main[0].id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

resource "azurerm_mssql_firewall_rule" "operator" {
  for_each = var.reuse ? toset([]) : toset(var.allowed_ips)

  name             = "AllowOperator-${replace(each.value, ".", "-")}"
  server_id        = azurerm_mssql_server.main[0].id
  start_ip_address = each.value
  end_ip_address   = each.value
}

# 1. Microsoft.App/sandboxGroups + VNet Connection (azapi for first-class ARM resource)
resource "azapi_resource" "sandbox_group" {
  type      = "Microsoft.App/sandboxGroups@2026-02-01-preview"
  name      = "sbg-${var.name}"
  location  = azurerm_resource_group.main.location
  parent_id = azurerm_resource_group.main.id
  tags      = local.common_tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.sandbox_group.id]
  }

  body = {
    properties = {}
  }
}

resource "azapi_resource" "sandbox_vnet_connection" {
  type      = "Microsoft.App/sandboxGroups/vnetConnections@2026-02-01-preview"
  name      = "vnet-${var.name}"
  parent_id = azapi_resource.sandbox_group.id

  body = {
    properties = {
      subnetResourceId = azurerm_subnet.aca_sandboxes.id
    }
  }
}

# 2. Log Analytics + Azure Container Apps Environment for Moyai Control Plane
resource "azurerm_log_analytics_workspace" "main" {
  name                = "log-${var.name}-${random_string.suffix.result}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
  tags                = local.common_tags
}

resource "azurerm_container_app_environment" "control_plane" {
  name                           = "cae-${var.name}"
  location                       = azurerm_resource_group.main.location
  resource_group_name            = azurerm_resource_group.main.name
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.main.id
  infrastructure_subnet_id       = azurerm_subnet.aca_control_plane.id
  internal_load_balancer_enabled = true
  tags                           = local.common_tags

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

locals {
  postgres_url = "postgresql://moyaiadmin:${urlencode(random_password.postgres.result)}@${azurerm_postgresql_flexible_server.main.fqdn}:5432/${azurerm_postgresql_flexible_server_database.moyai.name}?sslmode=require"

  shared_env = [
    { name = "MOYAI_PRODUCT_MODE", value = "standalone" },
    { name = "MOYAI_NATIVE_DATABASE_SCHEMA", value = "moyai_native" },
    { name = "MOYAI_NATIVE_SCHEMA_MODE", value = "auto" },
    { name = "AZURE_CLIENT_ID", value = azurerm_user_assigned_identity.moyai_worker.client_id },
    { name = "SANDBOX_PROVIDER", value = "azure" },
    { name = "AZURE_SUBSCRIPTION_ID", value = var.subscription_id },
    { name = "AZURE_RESOURCE_GROUP", value = azurerm_resource_group.main.name },
    { name = "AZURE_LOCATION", value = azurerm_resource_group.main.location },
    { name = "AZURE_SANDBOX_GROUP", value = azapi_resource.sandbox_group.name },
    { name = "AZURE_SANDBOX_DISK_ID", value = var.sandbox_disk_id },
    { name = "AZURE_SANDBOX_CPU", value = var.sandbox_cpu },
    { name = "AZURE_SANDBOX_MEMORY", value = var.sandbox_memory },
    { name = "AZURE_SANDBOX_VNET_CONNECTION", value = azapi_resource.sandbox_vnet_connection.name },
    { name = "MOYAI_COMPUTER_IDLE_TIMEOUT", value = tostring(var.computer_idle_timeout) },
    { name = "MOYAI_ARTIFACT_PROVIDER", value = "azure" },
    { name = "AZURE_STORAGE_ACCOUNT_URL", value = azurerm_storage_account.main.primary_blob_endpoint },
    { name = "MOYAI_ARTIFACT_BUCKET", value = azurerm_storage_container.native_objects.name },
    { name = "LITELLM_API_BASE", value = var.litellm_api_base },
    { name = "MOYAI_MODEL", value = var.agent_model },
    { name = "TEMPORAL_ADDRESS", value = var.temporal_address },
    { name = "TEMPORAL_NAMESPACE", value = var.temporal_namespace },
    { name = "TEMPORAL_TLS", value = var.temporal_api_key != "" ? "true" : "false" },
    { name = "MOYAI_DATABASE_URL", secret_name = "database-url" },
    { name = "ENCRYPTION_KEY", secret_name = "encryption-key" },
    { name = "WORKSPACE_PASSWORD", secret_name = "workspace-password" },
    { name = "LITELLM_API_KEY", secret_name = "litellm-api-key" },
  ]
}

# 3. Moyai Native API Container App
resource "azurerm_container_app" "api" {
  name                         = "${var.name}-api"
  container_app_environment_id = azurerm_container_app_environment.control_plane.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.common_tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.moyai_worker.id]
  }

  registry {
    server   = azurerm_container_registry.main.login_server
    identity = azurerm_user_assigned_identity.moyai_worker.id
  }

  secret {
    name  = "database-url"
    value = local.postgres_url
  }
  secret {
    name  = "encryption-key"
    value = random_password.encryption_key.result
  }
  secret {
    name  = "workspace-password"
    value = random_password.workspace_password.result
  }
  secret {
    name  = "litellm-api-key"
    value = var.litellm_api_key
  }

  ingress {
    external_enabled = true
    target_port      = 8000
    transport        = "auto"
    traffic_weight {
      percentage      = 100
      latest_revision = true
    }
  }

  template {
    min_replicas = 1
    max_replicas = 4

    container {
      name    = "moyai-api"
      image   = var.moyai_image
      cpu     = 1.0
      memory  = "2Gi"
      command = ["/app/.venv/bin/moyai", "api", "--host", "0.0.0.0", "--port", "8000"]

      dynamic "env" {
        for_each = local.shared_env
        content {
          name        = env.value.name
          value       = lookup(env.value, "value", null)
          secret_name = lookup(env.value, "secret_name", null)
        }
      }
    }
  }

  depends_on = [
    azurerm_role_assignment.worker_acr_pull,
    azurerm_role_assignment.worker_blob_contributor,
    azurerm_private_endpoint.blob,
  ]
}

# 4. Moyai Native Temporal Execution Worker Container App
resource "azurerm_container_app" "worker" {
  name                         = "${var.name}-worker"
  container_app_environment_id = azurerm_container_app_environment.control_plane.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.common_tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.moyai_worker.id]
  }

  registry {
    server   = azurerm_container_registry.main.login_server
    identity = azurerm_user_assigned_identity.moyai_worker.id
  }

  secret {
    name  = "database-url"
    value = local.postgres_url
  }
  secret {
    name  = "encryption-key"
    value = random_password.encryption_key.result
  }
  secret {
    name  = "workspace-password"
    value = random_password.workspace_password.result
  }
  secret {
    name  = "litellm-api-key"
    value = var.litellm_api_key
  }

  template {
    min_replicas = 1
    max_replicas = 6

    container {
      name    = "moyai-worker"
      image   = var.moyai_image
      cpu     = 1.0
      memory  = "2Gi"
      command = ["/app/.venv/bin/moyai", "worker"]

      dynamic "env" {
        for_each = local.shared_env
        content {
          name        = env.value.name
          value       = lookup(env.value, "value", null)
          secret_name = lookup(env.value, "secret_name", null)
        }
      }
    }
  }

  depends_on = [
    azurerm_role_assignment.worker_acr_pull,
    azurerm_role_assignment.worker_blob_contributor,
    azurerm_role_assignment.worker_sandbox_data_owner,
    azapi_resource.sandbox_vnet_connection,
    azurerm_private_endpoint.blob,
  ]
}

# Dedicated User-Assigned Managed Identity for Moyai Control Plane (API / Worker)
resource "azurerm_user_assigned_identity" "moyai_worker" {
  name                = "id-${var.name}-worker"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.common_tags
}

# Dedicated User-Assigned Managed Identity for ACA SandboxGroup (used ONLY to pull custom DiskImages from ACR)
resource "azurerm_user_assigned_identity" "sandbox_group" {
  name                = "id-${var.name}-sandbox-group"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.common_tags
}

# AcrPull for Moyai Control Plane
resource "azurerm_role_assignment" "worker_acr_pull" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.moyai_worker.principal_id
}

# AcrPull for ACA SandboxGroup DiskImage conversion
resource "azurerm_role_assignment" "sandbox_group_acr_pull" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.sandbox_group.principal_id
}

# Storage Blob Data Contributor on private Storage Account for Moyai Worker / API
resource "azurerm_role_assignment" "worker_blob_contributor" {
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.moyai_worker.principal_id
}

# Container Apps SandboxGroup Data Owner (built-in role c24cf47c-5077-412d-a19c-45202126392c)
# Scoped strictly to the SandboxGroup resource, never subscription-wide.
resource "azurerm_role_assignment" "worker_sandbox_data_owner" {
  scope              = azapi_resource.sandbox_group.id
  role_definition_id = "/subscriptions/${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/c24cf47c-5077-412d-a19c-45202126392c"
  principal_id       = azurerm_user_assigned_identity.moyai_worker.principal_id
}

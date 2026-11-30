output "resource_group_name" {
  description = "Azure Resource Group containing Moyai and its SandboxGroup."
  value       = azurerm_resource_group.main.name
}

output "acr_login_server" {
  description = "Private Azure Container Registry login server."
  value       = azurerm_container_registry.main.login_server
}

output "sandbox_group_name" {
  description = "Microsoft.App/sandboxGroups resource name."
  value       = azapi_resource.sandbox_group.name
}

output "sandbox_vnet_connection_name" {
  description = "VNet connection name attached to the SandboxGroup."
  value       = azapi_resource.sandbox_vnet_connection.name
}

output "sandbox_group_identity_id" {
  description = "Managed Identity ARM ID to pass to scripts/azure_sandbox_image.py --managed-identity-resource-id."
  value       = azurerm_user_assigned_identity.sandbox_group.id
}

output "worker_client_id" {
  description = "User-Assigned Managed Identity Client ID used by Moyai API and Worker."
  value       = azurerm_user_assigned_identity.moyai_worker.client_id
}

output "storage_account_blob_endpoint" {
  description = "Private Azure Blob Storage account URL."
  value       = azurerm_storage_account.main.primary_blob_endpoint
}

output "moyai_api_fqdn" {
  description = "Internal VNet FQDN of the Moyai API Container App (expose via Azure Front Door Private Link or Application Gateway)."
  value       = azurerm_container_app.api.ingress[0].fqdn
}

# Private Azure Blob Storage (shared key disabled, Entra ID RBAC + Private Endpoint only)
resource "azurerm_storage_account" "main" {
  name                            = "st${var.name}${random_string.suffix.result}"
  resource_group_name             = azurerm_resource_group.main.name
  location                        = azurerm_resource_group.main.location
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
  public_network_access_enabled   = false
  tags                            = local.common_tags
}

resource "azurerm_storage_container" "native_objects" {
  name               = "moyai-native"
  storage_account_id = azurerm_storage_account.main.id
}

resource "azurerm_private_endpoint" "blob" {
  name                = "pe-${azurerm_storage_account.main.name}-blob"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  subnet_id           = azurerm_subnet.private_endpoints.id
  tags                = local.common_tags

  private_service_connection {
    name                           = "psc-blob"
    private_connection_resource_id = azurerm_storage_account.main.id
    is_manual_connection           = false
    subresource_names              = ["blob"]
  }

  private_dns_zone_group {
    name                 = "pdz-blob"
    private_dns_zone_ids = [azurerm_private_dns_zone.blob.id]
  }
}

# Azure Container Registry for Moyai control-plane and custom sandbox guest OCI images
resource "azurerm_container_registry" "main" {
  name                = "acr${var.name}${random_string.suffix.result}"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  sku                 = "Premium"
  admin_enabled       = false
  tags                = local.common_tags
}

# Azure Database for PostgreSQL Flexible Server inside VNet
resource "random_password" "postgres" {
  length  = 32
  special = false
}

resource "random_password" "encryption_key" {
  length  = 48
  special = false
}

resource "random_password" "workspace_password" {
  length  = 24
  special = false
}

resource "azurerm_postgresql_flexible_server" "main" {
  name                          = "psql-${var.name}-${random_string.suffix.result}"
  resource_group_name           = azurerm_resource_group.main.name
  location                      = azurerm_resource_group.main.location
  version                       = "16"
  delegated_subnet_id           = azurerm_subnet.postgres.id
  private_dns_zone_id           = azurerm_private_dns_zone.postgres.id
  public_network_access_enabled = false
  administrator_login           = "moyaiadmin"
  administrator_password        = random_password.postgres.result
  sku_name                      = var.postgres_sku_name
  storage_mb                    = 65536
  backup_retention_days         = 14
  tags                          = local.common_tags

  depends_on = [azurerm_private_dns_zone_virtual_network_link.postgres]
}

resource "azurerm_postgresql_flexible_server_database" "moyai" {
  name      = "moyai"
  server_id = azurerm_postgresql_flexible_server.main.id
  collation = "en_US.utf8"
  charset   = "UTF8"
}

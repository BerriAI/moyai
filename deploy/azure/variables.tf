variable "subscription_id" {
  description = "Azure Subscription UUID where Moyai and ACA SandboxGroups are deployed."
  type        = string
  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", lower(var.subscription_id)))
    error_message = "Supply a valid Azure Subscription UUID."
  }
}

variable "name" {
  description = "Short installation prefix (3-18 lowercase alphanumeric characters)."
  type        = string
  default     = "moyai"
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,17}$", var.name))
    error_message = "Use 3-18 lowercase letters and digits starting with a letter."
  }
}

variable "location" {
  description = "Azure region supporting Azure Container Apps Sandboxes (e.g. eastus2, swedencentral, westus2)."
  type        = string
  default     = "eastus2"
}

variable "vnet_cidr" {
  description = "Corporate or dedicated VNet CIDR with space for ACA Control Plane, ACA SandboxGroup, PostgreSQL, and Private Endpoints."
  type        = string
  default     = "10.84.0.0/16"
  validation {
    condition     = can(cidrsubnet(var.vnet_cidr, 8, 3))
    error_message = "Supply an IPv4 CIDR with room for at least four /24 subnets."
  }
}

variable "moyai_image" {
  description = "Moyai control-plane container image (pin by digest in production)."
  type        = string
}

variable "sandbox_disk_id" {
  description = "Optional custom ACA Sandbox DiskImage ID registered via scripts/azure_sandbox_image.py. Defaults to public ubuntu when empty."
  type        = string
  default     = ""
}

variable "sandbox_cpu" {
  description = "CPU allocation per microVM sandbox."
  type        = string
  default     = "2000m"
}

variable "sandbox_memory" {
  description = "Memory allocation per microVM sandbox."
  type        = string
  default     = "4096Mi"
}

variable "computer_idle_timeout" {
  description = "Seconds of inactivity before ACA suspends the microVM to memory."
  type        = number
  default     = 600
  validation {
    condition     = var.computer_idle_timeout >= 60 && var.computer_idle_timeout <= 28800
    error_message = "Use an idle timeout between 60 and 28800 seconds."
  }
}

variable "litellm_api_base" {
  description = "Reachable HTTPS URL of your existing LiteLLM Gateway on Azure Container Apps."
  type        = string
}

variable "litellm_api_key" {
  description = "API key for LiteLLM Gateway."
  type        = string
  sensitive   = true
}

variable "agent_model" {
  description = "Default model ID exposed by LiteLLM."
  type        = string
  default     = "openai/gpt-6-astra"
}

variable "temporal_address" {
  description = "Temporal gRPC endpoint (host:port)."
  type        = string
}

variable "temporal_namespace" {
  description = "Temporal namespace."
  type        = string
  default     = "default"
}

variable "temporal_api_key" {
  description = "Optional Temporal Cloud / mTLS token."
  type        = string
  default     = ""
  sensitive   = true
}

variable "postgres_sku_name" {
  description = "Azure Database for PostgreSQL Flexible Server SKU."
  type        = string
  default     = "GP_Standard_D2ds_v5"
}

variable "tags" {
  description = "Common Azure resource tags."
  type        = map(string)
  default     = {}
}

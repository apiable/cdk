# The mapping and issuer checks, and their messages, are those of the published mapping check
# (lib/scope-enforcement-oidc/mapping.ts); the module's examples run holds the two together.
variable "mapping" {
  description = "Which scope each method and route needs. Scope names are used exactly as written."
  type = list(object({
    method = string
    path   = string
    scope  = string
  }))

  validation {
    condition     = length(var.mapping) > 0
    error_message = "mapping: must have at least one entry"
  }

  validation {
    condition     = alltrue([for e in var.mapping : contains(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], e.method)])
    error_message = "mapping entry \"${try([for e in var.mapping : "${e.method} ${e.path}" if !contains(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], e.method)][0], "")}\": method must be one of GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
  }

  validation {
    condition     = alltrue([for e in var.mapping : can(regex("^/[\\x21\\x23-\\x5B\\x5D-\\x7E]*$", e.path))])
    error_message = "mapping entry \"${try([for e in var.mapping : "${e.method} ${e.path}" if !can(regex("^/[\\x21\\x23-\\x5B\\x5D-\\x7E]*$", e.path))][0], "")}\": path must start with / and hold no space, quotation mark or backslash"
  }

  validation {
    condition     = length(distinct([for e in var.mapping : "${e.method} ${e.path}"])) == length(var.mapping)
    error_message = "mapping entry \"${try([for i, e in var.mapping : "${e.method} ${e.path}" if contains([for p in slice(var.mapping, 0, i) : "${p.method} ${p.path}"], "${e.method} ${e.path}")][0], "")}\": names the same method and route twice"
  }

  validation {
    condition     = alltrue([for e in var.mapping : e.scope != ""])
    error_message = "mapping entry \"${try([for e in var.mapping : "${e.method} ${e.path}" if e.scope == ""][0], "")}\": scope is empty"
  }

  # One or more characters of RFC 6749's scope-token set, the comma left out: nothing that could end the
  # quoted name in a rule.
  validation {
    condition     = alltrue([for e in var.mapping : e.scope == "" || can(regex("^[\\x21\\x23-\\x2B\\x2D-\\x5B\\x5D-\\x7E]+$", e.scope))])
    error_message = "mapping entry \"${try([for e in var.mapping : "${e.method} ${e.path}" if e.scope != "" && !can(regex("^[\\x21\\x23-\\x2B\\x2D-\\x5B\\x5D-\\x7E]+$", e.scope))][0], "")}\": scope holds a character outside the safe set"
  }

  # The one-click channel names each rule after the letters and digits of its scope.
  validation {
    condition     = length(distinct([for e in var.mapping : replace(e.scope, "/[^A-Za-z0-9]/", "")])) == length(distinct([for e in var.mapping : e.scope]))
    error_message = "mapping entry \"${try([for i, e in var.mapping : "${e.method} ${e.path}" if length([for p in slice(var.mapping, 0, i) : p if p.scope != e.scope && replace(p.scope, "/[^A-Za-z0-9]/", "") == replace(e.scope, "/[^A-Za-z0-9]/", "")]) > 0][0], "")}\": scope gives the same policy name as another scope"
  }
}

variable "issuer_url" {
  description = "OIDC issuer of the access tokens"
  type        = string

  validation {
    condition     = can(regex("^https://\\S+$", var.issuer_url))
    error_message = "issuer URL: must be an absolute https:// URL"
  }
}

variable "rest_api_id" {
  description = "Id of the REST API the authorizer is added to"
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]+$", var.rest_api_id))
    error_message = "rest_api_id must be the id of an API Gateway REST API."
  }
}

variable "principal_claim" {
  description = "Token claim that names the client"
  type        = string
  default     = "client_id"

  validation {
    condition     = var.principal_claim != ""
    error_message = "principal_claim must not be empty."
  }
}

variable "gateway_role_name" {
  description = "Name (not ARN) of your Apiable gateway role; it is granted a read of the policy store"
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.gateway_role_name))
    error_message = "gateway_role_name must be a role name, not an ARN."
  }
}

variable "egress_cidr" {
  description = "CIDR Apiable calls from; the grant on the gateway role is limited to it"
  type        = string
  default     = "63.180.116.108/32"

  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/([0-9]|[1-2][0-9]|3[0-2])$", var.egress_cidr))
    error_message = "egress_cidr must be one IPv4 CIDR block, for example 203.0.113.4/32."
  }
}

variable "cache_ttl_seconds" {
  description = "Seconds an answer is cached, by the gateway and inside the function; 0 caches nothing"
  type        = number
  default     = 300

  validation {
    condition     = var.cache_ttl_seconds >= 0 && var.cache_ttl_seconds <= 3600 && floor(var.cache_ttl_seconds) == var.cache_ttl_seconds
    error_message = "cache_ttl_seconds must be a whole number from 0 to 3600."
  }
}

variable "log_retention_days" {
  description = "Days the authorizer's log is kept"
  type        = number
  default     = 90

  validation {
    condition     = contains([7, 14, 30, 60, 90, 180, 365, 731, 1827, 3653], var.log_retention_days)
    error_message = "log_retention_days must be one of 7, 14, 30, 60, 90, 180, 365, 731, 1827 or 3653."
  }
}

variable "require_api_key" {
  description = "true refuses a token that has no apiable_api_key claim; false lets it through without a usage plan key"
  type        = bool
  default     = false
}

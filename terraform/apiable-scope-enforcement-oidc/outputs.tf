output "policy_store_id" {
  description = "Id of the Verified Permissions policy store"
  value       = aws_verifiedpermissions_policy_store.this.id
}

output "policy_store_arn" {
  description = "ARN of the Verified Permissions policy store"
  value       = aws_verifiedpermissions_policy_store.this.arn
}

output "authorizer_id" {
  description = "Id of the authorizer named apiable-scope-enforcement-oidc"
  value       = aws_api_gateway_authorizer.authorizer.id
}

output "openapi_security" {
  description = "OpenAPI settings for each method the authorizer guards"
  value       = "security: [{\"apiable-scope-enforcement-oidc\": []}, {\"api_key\": []}] with the API property x-amazon-apigateway-api-key-source: AUTHORIZER"
}

output "console_steps" {
  description = "Console steps for each method the authorizer guards"
  value       = "API Gateway, API ${var.rest_api_id}: set API key source to AUTHORIZER. For each method in your mapping: Method request, Authorization = apiable-scope-enforcement-oidc, API key required = true. Then deploy the API to its stage."
}

output "every_other_method" {
  description = "Every method your mapping does not name must be attached too"
  value       = "Attach every other method of the API, those your mapping does not name, to apiable-scope-enforcement-oidc: it refuses them. This includes every method added later: a new method is not protected until it is attached to this authorizer and the API is deployed to its stage. Run the listing command after each change."
}

output "list_methods_command" {
  description = "Read-only command that lists the methods of the API"
  value       = "aws apigateway get-resources --rest-api-id ${var.rest_api_id} --embed methods"
}

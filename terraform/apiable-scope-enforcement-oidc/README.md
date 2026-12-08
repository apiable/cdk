# apiable-scope-enforcement-oidc (Terraform)

Scope enforcement per method and route on an existing REST API for your own OIDC issuer, decided by Amazon Verified
Permissions. What it does, what a caller gets, the caching and revocation limits and the issuer table are in
`lib/scope-enforcement-oidc/README.md` of the construct kit.

```hcl
module "scope_enforcement" {
  source = "https://apiable-launchstack-templates.s3.amazonaws.com/apiable-scope-enforcement-oidc/1.0.0/terraform.zip"

  mapping = [
    { method = "GET", path = "/orders/{proxy+}", scope = "orders:read" },
    { method = "POST", path = "/orders/{proxy+}", scope = "orders:write" },
  ]
  issuer_url        = "https://issuer.example.com"
  rest_api_id       = "abc123"
  gateway_role_name = "your-apiable-gateway-role"
}
```

Needs `hashicorp/aws` 5.100 or later within major version 5.

**It adds one grant to your Apiable gateway role** (`verifiedpermissions:GetPolicyStore` on this store only, from
Apiable's address), which needs `iam:PutRolePolicy` on that role. Destroying the module removes it.

It changes no method. Attach every method of the API to the authorizer, including those your mapping does not name and
every method added later, then deploy the API to its stage (see the `console_steps`, `every_other_method` and
`list_methods_command` outputs). Answers are cached for 300 seconds per token, method and route.

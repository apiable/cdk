# Scope enforcement per method and route on an existing REST API, for access tokens from an OIDC issuer. The
# authorizer function verifies the token and Amazon Verified Permissions decides from one rule per scope.
#
# The schema and the rules read var.mapping directly, never through a local: the release check reads the plan's
# references to tell that they are built from the mapping.

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

resource "aws_verifiedpermissions_policy_store" "this" {
  description = "Scope enforcement for the REST API ${var.rest_api_id}"

  validation_settings {
    mode = "STRICT"
  }

  # Channel-stable identity the release-time parity gate keys this store on, identical to the CDK/CFN channels.
  tags = {
    "apiable:logical-id" = "apiable-scope-enforcement-oidc-store"
  }
}

# One action per method and route, each a member of its scope's group action, with the scopes as shared context. The
# group actions carry the same appliesTo: Verified Permissions' strict validation refuses a rule on `action in` a group
# whose own context has no scopes.
resource "aws_verifiedpermissions_schema" "this" {
  policy_store_id = aws_verifiedpermissions_policy_store.this.id

  definition {
    value = jsonencode({
      ScopeEnforcement = {
        actions = merge(
          { for scope in distinct([for e in var.mapping : e.scope]) : scope => {
            appliesTo = {
              context        = { type = "Context" }
              principalTypes = ["Client"]
              resourceTypes  = ["Api"]
            }
          } },
          { for e in var.mapping : "${lower(e.method)} ${e.path}" => {
            appliesTo = {
              context        = { type = "Context" }
              principalTypes = ["Client"]
              resourceTypes  = ["Api"]
            }
            memberOf = [{ id = e.scope }]
          } }
        )
        commonTypes = {
          Context = {
            type       = "Record"
            attributes = { scopes = { type = "Set", element = { type = "String" } } }
          }
        }
        entityTypes = {
          Api    = {}
          Client = {}
        }
      }
    })
  }

  lifecycle {
    postcondition {
      condition     = length(self.definition.value) <= 4096
      error_message = "mapping: the generated Cedar schema is over the 4 KB cap of the CedarSchema input"
    }
  }
}

# The one rule of each scope: its actions, and only for a caller that holds it.
resource "aws_verifiedpermissions_policy" "scope" {
  for_each = toset([for e in var.mapping : e.scope])

  policy_store_id = aws_verifiedpermissions_policy_store.this.id

  definition {
    static {
      statement = "permit(principal, action in ScopeEnforcement::Action::\"${each.value}\", resource) when { context.scopes.contains(\"${each.value}\") };"
    }
  }

  depends_on = [aws_verifiedpermissions_schema.this]
}

resource "aws_iam_role" "authorizer" {
  name = "apiable-scope-oidc-${var.rest_api_id}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })

  tags = {
    "apiable:logical-id" = "apiable-scope-enforcement-oidc-role"
  }
}

# The only identity allowed to ask this store for a decision: it decides on whatever client and scopes it is handed.
resource "aws_iam_role_policy" "decide" {
  name = "decide"
  role = aws_iam_role.authorizer.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "verifiedpermissions:IsAuthorized"
        Resource = aws_verifiedpermissions_policy_store.this.arn
      }
    ]
  })
}

resource "aws_iam_role_policy" "logs" {
  name = "logs"
  role = aws_iam_role.authorizer.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/apiable-scope-oidc-${var.rest_api_id}:*"
      }
    ]
  })
}

# Created here, so its retention is set and it goes with the module.
resource "aws_cloudwatch_log_group" "authorizer" {
  name              = "/aws/lambda/apiable-scope-oidc-${var.rest_api_id}"
  retention_in_days = var.log_retention_days
}

# The whole lambda/ tree (handler and vendored jose): the runtime carries only the AWS SDK.
data "archive_file" "authorizer" {
  type        = "zip"
  source_dir  = "${path.module}/lambda"
  output_path = "${path.module}/.build/authorizer.zip"
}

resource "aws_lambda_function" "authorizer" {
  function_name = "apiable-scope-oidc-${var.rest_api_id}"
  runtime       = "nodejs22.x"
  handler       = "index.handler"
  role          = aws_iam_role.authorizer.arn
  timeout       = 10
  memory_size   = 256

  filename         = data.archive_file.authorizer.output_path
  source_code_hash = data.archive_file.authorizer.output_base64sha256

  environment {
    variables = {
      ISSUER_URL        = var.issuer_url
      PRINCIPAL_CLAIM   = var.principal_claim
      POLICY_STORE_ID   = aws_verifiedpermissions_policy_store.this.id
      CACHE_TTL_SECONDS = tostring(var.cache_ttl_seconds)
      REQUIRE_USAGE_KEY = tostring(var.require_api_key)
    }
  }

  tags = {
    "apiable:logical-id" = "apiable-scope-enforcement-oidc-fn"
  }

  depends_on = [aws_iam_role_policy.decide, aws_iam_role_policy.logs, aws_cloudwatch_log_group.authorizer]
}

# REQUEST authorizer: the cache is keyed on the token, the method and the route.
resource "aws_api_gateway_authorizer" "authorizer" {
  name                             = "apiable-scope-enforcement-oidc"
  rest_api_id                      = var.rest_api_id
  type                             = "REQUEST"
  identity_source                  = "method.request.header.Authorization,context.httpMethod,context.resourcePath"
  authorizer_uri                   = "arn:aws:apigateway:${data.aws_region.current.name}:lambda:path/2015-03-31/functions/${aws_lambda_function.authorizer.arn}/invocations"
  authorizer_result_ttl_in_seconds = var.cache_ttl_seconds
}

# This authorizer of this API only: no other API can borrow the function.
resource "aws_lambda_permission" "invoke" {
  statement_id  = "ApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.authorizer.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "arn:aws:execute-api:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:${var.rest_api_id}/authorizers/${aws_api_gateway_authorizer.authorizer.id}"
}

# Adds one grant to your Apiable gateway role, so Apiable can check this policy store exists. Destroying this
# module removes it. Attaching it needs iam:PutRolePolicy on that role.
resource "aws_iam_role_policy" "existence_check" {
  name = "apiable-scope-check-${aws_verifiedpermissions_policy_store.this.id}"
  role = var.gateway_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "verifiedpermissions:GetPolicyStore"
        Resource  = aws_verifiedpermissions_policy_store.this.arn
        Condition = { IpAddress = { "aws:SourceIp" = var.egress_cidr } }
      }
    ]
  })
}

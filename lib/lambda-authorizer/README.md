# apiable-lambda-authorizer

A `TOKEN` authorizer for Amazon Cognito access tokens (client credentials).

## Map mode

`requiredScopeMap` (CDK) / `required_scope_map` (Terraform) maps `"<METHOD> <resourcePath>"` to an `apiable/<scope>`;
a method absent from the map is denied. Map mode is Cognito only and remains supported.

## Another issuer, or your own scope names

For scope enforcement per resource and method with your own OIDC issuer and your own scope names, use
[`apiable-scope-enforcement-oidc`](../scope-enforcement-oidc/README.md). As with any authorizer, every method of the
API, one added later included, is protected only once it is attached to that authorizer and the API is deployed to its
stage; run `aws apigateway get-resources --rest-api-id <id> --embed methods` after each change. Its answers are cached
for 300 seconds per token, method and route, so a token already let through on a method and route keeps being let
through there for up to 300 seconds after it expires, and a change to the rules takes effect within 300 seconds. It
does not ask the issuer whether a token was revoked: withdrawing a token, a scope or a client at the issuer reaches
tokens already issued only when they expire, plus up to 300 seconds. If you need a faster cut-off, issue shorter-lived
tokens.

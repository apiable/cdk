# apiable-scope-enforcement-oidc

Scope enforcement per resource and per method on an existing API Gateway REST API, for access tokens from your own
OIDC issuer. A small `REQUEST` authorizer verifies the token and Amazon Verified Permissions decides, from one rule per
scope, in your own AWS account. Apiable is never on the request path.

Published three ways, held equal by the release parity gate: the `ScopeEnforcementOidc` CDK construct, a one-click
CloudFormation template, and the Terraform module `terraform/apiable-scope-enforcement-oidc`.

## Inputs

| Meaning | CDK | CloudFormation | Terraform |
|---|---|---|---|
| Which scope each method and route needs | `mapping` | `CedarSchema` and `ScopeList`, generated from the mapping | `mapping` |
| OIDC issuer, `https://` only | `issuerUrl` | `IssuerUrl` | `issuer_url` |
| REST API | `restApiId` | `RestApiId` | `rest_api_id` |
| Claim naming the client, default `client_id` | `principalClaim` | `PrincipalClaim` | `principal_claim` |
| Name (not ARN) of your Apiable gateway role | `gatewayRoleName` | `GatewayRoleName` | `gateway_role_name` |
| Address Apiable calls from | `egressCidr` | `ApiableEgressCidr` | `egress_cidr` |
| Seconds an answer is cached, 0 to 3600, default 300 | `cacheTtlSeconds` | `CacheTtlSeconds` | `cache_ttl_seconds` |
| Days the authorizer's log is kept, default 90 | `logRetentionDays` | `LogRetentionDays` | `log_retention_days` |
| Refuse a token with no `apiable_api_key`, default off | `requireApiKey` | `RequireApiKey` | `require_api_key` |

A mapping is a list of `{ method, path, scope }`, for example `GET /orders/{proxy+}` needs `orders:read`. Methods are
named one by one (`ANY` is refused). Scope names are used exactly as you write them; they may hold any printable
character except a space, `"`, `\` and `,`.

The one-click template takes the generated values, never the mapping. Generate them with the published mapping check
(`generator.zip`, beside the template at the same version):

```js
const { launchValues } = require('./mapping.js')
const { CedarSchema, ScopeList } = launchValues({ mapping, issuerUrl })
```

It refuses an empty mapping, a method and route named twice, a scope outside the safe set, a schema over the 4 KB
parameter cap and an issuer that is not `https://`, naming the entry or input. Leave "roll back on failure" on when you
launch: a refused launch then leaves nothing behind.

## What it creates

A Verified Permissions policy store (`STRICT`, no identity source) with its schema, one rule per scope, the authorizer
function and its role (`verifiedpermissions:IsAuthorized` on this store, and its own logs), the invoke permission for
this authorizer, and the `REQUEST` authorizer named `apiable-scope-enforcement-oidc`.

**It also adds one grant to your Apiable gateway role**: `verifiedpermissions:GetPolicyStore` on this store only, from
Apiable's address only. Deleting the stack removes it. Launching therefore needs `iam:PutRolePolicy` on that role.

Outputs: `PolicyStoreId`, `PolicyStoreArn`, `AuthorizerId` (Terraform `policy_store_id`, `policy_store_arn`,
`authorizer_id`), and the settings below.

## Attaching the authorizer

The template changes no method of your API.

1. Set the API's key source to `AUTHORIZER`.
2. On each method in your mapping set Authorization to `apiable-scope-enforcement-oidc` and require an API key.
3. Attach **every other method** of the API too, those your mapping does not name: the authorizer refuses them.
4. Deploy the API to its stage.

List the methods with `aws apigateway get-resources --rest-api-id <id> --embed methods`.

To remove the template, first set every method attached to it back to another authorizer (or delete the API), and
deploy. API Gateway will not delete an authorizer that a method still names: the stack's deletion then stops at the
authorizer, after the rules and the invoke permission are gone, so every attached call fails closed until you detach the
methods and delete the stack again.

A method with no authorizer, or with another authorizer, is outside this template's protection, an unauthenticated
CORS preflight `OPTIONS` included. This covers every method added to the API later: a new method is not protected until
it is attached to this authorizer and the API is deployed to its stage, so run the listing command after each change.

## What a caller gets

- `401` for no token, or a token that fails verification (signature, issuer, expiry, not yet valid, unknown key,
  unsupported algorithm). Algorithms: RS256, RS384, RS512, PS256, PS384, PS512, ES256, ES384, ES512, EdDSA. There is
  no audience check.
- `403` for a verified token without the needed scope, without the principal claim, or on a method and route the
  mapping does not name.
- `500` when the issuer or Verified Permissions cannot be reached. Never `401`, never allowed.
- The usage plan key is the token's `apiable_api_key` claim. A token without one is let through with no usage plan
  key, so a method that requires an API key answers `403` and one that does not is called unmetered. Turn on
  `RequireApiKey` to refuse such a token in the authorizer (`403`) whatever the method's settings. It is off by default
  because clients set up outside Apiable carry no key.

The issuer's keys are kept for ten minutes, and fetched again sooner (at most once in 30 seconds) when a token names a
key that is not among them. The issuer is asked at most once in 30 seconds after a read fails, so an issuer that is
down is not called once per request. If the keys cannot be read again, the last keys read are still trusted for up to
one hour from the first failed read, and each use is logged as `stale_keys`. Meanwhile a token signed with a key that
is not among them is answered `500`, and after the hour every call that needs the keys is. A key the issuer withdraws
during an outage is therefore trusted for up to that hour more. If the first read of the discovery document or the keys
fails, the call is answered `500`.

Scopes are read from `scope`, or from `scp` when there is no `scope`: a space-separated string or an array of strings.

The authorizer logs the gateway's request id, the client id, the action, the decision, the determining policies and the
decision time. It never logs a token, other claims, scopes or API keys. Its log group is created by the stack, kept for
`LogRetentionDays`, and deleted with the stack.

## Caching and revocation

By default answers are cached for 300 seconds per token, method and route. A token already let through on a method and
route keeps being let through there for up to 300 seconds after it expires, and a change to the rules takes effect within
300 seconds. An allow never covers another method or route. The authorizer does not ask the issuer whether a token was
revoked, so withdrawing a token, a scope or a client at the issuer reaches tokens already issued only when they expire,
plus up to 300 seconds. If you need a faster cut-off, issue shorter-lived tokens, or lower the cache time: it can be
anything from 0 (nothing cached) to 3600 seconds, and every figure above becomes that time.

Inside the function, Verified Permissions' answer is also kept for the cache time, by action and set of scopes: two
tokens with the same scopes on the same method and route need one question, which keeps its cost down. The rules this
template writes depend on nothing else. If you add a rule of your own that names a client, set the cache time to 0.

## Trust assumptions

- **Your issuer decides who gets in.** The authorizer accepts any token that your issuer's published keys verify, whose
  `iss` is `IssuerUrl` and that has not expired. Whoever can sign tokens for that issuer, or change what its discovery
  document and keys say (its server, its DNS, its TLS certificate), can call your API with any scope. Use an issuer you
  control, at an address that cannot be taken over.
- **The usage plan key is taken from the token.** The authorizer passes the `apiable_api_key` claim to API Gateway as
  the key the call is counted against. It does not check that the key belongs to the client. Configure your issuer to
  set that claim only from Apiable's subscription for that client, and never from anything the client sends.
- **There is no audience check**, because some supported issuers (Amazon Cognito) put no `aud` in access tokens. Any
  client of your issuer that holds a mapped scope passes the authorizer, a client of another API on the same issuer
  included. Keep scope names distinct across APIs, and either require an API key on every method or turn on
  `RequireApiKey`, so that only a token carrying an Apiable subscription's key gets through.
- **Check `IssuerUrl` before you launch.** A one-click link can arrive with its values filled in; an issuer you do not
  control would let its owner call your API.

## Latency

Measured on 2026-12-08 in eu-central-1, through a deployed gateway, with the function at 256 MB on Node.js 22:

- A cached answer costs nothing: at the default, the function is not called for 300 seconds per token, method and route.
- An uncached call to a warm function adds about 30 ms at the median, seen from the client (78 ms against 47 ms for the
  same call answered from the cache). The function itself takes 3 ms at the median and 35 ms at the 90th percentile.
- Verifying a token takes about 1 ms once the issuer's keys are held. A decision from Verified Permissions takes 13 ms at
  the median; the first decision a new function instance asks for takes about 250 ms.
- A cold start adds about 370 ms of start-up, and its first call takes 0.9 to 1.7 seconds, because it also reads the
  issuer's discovery document and keys. The longest was against an issuer across the internet
  (`demo.duendesoftware.com`).

## Issuers

| Issuer | Principal claim | Scope claim | Checked |
|---|---|---|---|
| Keycloak | `azp` | `scope`, a string | confirmed against a real token |
| Duende IdentityServer | `client_id` | `scope`, an array | confirmed against a real token |
| Amazon Cognito | `client_id` | `scope`, a string | confirmed against a real token |
| Okta (needs a custom authorization server) | `cid` | `scp`, an array | from the vendor's documentation, not yet confirmed against a token (2026-11-30) |
| Auth0 | `azp` | `scope`, a string | from the vendor's documentation, not yet confirmed against a token (2026-11-30) |

## Cost

Verified Permissions charges per authorization request and has a request quota per policy store; see its pricing and
quotas pages. The cache means one request per token, method and route per 300 seconds.

## Map mode

`apiable-lambda-authorizer`'s `requiredScopeMap` / `required_scope_map` (map mode, Cognito only) remains supported.

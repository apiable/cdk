/**
 * The release-time CDK ↔ CFN ↔ Terraform parity gate. Reduces each distribution channel's
 * artifact to one comparable resource model and diffs them on three tiers (resource graph,
 * load-bearing values, permission semantics), plus secret-wiring and OAuth2/OIDC conformance.
 *
 * The surface here is pure — parsed object in, model/result out — so the gate logic is testable
 * with no cloud account. The I/O that loads a published template or a `terraform show -json`
 * file lives in the gate harness that drives this in CI.
 */
export { ACCOUNT_TOKEN, NO_HOSTED_DOMAIN, REGION_TOKEN, normaliseLogical } from './model'
export type {
  Channel,
  ChannelModel,
  Divergence,
  DivergenceTier,
  GateResult,
  LaunchValues,
  LoadBearingValues,
  OAuthConfig,
  OidcDiscovery,
  PermissionGrant,
  ReduceOptions,
  ResourceEdge,
  ResourceGraph,
  ResourceNode,
  SecretRef,
} from './model'
export { HOSTED_DOMAIN_TENANT_TOKEN, LOGS_BUCKET_ARN_PARAMETER } from './canonical'
export { reduceCloudFormation } from './cfn-reducer'
export { reduceTerraformShowJson } from './terraform-reducer'
export { reduceConsoleInstructions } from './console-reducer'
export { reduceConsoleResourceSet } from './console-resource-set-reducer'
export type { ConsoleResourceSetExport, ConsoleResourceSetParameter, ConsoleResourceSetReduction } from './console-resource-set-reducer'
export { compareGraph } from './compare'
export { checkOAuthConformance } from './oauth-conformance'
export type { ConformanceIssue } from './oauth-conformance'
export { formatGateReport, gate } from './gate'

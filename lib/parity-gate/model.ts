/**
 * The comparable resource model the release-time parity gate diffs the distribution channels on.
 *
 * Each channel (the CDK construct, the published CloudFormation template, and the hand-rolled
 * Terraform module) is reduced to a {@link ChannelModel}, then compared on three tiers:
 *   (i)   the resource graph — same nodes and edges, keyed by logical reference, never by
 *         account- or region-specific identifiers;
 *   (ii)  the load-bearing scalar settings — equality by value (the access-token customisation
 *         version, the pool feature tier, the OAuth flows/scopes, the authorizer type and the
 *         request location it reads the caller credential from, and the account a role is
 *         configured to trust — who may assume it);
 *   (iii) the permission semantics — an access-grant comparison a resource-count check misses.
 *
 * Severity is encoded structurally by where a reducer routes a setting: a load-bearing scalar
 * lands in {@link ChannelModel.values} and a divergence there fails the gate, while a cosmetic
 * lands in {@link ChannelModel.cosmetics} and only ever warns. Secret references land in
 * {@link ChannelModel.secrets} carrying presence/wiring, never a value.
 */

/**
 * A distribution channel a published infrastructure component ships through. `console` is the
 * hand-build channel — the prose instructions a customer follows to create a role by hand instead of
 * deploying one of the other three — present only for a construct that publishes one (today:
 * `apiable-gateway-role`; see ./console-reducer.ts).
 */
export type Channel = 'cdk' | 'cfn' | 'terraform' | 'console'

/**
 * A resource reduced to a channel-independent identity: a canonical kind plus a discriminator
 * built only from account/region-agnostic attributes, so the same component carries the same
 * ref whether it was synthesized, published as CloudFormation, or planned by Terraform.
 */
export interface ResourceNode {
  readonly ref: string
  readonly kind: string
}

/** A directed connection between two resource nodes, addressed by logical reference. */
export interface ResourceEdge {
  readonly from: string
  readonly to: string
  readonly relation: string
}

export interface ResourceGraph {
  readonly nodes: readonly ResourceNode[]
  readonly edges: readonly ResourceEdge[]
}

/**
 * Load-bearing scalar settings keyed by a stable logical name. An absent key means the channel
 * does not express that setting at all, which is distinct from a present-but-empty value.
 */
export type LoadBearingValues = Readonly<Record<string, string>>

/**
 * One access grant reduced to its permission semantics. `resources` and `principal` are
 * normalised to logical references — account and region tokens replaced — never raw ARNs, so
 * two channels deployed to different accounts still compare equal.
 *
 * Several grants legitimately share one {@link ref} — a trust policy may carry more than one
 * statement, all keyed `grant:assume-role`. The ref is the grouping key; the identity of the
 * grouped grants is the multiset of their full signatures, so a second statement that widens who
 * may assume the role is a divergence, never a dropped duplicate.
 */
export interface PermissionGrant {
  readonly ref: string
  readonly effect: string
  readonly actions: readonly string[]
  /** A statement's `NotAction`: every action except these. Absent when the statement names its actions. */
  readonly notActions?: readonly string[]
  readonly resources: readonly string[]
  readonly principal?: string
  /**
   * A statement's `Condition`, canonicalised to a stable string. Load-bearing on a trust
   * statement: two statements that differ only in their condition (one keyed to an external id,
   * one open) are distinct grants the comparison must tell apart.
   */
  readonly condition?: string
  /**
   * The normalised source an invoke grant is scoped to — the single resource permitted to invoke
   * the function (the least-privilege form). Compared by value: a grant scoped to a different
   * source, or left unscoped while another channel pins one, is broader and diverges. Absent when
   * the grant carries no source scope.
   */
  readonly sourceArn?: string
}

/** A secret reference. The value is never captured — only whether it is present and wired through. */
export interface SecretRef {
  readonly ref: string
  readonly wired: boolean
}

/** OIDC discovery / endpoint references an emitted configuration points at, for static conformance. */
export interface OidcDiscovery {
  readonly issuer?: string
  readonly authorizationEndpoint?: string
  readonly tokenEndpoint?: string
  readonly jwksUri?: string
  readonly responseTypesSupported?: readonly string[]
  readonly subjectTypesSupported?: readonly string[]
  readonly idTokenSigningAlgValuesSupported?: readonly string[]
  /** How a bearer token is presented; RFC 6750 requires the `Authorization: Bearer` header form. */
  readonly bearerMethod?: string
}

/** The OAuth2 configuration a channel emits, for static RFC 6749 / 6750 / OIDC 1.0 conformance. */
export interface OAuthConfig {
  readonly flows: readonly string[]
  readonly scopes: readonly string[]
  readonly discovery?: OidcDiscovery
}

/**
 * One channel's artifact reduced to the comparable model the gate diffs. `wellFormed` is the
 * pre-diff gate: an artifact that does not parse or validate fails before any comparison runs.
 */
export interface ChannelModel {
  readonly channel: Channel
  readonly wellFormed: boolean
  readonly graph: ResourceGraph
  readonly values: LoadBearingValues
  readonly grants: readonly PermissionGrant[]
  readonly secrets: readonly SecretRef[]
  readonly oauth?: OAuthConfig
  /**
   * Every OAuth client's emitted configuration, keyed by the client's channel-local id (unique within
   * the channel), so a channel that declares more than one client runs the conformance check on each —
   * a single {@link oauth} slot would conformance-check only the last client reduced, and the
   * de-duplicating node ref would drop one of two same-named or nameless clients. The keys are read
   * only internally ({@link gate} consumes the values), so a channel-local id is sufficient; the
   * value-tier `oauth-flows`/`oauth-scopes` rows stay namespaced per client node ref independently.
   */
  readonly oauthByClient?: Readonly<Record<string, OAuthConfig>>
  /** Cosmetic settings — descriptions, runtime patch revisions, log retention — only ever warn. */
  readonly cosmetics: Readonly<Record<string, string>>
  /**
   * The node refs more than one DISTINCT value-bearing resource collapsed onto WITHIN this channel — an
   * internal identity collision that clobbers the losers' load-bearing value rows last-write-wins. Empty
   * (and so omitted) in a sound channel; a non-empty entry is turned into an explicit divergence by
   * the gate so the collision can never pass as parity. Optional so a hand-built model carries none.
   */
  readonly identityCollisions?: readonly string[]
  /**
   * Rules a single channel breaks on its own, whatever the others hold: a value not taken through its
   * named launch input, or a permission statement whose scope cannot be told. Each fails the gate.
   */
  readonly defects?: readonly string[]
}

/**
 * The launch values the CDK and Terraform channels of a run were built from. Pass the same values to
 * every channel's reducer. A value given here must reach the published template and the Terraform
 * module through its named input.
 */
export interface LaunchValues {
  /** The Cedar schema, as the text the launch input carries. */
  readonly schema?: string
  /** The scope list a published template loops over. */
  readonly scopes?: readonly string[]
  /** The address range of the egress pin, when the run does not use the default. */
  readonly egressCidr?: string
}

export interface ReduceOptions {
  readonly launch?: LaunchValues
  /**
   * The Terraform channel only: the module builds the schema and the scope list from this one required
   * variable, instead of taking each through a launch input of its own.
   */
  readonly mappingInput?: string
  /**
   * The REST API the CDK and Terraform channels were built for. Given, that id (and the published
   * template's required `RestApiId`) and the stack's own authorizer id reduce to shared tokens in grants.
   */
  readonly restApiId?: string
  /**
   * The CDK channel only: the package synthesized with no address range given, from which the
   * construct's own default is read. Needed whenever the run is given an `egressCidr`.
   */
  readonly packageDefaultTemplate?: unknown
}

/** A setting a channel does not let the gate read. Distinct per channel, so it never compares equal. */
export const unreadable = (channel: Channel): string => `{unreadable:${channel}}`

/** The tier a divergence was found on, for the report. */
export type DivergenceTier = 'wellformed' | 'graph' | 'value' | 'permission' | 'secret' | 'oauth' | 'uncomparable' | 'rule'

/** A single disagreement between channels, naming the divergent piece and the channels at odds. */
export interface Divergence {
  readonly tier: DivergenceTier
  readonly detail: string
  readonly channels: readonly Channel[]
}

/**
 * The gate outcome. `passed` is false on any divergence; cosmetic-only differences surface as
 * `warnings` and never flip `passed`.
 */
export interface GateResult {
  readonly passed: boolean
  readonly divergences: readonly Divergence[]
  readonly warnings: readonly string[]
}

/**
 * The logical placeholders divergence-blind identifiers normalise to. Account ids and regions
 * collapse to these so incidental account/region differences never read as a divergence.
 */
export const ACCOUNT_TOKEN = '{account}'
export const REGION_TOKEN = '{region}'

const ACCOUNT_ID = /(?<!\d)\d{12}(?!\d)/g
const AWS_REGION = /[a-z]{2}-[a-z]+-\d(?![\w-])/g

/**
 * Replace account ids and AWS regions in a value with logical tokens, so the comparison key is the
 * logical reference. An explicit `region` is replaced first to catch regions that are not in the
 * generic `xx-yyyy-n` shape (none today, but the channel supplies the deployed region). Every
 * 12-digit account id then collapses to {@link ACCOUNT_TOKEN} — the incidental account a resource is
 * deployed into is never load-bearing here (the one account that IS — who may assume a role, who may
 * write to a bucket — is read separately, by value). A resource's identity is its declared
 * `apiable:logical-id`, so a tenant-scoped name drives no identity and is never tokenised here.
 */
export const normaliseLogical = (value: string, region?: string): string => {
  const withRegion = region ? value.split(region).join(REGION_TOKEN) : value
  return withRegion.replace(AWS_REGION, REGION_TOKEN).replace(ACCOUNT_ID, ACCOUNT_TOKEN)
}

/** A wildcard principal — "any principal" — preserved as a sentinel that can never equal a bounded account set. */
export const WILDCARD_PRINCIPAL = '*'

/**
 * The sentinel for a bucket policy that grants no external writer at all — only the deploying account.
 * Emitted as an explicit value so a policy narrowed to deploy-only is compared by value against a
 * present writer set (present-vs-present), never dropped to a silently-absent key a presence vote can
 * mis-read. A 12-digit account set can never equal it.
 */
export const NO_EXTERNAL_GRANTEE = '{none}'

/**
 * The sentinel for a pool that publishes no hosted sign-in domain, so its authorize/token discovery
 * endpoints are emitted as an explicit "absent" value rather than omitted. Both reducers resolve the
 * domain prefix by structurally different paths, so a present-vs-absent comparison of these rows would
 * false-FAIL on equivalent domainless infrastructure; emitting the sentinel keeps the comparison
 * present-vs-present (mirroring {@link NO_EXTERNAL_GRANTEE}). A real `https://…` host can never equal it,
 * so a channel that publishes a domain still diverges from one that does not.
 */
export const NO_HOSTED_DOMAIN = '{none}'

/**
 * The accounts a resource policy grants to, BY VALUE, minus the incidental deploying account. A
 * bucket policy names the deploying (tenant) account — the `AWS::AccountId` pseudo-parameter on the
 * published channel (already a token, no digits), the concrete deploy account elsewhere — and the
 * bounded cross-account writer, which is load-bearing and stays by value. Reading who is granted the
 * way {@link accountIdsIn}/`trustedAccountsOf` reads who may assume a role: the supplied `deployAccount`
 * is dropped so only the external grant remains, which a widened, extra, or different partner enlarges
 * and a missing one shrinks. A wildcard collapses to {@link WILDCARD_PRINCIPAL} so "any account" never
 * compares equal to a bounded set. The principals are the channel-resolved (not logical-normalised)
 * values, so account literals survive to be compared. Returns a stable sorted comma-joined key, or
 * {@link NO_EXTERNAL_GRANTEE} when the policy grants no external account (only the deploying account
 * itself), so an empty external-writer set is still compared by value rather than dropped to absence.
 */
export const grantedAccountsValue = (resolvedPrincipals: readonly string[], deployAccount?: string): string => {
  const grantees = new Set<string>()
  for (const principal of resolvedPrincipals) {
    if (principal.includes(WILDCARD_PRINCIPAL)) grantees.add(WILDCARD_PRINCIPAL)
    for (const account of accountIdsIn(principal)) {
      if (account !== deployAccount) grantees.add(account)
    }
  }
  return grantees.size > 0 ? [...grantees].sort().join(',') : NO_EXTERNAL_GRANTEE
}

/**
 * The 12-digit AWS account ids in a value, by value — the same definition {@link normaliseLogical}
 * blanks, but preserved rather than tokenised. The account a role is configured to trust is read
 * this way: who may assume the role is load-bearing and compared by value (tier ii), distinct from
 * the incidental account a resource is deployed into, which normalises to {@link ACCOUNT_TOKEN}.
 */
export const accountIdsIn = (value: string): readonly string[] => value.match(ACCOUNT_ID) ?? []

/**
 * Qualify each load-bearing value key with its resource's logical ref, so two resources of the
 * same kind do not collapse onto one global key and clobber each other last-write-wins. The ref is
 * channel-stable (built from account/region-agnostic attributes), so the same resource carries the
 * same qualified key in every channel and the value comparison stays per resource.
 */
export const namespaceByRef = (values: LoadBearingValues, ref: string): LoadBearingValues =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [`${key}:${ref}`, value]))

/**
 * The within-channel identity collisions among a channel's value-bearing resources: a node ref that
 * more than one DISTINCT resource resolved to. Because such a resource's value row is keyed by its ref
 * ({@link namespaceByRef}), a collision clobbers the losers' load-bearing value last-write-wins, so the
 * gate surfaces each as an explicit divergence — a widening hidden behind the clobber can never pass as
 * parity. The caller supplies one ref per value-bearing resource (the value-less pooled kinds are
 * excluded, they share a parent-anchored node by design); a ref appearing more than once collides.
 */
export const identityCollisionsOf = (valueBearingNodeRefs: readonly string[]): string[] => {
  const countByRef = new Map<string, number>()
  for (const ref of valueBearingNodeRefs) countByRef.set(ref, (countByRef.get(ref) ?? 0) + 1)
  return [...countByRef.entries()]
    .filter(([, count]) => count > 1)
    .map(([ref, count]) => `${ref} (${count} resources)`)
    .sort()
}

const POOL_KIND_PREFIX = 'cognito-user-pool:'

/** The pool's channel-stable discriminator from its node ref (`cognito-user-pool:authz` → `authz`). */
export const poolNameFromRef = (poolRef: string): string =>
  poolRef.startsWith(POOL_KIND_PREFIX) ? poolRef.slice(POOL_KIND_PREFIX.length) : poolRef

/**
 * The OIDC discovery document for a Cognito user pool, single-sourced so both channel reducers derive
 * an identical document for an equivalent pool (a divergence in the derivation, not the artifact, would
 * false-fail or false-pass parity). The issuer is the Cognito IdP endpoint keyed by the channel-stable
 * pool name; the JWKS is the issuer's well-known path; the authorize/token endpoints come from the
 * hosted-UI domain prefix when one is published. Returning it for a real client makes the gate's
 * discovery conformance run against the channel's own configuration rather than only a synthetic fixture.
 */
export const cognitoDiscovery = (poolName: string, region: string | undefined, domainPrefix: string | undefined): OidcDiscovery => {
  const regionToken = region ?? REGION_TOKEN
  const issuer = `https://cognito-idp.${regionToken}.amazonaws.com/${poolName}`
  const base = { issuer, jwksUri: `${issuer}/.well-known/jwks.json`, bearerMethod: 'header' as const }
  if (domainPrefix === undefined) return base
  const hosted = `https://${domainPrefix}.auth.${regionToken}.amazoncognito.com`
  return { ...base, authorizationEndpoint: `${hosted}/oauth2/authorize`, tokenEndpoint: `${hosted}/oauth2/token` }
}

/**
 * A pool's derived discovery endpoints as load-bearing value rows keyed per pool ref, so a channel
 * that mints or redeems tokens at a different host than its peers diverges on the value tier — the
 * discovery document is compared CROSS-channel, not only checked per channel for conformance. The
 * issuer, key set, and the sign-in/token endpoints are all emitted unconditionally; a pool without a
 * hosted sign-in domain carries the {@link NO_HOSTED_DOMAIN} sentinel on its authorize/token rows so
 * the comparison is present-vs-present even though the two reducers resolve the domain by different
 * paths. The endpoint host keeps its tenant segment by value, so a substituted token-minting host
 * diverges; only the deploy region collapses to {@link REGION_TOKEN} (as for every other identity
 * here), so channels reduced with and without a concrete region still read the same issuer host.
 * Single-sourced so both reducers emit identical rows for an equivalent pool.
 */
export const discoveryValueRows = (
  poolRef: string,
  region: string | undefined,
  domainPrefix: string | undefined,
): Record<string, string> => {
  const discovery = cognitoDiscovery(poolNameFromRef(poolRef), region, domainPrefix)
  const stable = (endpoint: string | undefined): string =>
    endpoint === undefined ? NO_HOSTED_DOMAIN : normaliseLogical(endpoint, region)
  return {
    [`oauth-discovery-issuer:${poolRef}`]: stable(discovery.issuer),
    [`oauth-discovery-jwks:${poolRef}`]: stable(discovery.jwksUri),
    [`oauth-discovery-authorize:${poolRef}`]: stable(discovery.authorizationEndpoint),
    [`oauth-discovery-token:${poolRef}`]: stable(discovery.tokenEndpoint),
  }
}

/** The token an address range is replaced by in a grant; the range itself is compared by the egress-pin rows. */
export const EGRESS_RANGE_TOKEN = '{egress-range}'

/** What one channel's egress pin applies in this run, and what it applies when no range is given. */
export interface EgressRange {
  readonly pin: string
  readonly resolved: string
  readonly default: string
}

/** The grant a pin belongs to, spelled without its range, so a pin is matched to the same statement across channels. */
export const egressPinKey = (grant: PermissionGrant, operator: string): string =>
  `${grant.ref} ${grant.effect} ${grant.actions.join(',')} on ${grant.resources.join(',')} under ${operator} ${grant.condition ?? ''}`

/**
 * The two rows of every egress pin. Statements sharing a pin key pool their ranges as a sorted list, so
 * none is overwritten by another.
 */
export const egressRows = (ranges: readonly EgressRange[]): Record<string, string> => {
  const rows: Record<string, string> = {}
  for (const pin of new Set(ranges.map((range) => range.pin))) {
    const pooled = ranges.filter((range) => range.pin === pin)
    rows[`${EGRESS_RESOLVED_ROW}${pin}`] = pooled.map((range) => range.resolved).sort().join(' ')
    rows[`${EGRESS_DEFAULT_ROW}${pin}`] = pooled.map((range) => range.default).sort().join(' ')
  }
  return rows
}

const EGRESS_RESOLVED_ROW = 'egress-address-pin resolved value:'
const EGRESS_DEFAULT_ROW = 'egress-address-pin default:'

/**
 * A channel's default rows replaced by what another reduction of the same package resolves to; a pin that
 * reduction lacks is unreadable.
 */
export const withEgressDefaults = (rows: LoadBearingValues, defaults: LoadBearingValues, channel: Channel): Record<string, string> =>
  Object.fromEntries(
    Object.entries(rows).map(([key, value]) => {
      if (!key.startsWith(EGRESS_DEFAULT_ROW)) return [key, value]
      return [key, defaults[`${EGRESS_RESOLVED_ROW}${key.slice(EGRESS_DEFAULT_ROW.length)}`] ?? unreadable(channel)]
    }),
  )

/** The default row's value where a channel's named egress input has no default. */
export const NO_DEFAULT_RANGE = '{no-default}'

/** A decision store that states no validation mode. */
export const MODE_NOT_STATED = '{not-stated}'

/** A decision store with no schema. */
export const NO_SCHEMA = '{no-schema}'

/** An API Gateway authorizer's result lifetime, in seconds, when it states none. */
export const DEFAULT_AUTHORIZER_TTL_SECONDS = '300'

/** An authorizer's identity sources as the set of their whole values. */
export const identitySourceSet = (identitySource: string): string =>
  [...new Set(identitySource.split(',').map((source) => source.trim()).filter((source) => source !== ''))].sort().join(',')

/** An authorizer's result lifetime as a number of seconds; undefined when it is not one. */
export const ttlSeconds = (value: unknown): string | undefined => {
  const text = typeof value === 'number' ? String(value) : value
  return typeof text === 'string' && /^\d+$/.test(text) ? String(Number(text)) : undefined
}

/**
 * A user pool ARN with the deploying region and account written as their tokens. Any other region or
 * account stays as written, so a pool elsewhere differs.
 */
export const deployedPoolArn = (arn: string, region?: string, deployAccount?: string): string => {
  const segments = arn.split(':')
  if (segments[0] !== 'arn' || segments.length < 6) return arn
  if (segments[3] === region) segments[3] = REGION_TOKEN
  if (segments[4] === deployAccount) segments[4] = ACCOUNT_TOKEN
  return segments.join(':')
}

/** A set of pool providers as one stable value. */
export const providerSet = (providers: readonly string[]): string => JSON.stringify([...new Set(providers)].sort())

/**
 * Reduce `terraform show -json` output to the comparable parity model. Scalars and grants come
 * from `planned_values` (the known, resolved values); graph edges come from `configuration`
 * (the reference expressions), because a plan leaves computed attributes such as a role id or
 * ARN unknown — so the dependency between the policy and the role is read from the references,
 * not from a value that is not yet known at plan time.
 *
 * The legacy single-ARN `pre_token_generation` attribute carries no version field, so it reduces
 * to the legacy token-customisation version (`V1_0`). That is the decisive parity row: a channel
 * on the legacy attribute reads as `V1_0` while a channel on `pre_token_generation_config` reads
 * as its declared version, so the value tier catches a divergence a presence check would miss.
 */
import {
  ACCOUNT_TOKEN,
  Channel,
  ChannelModel,
  cognitoDiscovery,
  DEFAULT_AUTHORIZER_TTL_SECONDS,
  deployedPoolArn,
  discoveryValueRows,
  EGRESS_RANGE_TOKEN,
  egressPinKey,
  EgressRange,
  egressRows,
  identitySourceSet,
  MODE_NOT_STATED,
  NO_DEFAULT_RANGE,
  NO_SCHEMA,
  providerSet,
  ReduceOptions,
  ttlSeconds,
  unreadable,
  grantedAccountsValue,
  identityCollisionsOf,
  namespaceByRef,
  normaliseLogical,
  OAuthConfig,
  OidcDiscovery,
  poolNameFromRef,
  PermissionGrant,
  REGION_TOKEN,
  ResourceEdge,
  ResourceNode,
  SecretRef,
} from './model'
import {
  canonicaliseAuthorizerName,
  CEDAR_SCHEMA_VAR_KEY,
  EGRESS_PIN_VAR_KEY,
  SCOPE_LIST_VAR_KEY,
  canonicaliseHostedDomain,
  canonicaliseLogsBucketParam,
  HOSTED_DOMAIN_PREFIX,
  canonicalTfKind,
  canonicalOutputAttr,
  DECLARED_ID_KINDS,
  DECLARED_ID_TAG,
  discriminatorOf,
  ENFORCED_DECLARED_ID_KINDS,
  EXTERNAL_ID_TOKEN,
  EXTERNAL_ID_VAR_KEY,
  EXTERNAL_ID_VAR_REFERENCE,
  USER_POOL_ID_TOKEN,
  USER_POOL_ID_VAR_KEY,
  REST_API_ID_VAR_KEY,
  canonicaliseRestApiGrant,
  USER_POOL_ID_VAR_REFERENCE,
  LOGS_BUCKET_VAR_REFERENCE,
  missingDeclaredId,
  nodeRef,
  policyServices,
  TENANT_NAME_VAR_KEY,
  TENANT_NAME_VAR_REFERENCE,
  VALUE_BEARING_KINDS,
} from './canonical'
import { grantsFromPolicyDocument, resolvedPrincipalsOf, separateAddressPins, trustedAccountsOf } from './iam'
import { canonicalCedarSchema, readCedarStatement } from './cedar'
import { asArray, asRecord, asScalarString, asString, asStringArray, isRecord } from './narrow'

const SECRET_KEY = /(secret|password|private_?key|signing_?key|token|api_?key)/i

/** Terraform values are already concrete, so resolution is just a scalar-to-string coercion. */
const tfResolve = (value: unknown): string => asScalarString(value) ?? ''

/** Unwrap a Terraform nested block, which `show -json` renders as a single-element list. */
const block = (value: unknown): Record<string, unknown> => {
  if (Array.isArray(value)) return asRecord(value[0])
  return asRecord(value)
}

const parseJson = (value: unknown): unknown => {
  const text = asString(value)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Reconstruct the channel-stable hosted-UI domain witness from a `terraform show -json` domain. The
 * conventional rendering is `apiable-${var.name}`: the resolved literal is `apiable-<tenant>`, its `domain`
 * expression references the deploy-time tenant input `var.name`, and the literal is exactly the prefix
 * followed by that input's concrete value with nothing injected between them. Only then is the witness the
 * tenant-marker form `apiable-@ref:name` — the same shape the published-CloudFormation channel resolves its
 * parameter join to — so the same tenant's domain reconciles cross-channel.
 *
 * The deploy-time input's value (`var.name`) is read from the plan's top-level `variables` block — the
 * deploy input itself, not a resource attribute that an author could desync. So an injected literal
 * (`apiable-evil-${var.name}` → literal `apiable-evil-<tenant>`) does not equal `apiable-` + the input
 * value, fails the equality, keeps its literal, and diverges by value — even when the author also rewrites
 * the cosmetic pool name to match, because the witness never reads the pool name. A domain not bound to the
 * tenant input, or one carrying an injected literal, returns its literal unchanged and fails CLOSED.
 */
const hostedDomainWitness = (domainLiteral: string, domainExpression: unknown, tenantInput: string | undefined): string => {
  const boundToTenantVar = asStringArray(asRecord(domainExpression).references).includes(TENANT_NAME_VAR_REFERENCE)
  if (boundToTenantVar && tenantInput !== undefined && domainLiteral === `${HOSTED_DOMAIN_PREFIX}${tenantInput}`) {
    return `${HOSTED_DOMAIN_PREFIX}@ref:${TENANT_NAME_VAR_REFERENCE}`
  }
  return domainLiteral
}

interface TfResource {
  readonly address: string
  readonly type: string
  readonly values: Record<string, unknown>
}

/** The author-declared `apiable:logical-id` for a taggable primary, read per-tag from the resource's
 * own `tags` and falling back to the provider-merged `tags_all` for that one key — so an empty `tags: {}`
 * block still reaches the id in `tags_all`. Undefined (an empty value included) when neither carries it. */
const declaredLogicalId = (values: Record<string, unknown>): string | undefined => {
  const tags = asRecord(values.tags)
  const tagsAll = asRecord(values.tags_all)
  return (asString(tags[DECLARED_ID_TAG]) ?? asString(tagsAll[DECLARED_ID_TAG])) || undefined
}

/** The sorted IAM service set an inline policy grants on — its channel-stable per-parent local key. */
const inlinePolicyServices = (values: Record<string, unknown>): string => {
  const doc = asRecord(parseJson(values.policy))
  const actions = asArray(doc.Statement).flatMap((s) => {
    const action = asRecord(s).Action
    return typeof action === 'string' ? [action] : asStringArray(action)
  })
  return policyServices(actions)
}

/**
 * The discriminator for a resource whose identity is not an author-declared id: a channel-stable
 * value derived from account/region-agnostic attributes. The taggable primaries ({@link DECLARED_ID_KINDS})
 * are keyed by their declared id in {@link identityFor} — a tag-less one of those kinds takes the
 * {@link missingDeclaredId} token there, never this name fall-back, since every taggable primary kind is
 * enforced. The non-taggable kinds (inline policy, client, resource-server, authorizer) key here.
 */
const discriminatorFor = (
  kind: string,
  values: Record<string, unknown>,
  region: string | undefined,
): string | undefined => {
  switch (kind) {
    case 'iam-inline-policy':
      return inlinePolicyServices(values) || undefined
    case 'cognito-user-pool':
      return normaliseLogical(tfResolve(values.name), region) || 'pool'
    case 'cognito-user-pool-client':
      return normaliseLogical(tfResolve(values.name), region) || 'client'
    case 'cognito-resource-server':
      return asString(values.identifier) ?? 'resource-server'
    case 'apigateway-authorizer':
      return canonicaliseAuthorizerName(normaliseLogical(tfResolve(values.name), region)) || 'authorizer'
    case 'lambda-function':
      return normaliseLogical(tfResolve(values.function_name), region) || 'function'
    case 'organizations-scp':
      // The SCP is self-keyed by its policy name (AWS permits one policy per name); its Deny document is
      // gate-compared by value below, so two SCPs sharing a name collide on identity rather than clobber.
      return asString(values.name) ?? 'scp'
    default:
      return undefined
  }
}

/** The Terraform attribute carrying a taggable primary's name, demoted to a cosmetic note. */
const PRIMARY_NAME_ATTRIBUTE: Readonly<Record<string, string>> = {
  'iam-role': 'name',
  's3-bucket': 'bucket',
  'cognito-user-pool': 'name',
  'lambda-function': 'function_name',
}

/**
 * A resource's channel-stable identity. A taggable primary is keyed by its author-declared
 * `apiable:logical-id`; an enforced primary ({@link ENFORCED_DECLARED_ID_KINDS}) missing the id takes a
 * per-channel-unique token so the omission is an explicit divergence, never inferred from the name.
 * Every other resource keeps its attribute-derived {@link discriminatorFor}.
 */
const identityFor = (
  kind: string,
  values: Record<string, unknown>,
  region: string | undefined,
  localId: string,
): string | undefined => {
  if (DECLARED_ID_KINDS.has(kind)) {
    const declaredId = declaredLogicalId(values)
    if (declaredId !== undefined) return declaredId
    if (ENFORCED_DECLARED_ID_KINDS.has(kind)) return missingDeclaredId(localId)
  }
  return discriminatorFor(kind, values, region)
}

/**
 * The normalised name of the bucket a bucket-policy secures — the channel-stable discriminator for
 * the policy node and the key its write grant is filed under, mirroring the CloudFormation side. The
 * policy references its bucket by a channel-local address, so the stable identity is the referenced
 * bucket node's discriminator. Absent when the bucket cannot be resolved from the configuration.
 */
const securedBucketName = (bucketNodeRef: string | undefined): string | undefined => {
  if (bucketNodeRef === undefined) return undefined
  const prefix = 's3-bucket:'
  return bucketNodeRef.startsWith(prefix) ? bucketNodeRef.slice(prefix.length) : undefined
}

/**
 * The S3 destination block a firehose delivery stream writes through, over the two Terraform shapes —
 * the legacy `s3_configuration` and the richer `extended_s3_configuration` — so the routing/logging
 * settings read identically to the CloudFormation channels whichever the module declared.
 */
const streamS3Destination = (values: Record<string, unknown>): Record<string, unknown> => {
  const extended = block(values.extended_s3_configuration)
  if (Object.keys(extended).length > 0) return extended
  return block(values.s3_configuration)
}

/**
 * An Organizations SCP statement reduced to one stable string capturing the whole security decision —
 * effect, the sorted action set, the sorted allow-list it denies OUTSIDE of (`NotResource`) or names
 * (`Resource`), and the sorted condition (the operator carve-out). Sorting every axis means a channel's
 * key order never matters, while a narrowed action, a widened allow-list, or a loosened carve-out all
 * change the string and fail the regen-check — the drift the committed fixture could otherwise hide.
 */
const scpStatementValue = (statement: Record<string, unknown>): string => {
  const effect = asString(statement.Effect) ?? 'Allow'
  // Action / NotResource / Resource each render as a string or a list in a policy document; coerce a
  // bare string to a one-element list so both forms compare alike.
  const listOf = (value: unknown): string[] => (typeof value === 'string' ? [value] : asStringArray(value))
  const actions = [...new Set(listOf(statement.Action))].sort()
  const notResource = [...new Set(listOf(statement.NotResource))].sort()
  const resource = [...new Set(listOf(statement.Resource))].sort()
  const condition = scpConditionValue(statement.Condition)
  return JSON.stringify({ effect, actions, notResource, resource, condition })
}

/** A statement's `Condition` reduced to a stable, key-order-independent value (the operator carve-out).
 * Each operand renders as a string or a list; a bare string is coerced to a one-element list. */
const scpConditionValue = (condition: unknown): unknown => {
  if (!isRecord(condition)) return null
  const listOf = (value: unknown): string[] => (typeof value === 'string' ? [value] : asStringArray(value))
  return Object.keys(condition)
    .sort()
    .map((operator) => {
      const operands = asRecord(condition[operator])
      return [operator, Object.keys(operands).sort().map((key) => [key, [...listOf(operands[key])].sort()] as const)] as const
    })
}

const collectValues = (kind: string, values: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {}
  if (kind === 'organizations-scp') {
    // The SCP's Deny document is the entire control; serialise each statement by value so a drifted
    // action set / allow-list / carve-out between main.tf and the committed fixture fails the regen-check.
    const doc = asRecord(parseJson(values.content))
    asArray(doc.Statement).forEach((stmtUnknown, index) => {
      const statement = asRecord(stmtUnknown)
      const sid = asString(statement.Sid) ?? String(index)
      out[`scp-statement:${sid}`] = scpStatementValue(statement)
    })
  }
  if (kind === 'firehose-delivery-stream') {
    // The routing prefixes, compression format, and server-side logging flag as load-bearing value rows,
    // mirroring the CloudFormation side, so a divergent destination routing or a dropped logging block is
    // caught BY VALUE cross-channel. The destination bucket + delivery role are gate-compared elsewhere
    // (the role's S3 grant carries the bucket ARN by value; the parent-anchor carries the role binding).
    const destination = streamS3Destination(values)
    const prefix = asString(destination.prefix)
    if (prefix !== undefined) out['destination-prefix'] = prefix
    const errorPrefix = asString(destination.error_output_prefix)
    if (errorPrefix !== undefined) out['destination-error-prefix'] = errorPrefix
    const compression = asString(destination.compression_format)
    if (compression !== undefined) out['compression-format'] = compression
    const logging = block(destination.cloudwatch_logging_options)
    if (logging.enabled !== undefined) out['cloudwatch-logging-enabled'] = String(logging.enabled)
  }
  if (kind === 'cognito-user-pool') {
    const lambdaConfig = block(values.lambda_config)
    const preTokenConfig = block(lambdaConfig.pre_token_generation_config)
    const explicitVersion = asString(preTokenConfig.lambda_version)
    const legacyAttached = asString(lambdaConfig.pre_token_generation)
    if (explicitVersion !== undefined) out['pretokengen-version'] = explicitVersion
    else if (legacyAttached !== undefined && legacyAttached !== '') out['pretokengen-version'] = 'V1_0'
    const tier = asString(values.user_pool_tier)
    if (tier !== undefined) out['user-pool-tier'] = tier
  }
  if (kind === 'cognito-user-pool-client') {
    const flows = asStringArray(values.allowed_oauth_flows)
    if (flows.length > 0) out['oauth-flows'] = [...flows].sort().join(',')
    const scopes = asStringArray(values.allowed_oauth_scopes)
    if (scopes.length > 0) out['oauth-scopes'] = [...scopes].sort().join(',')
    // generate_secret defaults to false when omitted, so an explicit `false` and an omitted value
    // describe the same client and must read identically rather than as present-vs-absent.
    out['generate-secret'] = String(values.generate_secret ?? false)
  }
  if (kind === 'apigateway-authorizer') {
    const type = asString(values.type)
    if (type !== undefined) out['authorizer-type'] = type
    const apiKeySource = asString(values.api_key_source)
    if (apiKeySource !== undefined) out['authorizer-api-key-source'] = apiKeySource
  }
  if (kind === 'cognito-resource-server') {
    const scopeNames = asArray(values.scope)
      .map((scope) => asString(asRecord(scope).scope_name))
      .filter((name): name is string => name !== undefined)
    out['resource-server-scopes'] = [...new Set(scopeNames)].sort().join(',')
  }
  return out
}

/** The references of one configuration expression. */
const referencesIn = (expression: unknown): string[] => asStringArray(asRecord(expression).references)

/** The variables, locals and module outputs an expression reads, each named once. */
const inputsReadBy = (expression: unknown): string[] => [
  ...new Set(
    referencesIn(expression)
      .filter((reference) => /^(var|local|module)\./.test(reference))
      .map((reference) => reference.split(/[.[]/).slice(0, 2).join('.')),
  ),
]

/** The plan's own inputs: each variable's planned value, and whether the module declares a default for it. */
interface PlanInputs {
  readonly value: (name: string) => unknown
  readonly declaredDefault: (name: string) => unknown
  readonly requiredWithoutDefault: (name: string) => boolean
}

const planInputs = (root: Record<string, unknown>): PlanInputs => {
  const declarations = asRecord(asRecord(asRecord(root.configuration).root_module).variables)
  return {
    value: (name) => asRecord(asRecord(root.variables)[name]).value,
    declaredDefault: (name) => asRecord(declarations[name]).default,
    requiredWithoutDefault: (name) => isRecord(declarations[name]) && !('default' in asRecord(declarations[name])),
  }
}

/** Whether an expression reads exactly the one named variable, and that variable has no default. */
const takenFromNamedInput = (expression: unknown, name: string, inputs: PlanInputs): boolean =>
  inputsReadBy(expression).join() === `var.${name}` && inputs.requiredWithoutDefault(name)

/**
 * An authorizer's identity sources, result lifetime and pool providers, from the values the plan knows.
 * An attribute the configuration sets but the plan does not know is unreadable, never its default. So is
 * a provider list with any entry unknown: the configuration's references do not show what else it holds.
 */
const authorizerRows = (
  values: Record<string, unknown>,
  expressions: Record<string, unknown>,
  readProvider: (arn: string) => string,
): Record<string, string> => {
  const rows: Record<string, string> = {}
  const unread = unreadable('terraform')
  const unknown = (attribute: string): boolean => (values[attribute] ?? undefined) === undefined && expressions[attribute] !== undefined
  const identitySource = asString(values.identity_source)
  if (identitySource !== undefined) rows['authorizer-identity-source'] = identitySourceSet(identitySource)
  else if (unknown('identity_source')) rows['authorizer-identity-source'] = unread
  const ttl = values.authorizer_result_ttl_in_seconds
  if (ttl === undefined || ttl === null) {
    rows['authorizer-result-ttl'] = unknown('authorizer_result_ttl_in_seconds') ? unread : DEFAULT_AUTHORIZER_TTL_SECONDS
  } else rows['authorizer-result-ttl'] = ttlSeconds(ttl) ?? unread
  const planned = asArray(values.provider_arns)
  if (unknown('provider_arns') || planned.some((arn) => typeof arn !== 'string')) rows['authorizer-provider-arns'] = unread
  else if (planned.length > 0 || values.type === 'COGNITO_USER_POOLS') {
    rows['authorizer-provider-arns'] = providerSet(asStringArray(planned).map(readProvider))
  }
  return rows
}

const storeValidationMode = (values: Record<string, unknown>, expressions: Record<string, unknown>): string => {
  const expression = block(expressions.validation_settings).mode
  const mode = asString(block(values.validation_settings).mode)
  if (inputsReadBy(expression).length > 0) return unreadable('terraform')
  if (mode !== undefined) return mode
  return expression === undefined ? MODE_NOT_STATED : unreadable('terraform')
}

/**
 * A decision store's schema as one comparable value. With a launch schema the module must take it from
 * the named variable, which has no default; without one, a schema built from any input is unreadable.
 */
const storeSchema = (
  schema: TfResource | undefined,
  expressions: Record<string, unknown>,
  inputs: PlanInputs,
  launchSchema: string | undefined,
  schemaInput: string,
): { value: string; defect?: string } => {
  const expression = block(expressions.definition).value
  const defect =
    launchSchema !== undefined && !takenFromNamedInput(expression, schemaInput, inputs)
      ? `the decision store schema is not taken from its named launch input var.${schemaInput} with no default`
      : undefined
  if (schema === undefined) return { value: NO_SCHEMA, defect }
  if (launchSchema === undefined && inputsReadBy(expression).length > 0) return { value: unreadable('terraform'), defect }
  return { value: canonicalCedarSchema(block(schema.values.definition).value) ?? unreadable('terraform'), defect }
}

/**
 * Whether the plan shows that a policy's address range came from the named egress variable. A plan keeps
 * one list of references for the whole document and none of its literals, so it shows that only for a
 * document with a single range, which reads the variable, holds its value exactly once, and reads no
 * other variable with the same value. Anything else is not taken from the input.
 */
const rangeShownFromEgressInput = (policy: string, operands: readonly unknown[], policyExpression: unknown, inputs: PlanInputs): boolean => {
  const planned = asString(inputs.value(EGRESS_PIN_VAR_KEY))
  const named = `var.${EGRESS_PIN_VAR_KEY}`
  const read = inputsReadBy(policyExpression)
  return (
    planned !== undefined &&
    operands.length === 1 &&
    operands[0] === planned &&
    policy.split(planned).length === 2 &&
    read.includes(named) &&
    !read.some((other) => other !== named && inputs.value(other.replace(/^var\./, '')) === planned)
  )
}

/** The range one pin operand list applies, and its default: the named egress variable's. */
const egressOperands = (operands: readonly unknown[], inputs: PlanInputs): { resolved: string; default: string } => ({
  resolved: operands.map((operand) => asString(operand) ?? unreadable('terraform')).sort().join(','),
  default: asString(inputs.declaredDefault(EGRESS_PIN_VAR_KEY)) ?? NO_DEFAULT_RANGE,
})

/**
 * A permission statement's text, and its identity: the scope it permits within its store. One whose
 * scope cannot be told keeps a channel-local identity and is a defect, as in CloudFormation.
 */
const policyStatement = (res: TfResource, channel: Channel, storeIdentity: string): { ref: string; text: string; defect?: string } => {
  const statement = asString(block(block(res.values.definition).static).statement)
  const read = statement === undefined ? { canonical: unreadable(channel), scope: undefined } : readCedarStatement(statement)
  const scope = read.scope ?? `{no-scope}:${channel}:${res.address}`
  return {
    ref: nodeRef('verifiedpermissions-policy', `${scope}:in:${storeIdentity}`),
    text: read.canonical,
    ...(read.scope === undefined ? { defect: `the scope of permission statement ${res.address} cannot be told` } : {}),
  }
}

/**
 * An inline policy's grants. A standalone one, on a role the plan does not declare, also compares its
 * address pins by their resolved and default ranges, and takes them from the named egress variable.
 */
const inlinePolicyGrants = (
  policy: unknown,
  standalone: boolean,
  policyExpression: unknown,
  inputs: PlanInputs,
  grantsOf: (document: unknown) => PermissionGrant[],
): { grants: PermissionGrant[]; ranges: EgressRange[]; defects: string[] } => {
  const document = parseJson(policy)
  const separated = standalone ? separateAddressPins(document, EGRESS_RANGE_TOKEN) : { document, pins: [] }
  const grants = grantsOf(separated.document)
  const ranges: EgressRange[] = []
  const defects: string[] = []
  const operands = separated.pins.flatMap((pin) => pin.operands)
  const bound = rangeShownFromEgressInput(asString(policy) ?? '', operands, policyExpression, inputs)
  for (const pin of separated.pins) {
    ranges.push({ pin: egressPinKey(grants[pin.statement], pin.operator), ...egressOperands(pin.operands, inputs) })
    if (!bound) {
      defects.push(`the address range of ${grants[pin.statement].ref} is not taken from the named egress input var.${EGRESS_PIN_VAR_KEY}`)
    }
  }
  return { grants, ranges, defects }
}

/** The types of the resources declared in child modules, with their addresses. */
const childModuleResources = (module: unknown): { address: string; type: string }[] =>
  asArray(asRecord(module).child_modules).flatMap((child) => [
    ...asArray(asRecord(child).resources)
      .map(asRecord)
      .filter((entry) => asString(entry.mode) !== 'data')
      .map((entry) => ({ address: asString(entry.address) ?? '', type: asString(entry.type) ?? '' })),
    ...childModuleResources(child),
  ])

const collectCosmetics = (kind: string, values: Record<string, unknown>): Record<string, string> => {
  const cosmetics: Record<string, string> = {}
  const description = asString(values.description)
  if (description !== undefined) cosmetics[`description:${kind}`] = description
  const runtime = asString(values.runtime)
  if (runtime !== undefined) cosmetics[`runtime:${kind}`] = runtime
  return cosmetics
}

const collectSecrets = (values: Record<string, unknown>): SecretRef[] => {
  const variables = asRecord(block(values.environment).variables)
  return Object.entries(variables)
    .filter(([key]) => SECRET_KEY.test(key))
    .map(([key, value]) => ({
      ref: `secret:${key.toLowerCase()}`,
      wired: value !== undefined && value !== null && value !== '',
    }))
}

const oauthFrom = (values: Record<string, unknown>, discovery?: OidcDiscovery): OAuthConfig | undefined => {
  const flows = asStringArray(values.allowed_oauth_flows)
  const scopes = asStringArray(values.allowed_oauth_scopes)
  if (flows.length === 0 && scopes.length === 0) return undefined
  return { flows: [...flows].sort(), scopes: [...scopes].sort(), ...(discovery !== undefined ? { discovery } : {}) }
}

const lambdaPermissionGrant = (values: Record<string, unknown>, region: string | undefined): PermissionGrant => {
  const principal = normaliseLogical(tfResolve(values.principal), region)
  const rawSource = asScalarString(values.source_arn)
  const sourceArn = rawSource === undefined || rawSource === '' ? undefined : normaliseLogical(rawSource, region)
  return {
    ref: `grant:invoke:${principal}`,
    effect: 'Allow',
    actions: [asString(values.action) ?? 'lambda:InvokeFunction'],
    resources: [],
    principal,
    ...(sourceArn !== undefined ? { sourceArn } : {}),
  }
}

/**
 * The write grants a bucket-policy confers, keyed per secured bucket — the Terraform counterpart of
 * the CloudFormation reducer's bucket-policy grants. The `policy` is a `jsonencode`d `{ Statement: [] }`
 * document, so the shared {@link grantsFromPolicyDocument} extracts each statement's principals BY
 * VALUE; only the ref is re-filed under the bucket-policy key so the cross-account write grant
 * compares as a multiset and a widened principal diverges instead of collapsing.
 */
const bucketPolicyGrants = (
  policy: unknown,
  region: string | undefined,
  bucketName: string | undefined,
  canonicaliseResource: (resource: string) => string,
): PermissionGrant[] => {
  const ref = `grant:bucket-policy:${bucketName ?? 'bucket'}`
  return grantsFromPolicyDocument(parseJson(policy), tfResolve, region, 'inline', canonicaliseResource).map((grant) => ({ ...grant, ref }))
}

/** The resource address a Terraform reference points at, e.g. `aws_iam_role.this.arn` → `aws_iam_role.this`. */
const referencedAddress = (reference: string, addresses: ReadonlySet<string>): { address: string; attr: string } | undefined => {
  const parts = reference.split('.')
  for (let take = parts.length; take >= 2; take -= 1) {
    const address = parts.slice(0, take).join('.')
    if (addresses.has(address)) return { address, attr: parts.slice(take).join('.') || 'ref' }
  }
  return undefined
}

const referencesOf = (expression: unknown, addresses: ReadonlySet<string>): { address: string; attr: string }[] => {
  // A reference list names both `<addr>.<attr>` and the bare `<addr>`, in no guaranteed order; keep
  // one edge per address, preferring the named attribute over the bare `ref` so the edge attribute
  // does not flip with the array order. Among named attributes the longest (most specific) wins.
  const attrByAddress = new Map<string, string>()
  const order: string[] = []
  for (const reference of asStringArray(asRecord(expression).references)) {
    const hit = referencedAddress(reference, addresses)
    if (hit === undefined) continue
    const current = attrByAddress.get(hit.address)
    if (current === undefined) {
      order.push(hit.address)
      attrByAddress.set(hit.address, hit.attr)
      continue
    }
    if (current === 'ref' && hit.attr !== 'ref') attrByAddress.set(hit.address, hit.attr)
    else if (hit.attr !== 'ref' && current !== 'ref' && hit.attr.length > current.length) attrByAddress.set(hit.address, hit.attr)
  }
  return order.map((address) => ({ address, attr: attrByAddress.get(address) ?? 'ref' }))
}

/**
 * Reduce parsed `terraform show -json` output into a {@link ChannelModel}. `deployAccount` is the
 * account a credentialed plan resolved `data.aws_caller_identity` into; supplied so the incidental
 * deploying account drops out of the bucket-policy by-value write-grant, matching the published CFN
 * channel where the deploying account is the digit-less `AWS::AccountId` token. `options` carries the
 * run's launch values. A schema resource is read as its decision store's schema, not as a node.
 */
export const reduceTerraformShowJson = (
  plan: unknown,
  channel: Channel = 'terraform',
  region?: string,
  deployAccount?: string,
  options: ReduceOptions = {},
): ChannelModel => {
  const root = asRecord(plan)
  const plannedResources = asArray(asRecord(asRecord(root.planned_values).root_module).resources)
  const wellFormed = isRecord(plan) && isRecord(root.planned_values) && plannedResources.length > 0

  // The concrete value of the deploy-time tenant input (`var.name`), read from the plan's top-level
  // `variables` block — the deploy input itself, the trustworthy anchor a hosted-UI domain is checked
  // against (a resource attribute carrying it could be desynced by the author; the deploy input cannot be).
  const tenantInput = asString(asRecord(asRecord(root.variables)[TENANT_NAME_VAR_KEY]).value)
  // The planned value of `var.external_id`, read from the same block for the same reason. It stands for
  // the required input only while it is not blank and the configuration gives the variable no default,
  // as the CloudFormation parameter does only while it has none.
  const externalIdInput = asString(asRecord(asRecord(root.variables)[EXTERNAL_ID_VAR_KEY]).value)
  const externalIdDeclaration = asRecord(asRecord(asRecord(asRecord(root.configuration).root_module).variables)[EXTERNAL_ID_VAR_KEY])
  const requiredExternalId =
    externalIdInput !== undefined && externalIdInput !== '' && !('default' in externalIdDeclaration) ? externalIdInput : undefined
  // The planned `var.user_pool_id`, on the same terms: a required, non-blank input. Where a policy or a
  // name takes it from the variable, its normalised value reduces to the shared token.
  const userPoolIdInput = asString(asRecord(asRecord(root.variables)[USER_POOL_ID_VAR_KEY]).value)
  const userPoolIdDeclaration = asRecord(asRecord(asRecord(asRecord(root.configuration).root_module).variables)[USER_POOL_ID_VAR_KEY])
  const requiredUserPoolId =
    userPoolIdInput !== undefined && userPoolIdInput !== '' && !('default' in userPoolIdDeclaration)
      ? normaliseLogical(userPoolIdInput, region)
      : undefined
  const tokeniseUserPoolId = (value: string): string =>
    requiredUserPoolId === undefined ? value : value.split(requiredUserPoolId).join(USER_POOL_ID_TOKEN)

  const declared: TfResource[] = plannedResources
    .map((entry) => asRecord(entry))
    .filter((entry) => asString(entry.address) !== undefined && asString(entry.type) !== undefined)
    // An AWS-managed-policy attachment carries no custom security grant and no load-bearing value the
    // gate compares; the CloudFormation channel expresses the same attachment as a role `ManagedPolicyArns`
    // entry, which the CFN reducer models as no node/grant/value. So drop it here too — modelling it on
    // only the Terraform side would be a phantom graph divergence on equivalent infrastructure.
    .filter((entry) => asString(entry.type) !== 'aws_iam_role_policy_attachment')
    // Terraform-only plumbing provisions nothing in AWS, so the CloudFormation channel has no counterpart:
    // a data source (a read, e.g. data.aws_caller_identity) and a terraform_data helper (e.g. the
    // log_source_mode replace trigger). A real plan lists both; modelling them would fail every fresh plan
    // against a template that, correctly, has neither. What they feed into real resources is still compared.
    .filter((entry) => asString(entry.mode) !== 'data' && asString(entry.type) !== 'terraform_data')
    .map((entry) => ({
      address: asString(entry.address) ?? '',
      type: asString(entry.type) ?? '',
      values: asRecord(entry.values),
    }))

  const inputs = planInputs(root)
  const expressionsByAddress = new Map(
    asArray(asRecord(asRecord(root.configuration).root_module).resources)
      .map(asRecord)
      .map((record) => [asString(record.address) ?? '', record] as const),
  )
  // A `for_each` or `count` instance is planned under an indexed address and configured under the bare one.
  const configurationOf = (address: string): Record<string, unknown> => expressionsByAddress.get(address.replace(/\[.*\]$/, '')) ?? {}
  const expressionsOf = (address: string): Record<string, unknown> => asRecord(configurationOf(address).expressions)
  // The store a policy or schema belongs to: the one its expression is a plain reference to, naming the
  // store or its id and nothing else, unless the plan knows a store id that is not that store's own.
  const storeOf = (res: TfResource): string | undefined => {
    const references = referencesIn(expressionsOf(res.address).policy_store_id)
    const store = declared.find(
      (candidate) =>
        candidate.type === 'aws_verifiedpermissions_policy_store' &&
        references.length > 0 &&
        references.every((reference) => reference === candidate.address || reference === `${candidate.address}.id`),
    )
    const known = asString(res.values.policy_store_id)
    return known === undefined || known === asString(store?.values.id) ? store?.address : undefined
  }

  // A schema is part of its store, as it is a property of the store in CloudFormation. One that names
  // no store of this plan stays a resource of its own, which the gate cannot compare.
  const schemaByStore = new Map<string, TfResource>()
  const extraSchemaStores: string[] = []
  const resources = declared.filter((res) => {
    const store = res.type === 'aws_verifiedpermissions_schema' ? storeOf(res) : undefined
    if (store === undefined) return true
    if (schemaByStore.has(store)) extraSchemaStores.push(store)
    schemaByStore.set(store, res)
    return false
  })

  const addresses = new Set(resources.map((r) => r.address))
  const refToNode = new Map<string, string>()
  const kindByAddress = new Map<string, string>()
  for (const res of resources) {
    const kind = canonicalTfKind(res.type)
    kindByAddress.set(res.address, kind)
    refToNode.set(res.address, nodeRef(kind, identityFor(kind, res.values, region, res.address)))
  }

  // A plan leaves a computed user_pool_id unknown in planned_values, so the cognito reference graph
  // (and the pool a client's discovery document is derived from) is read from the configuration's
  // reference expressions, the same source the role/function edges already come from.
  const configResources = asArray(asRecord(asRecord(root.configuration).root_module).resources)
  const poolRefByClientAddress = new Map<string, string>()
  const poolRefByResourceServerAddress = new Map<string, string>()
  const domainPrefixByPoolRef = new Map<string, string>()
  // The parent each attached resource is anchored to, read from the configuration's reference
  // expressions (the parent id is computed and absent from planned_values), so the attached node and
  // its grant carry the parent's channel-stable declared identity, never a generated name of their own.
  const securedBucketByPolicyAddress = new Map<string, string>()
  const roleRefByPolicyAddress = new Map<string, string>()
  const functionRefByPermissionAddress = new Map<string, string>()
  const poolRefByDomainAddress = new Map<string, string>()
  const roleRefByStreamAddress = new Map<string, string>()
  // Stream addresses whose destination bucket_arn is bound to the conventional deploy-time
  // var.logs_bucket_arn (read from configuration references, since planned_values resolves the var to
  // its concrete literal and hides the binding) — the witness that the stream's resolved destination
  // literal IS the deploy-time logs-bucket parameter and so reduces to the shared parameter token.
  const streamDestinationBoundToParam = new Set<string>()
  // Roles whose trust references var.external_id: the witness that the planned ID IS that input.
  const trustBoundToExternalIdVar = new Set<string>()
  // Policies and roles whose policy or name references var.user_pool_id: the witness that the planned pool id IS that input.
  const boundToUserPoolIdVar = new Set<string>()
  for (const entry of configResources) {
    const record = asRecord(entry)
    const address = asString(record.address)
    if (address === undefined || !addresses.has(address)) continue
    const kind = kindByAddress.get(address)
    const expressions = asRecord(record.expressions)
    if (kind === 'iam-role' && asStringArray(asRecord(expressions.assume_role_policy).references).includes(EXTERNAL_ID_VAR_REFERENCE)) {
      trustBoundToExternalIdVar.add(address)
    }
    const userPoolIdBinding = kind === 'iam-inline-policy' ? expressions.policy : kind === 'iam-role' ? expressions.name : undefined
    if (asStringArray(asRecord(userPoolIdBinding).references).includes(USER_POOL_ID_VAR_REFERENCE)) {
      boundToUserPoolIdVar.add(address)
    }
    if (kind === 'cognito-user-pool-client') {
      const poolTarget = referencesOf(expressions.user_pool_id, addresses)[0]
      if (poolTarget !== undefined) poolRefByClientAddress.set(address, refToNode.get(poolTarget.address) ?? poolTarget.address)
    }
    if (kind === 'cognito-resource-server') {
      const poolTarget = referencesOf(expressions.user_pool_id, addresses)[0]
      if (poolTarget !== undefined) poolRefByResourceServerAddress.set(address, refToNode.get(poolTarget.address) ?? poolTarget.address)
    }
    if (kind === 'cognito-user-pool-domain') {
      const poolTarget = referencesOf(expressions.user_pool_id, addresses)[0]
      const domainResource = resources.find((candidate) => candidate.address === address)
      const domainLiteral = domainResource !== undefined ? asString(domainResource.values.domain) : undefined
      const domain = domainLiteral !== undefined ? canonicaliseHostedDomain(hostedDomainWitness(domainLiteral, expressions.domain, tenantInput)) : undefined
      if (poolTarget !== undefined) {
        const poolRef = refToNode.get(poolTarget.address) ?? poolTarget.address
        poolRefByDomainAddress.set(address, poolRef)
        if (domain !== undefined) domainPrefixByPoolRef.set(poolRef, domain)
      }
    }
    if (kind === 'iam-inline-policy') {
      const roleTarget = referencesOf(expressions.role, addresses)[0]
      if (roleTarget !== undefined) roleRefByPolicyAddress.set(address, refToNode.get(roleTarget.address) ?? roleTarget.address)
    }
    if (kind === 'lambda-permission') {
      const fnTarget = referencesOf(expressions.function_name, addresses)[0]
      if (fnTarget !== undefined) functionRefByPermissionAddress.set(address, refToNode.get(fnTarget.address) ?? fnTarget.address)
    }
    if (kind === 's3-bucket-policy') {
      const bucketTarget = referencesOf(expressions.bucket, addresses)[0]
      if (bucketTarget !== undefined) securedBucketByPolicyAddress.set(address, refToNode.get(bucketTarget.address) ?? bucketTarget.address)
    }
    if (kind === 'firehose-delivery-stream') {
      // The delivery role the stream assumes, read from the destination block's role_arn reference (the
      // role id is computed and absent from planned_values), so the stream anchors to the role's
      // channel-stable declared identity — the Terraform counterpart of the CloudFormation RoleARN anchor.
      const destination = block(expressions.extended_s3_configuration ?? expressions.s3_configuration)
      const roleTarget = referencesOf(destination.role_arn, addresses)[0]
      if (roleTarget !== undefined) roleRefByStreamAddress.set(address, refToNode.get(roleTarget.address) ?? roleTarget.address)
      // The destination bucket_arn references the conventional deploy-time variable: the stream's resolved
      // destination literal is the logs-bucket parameter, so its grant reduces to the shared parameter token.
      if (asStringArray(asRecord(destination.bucket_arn).references).includes(LOGS_BUCKET_VAR_REFERENCE)) {
        streamDestinationBoundToParam.add(address)
      }
    }
  }
  // The pool disc a literal-bound resource-server anchored to, so its bound-to-pool edge can be emitted
  // to the same pool node a referenced binding resolves to (a literal binding carries no reference).
  const literalPoolDiscByResourceServer = new Map<string, string>()
  // Re-key each attached resource by its parent + a per-parent local key (the policy's/permission's
  // own address is not channel-stable), so two of one kind under one parent stay distinct.
  for (const res of resources) {
    const kind = kindByAddress.get(res.address)
    if (kind === 's3-bucket-policy') {
      refToNode.set(res.address, nodeRef('s3-bucket-policy', securedBucketName(securedBucketByPolicyAddress.get(res.address))))
    }
    // Anchor the delivery stream to its delivery role's channel-stable identity (mirrors the bucket-policy
    // re-keying and the CloudFormation side), so the usage-log and api-key-token streams stay distinct refs.
    if (kind === 'firehose-delivery-stream') {
      const roleRef = roleRefByStreamAddress.get(res.address)
      refToNode.set(res.address, nodeRef('firehose-delivery-stream', roleRef !== undefined ? `of-role:${discriminatorOf(roleRef)}` : undefined))
    }
    if (kind === 'iam-inline-policy') {
      const roleRef = roleRefByPolicyAddress.get(res.address)
      if (roleRef !== undefined) {
        refToNode.set(res.address, nodeRef('iam-inline-policy', `policy-of:${discriminatorOf(roleRef)}:${inlinePolicyServices(res.values)}`))
      }
    }
    if (kind === 'lambda-permission') {
      const principal = normaliseLogical(tfResolve(res.values.principal), region)
      const fnRef = functionRefByPermissionAddress.get(res.address)
      const fnKey = fnRef !== undefined ? discriminatorOf(fnRef) : normaliseLogical(tfResolve(res.values.function_name), region)
      refToNode.set(res.address, nodeRef('lambda-permission', `invoke-on:${fnKey}:${principal}`))
    }
    if (kind === 'cognito-user-pool-domain') {
      const poolRef = poolRefByDomainAddress.get(res.address)
      if (poolRef !== undefined) refToNode.set(res.address, nodeRef('cognito-user-pool-domain', `of-pool:${discriminatorOf(poolRef)}`))
    }
    // Anchor the resource-server to its bound pool's channel-stable identity plus its Identifier, so two
    // pools each exposing an `apiable` resource-server stay distinct refs (mirrors the CloudFormation side).
    if (kind === 'cognito-resource-server') {
      const poolRef = poolRefByResourceServerAddress.get(res.address)
      const identifier = asString(res.values.identifier) ?? 'resource-server'
      // Anchor to the bound pool's channel-stable identity. A reference resolves to the pool node's
      // discriminator; a binding that inlines a literal pool id (no reference to resolve) anchors to
      // that normalised literal, so a literal-bound and a reference-bound resource-server on the same
      // pool resolve to the same ref rather than the literal one falling back to a bare ref.
      const poolDisc =
        poolRef !== undefined ? discriminatorOf(poolRef) : normaliseLogical(tfResolve(res.values.user_pool_id), region) || undefined
      if (poolDisc !== undefined) {
        refToNode.set(res.address, nodeRef('cognito-resource-server', `of-pool:${poolDisc}:${identifier}`))
        // A literal-bound resource-server has no reference to build its bound-to-pool edge from, so file
        // the anchored pool disc to emit that edge to the same pool node a referenced binding resolves to.
        if (poolRef === undefined) literalPoolDiscByResourceServer.set(res.address, poolDisc)
      }
    }
  }

  const defects: string[] = []
  const statementByAddress = new Map<string, string>()
  // A permission statement is keyed by the scope it permits within its store, as in CloudFormation.
  for (const res of resources) {
    if (kindByAddress.get(res.address) !== 'verifiedpermissions-policy') continue
    const storeAddress = storeOf(res)
    const storeIdentity =
      storeAddress !== undefined
        ? discriminatorOf(refToNode.get(storeAddress) ?? storeAddress)
        : `literal:${tfResolve(res.values.policy_store_id)}`
    const statement = policyStatement(res, channel, storeIdentity)
    refToNode.set(res.address, statement.ref)
    statementByAddress.set(res.address, statement.text)
    if (statement.defect !== undefined) defects.push(statement.defect)
    const configuration = configurationOf(res.address)
    const loop = configuration.for_each_expression ?? configuration.count_expression
    const scopesInput = options.mappingInput ?? SCOPE_LIST_VAR_KEY
    if (options.launch?.scopes !== undefined && !takenFromNamedInput(loop, scopesInput, inputs)) {
      defects.push(
        `permission statement ${statement.ref} is not made by a loop over the named launch input var.${scopesInput} with no default`,
      )
    }
  }

  // The within-channel identity collisions among value-bearing kinds: two distinct resources that
  // resolved to one node ref clobber each other's load-bearing value row, so the gate must fail on the
  // collision itself rather than silently certify the surviving (last-written) value as parity.
  const identityCollisions = [
    ...identityCollisionsOf(
      resources
        .filter((res) => VALUE_BEARING_KINDS.has(kindByAddress.get(res.address) ?? ''))
        .map((res) => refToNode.get(res.address) ?? ''),
    ),
    ...extraSchemaStores.map((store) => `${refToNode.get(store)} (more than one schema)`),
  ]

  // A grant resource that is one of this plan's S3 bucket ARNs reduces to that bucket's channel-stable
  // node ref (keeping any trailing object path), so a self-referential bucket ARN reconciles with the
  // CloudFormation `Fn::GetAtt` form instead of comparing a resolved literal against a logical id.
  const arnToNode = new Map<string, string>()
  for (const res of resources) {
    if (kindByAddress.get(res.address) === 's3-bucket') {
      const bucketName = normaliseLogical(tfResolve(res.values.bucket), region)
      if (bucketName !== '') arnToNode.set(`arn:aws:s3:::${bucketName}`, refToNode.get(res.address) ?? res.address)
    }
    // A grant on the firehose log group names it by its computed `arn:aws:logs:…:log-group:<name>:*`,
    // while the CloudFormation channel canonicalises the same grant to the log-group node ref via its
    // Fn::GetAtt. Map this plan's log-group ARN (rebuilt from its name) to the same node ref so the
    // delivery role's logs:PutLogEvents grant reconciles cross-channel instead of comparing a resolved
    // literal against a logical ref.
    //
    // CloudFormation's Arn attribute of a log group already ends in `:*` (every stream in the group);
    // the provider's `aws_cloudwatch_log_group.arn` does not. So `<group arn>:*` is the exact Terraform
    // spelling of the CloudFormation grant and maps to the same node. The bare group ARN also maps there
    // (KNOWN GAP: it matches no log stream, so logs:PutLogEvents on it grants nothing, but the published
    // stream modules carry it and their frozen parity rows assert parity; telling the two apart is a
    // pending decision, see the 024-3-6 Copilot triage).
    // A grant on a decision store names its computed ARN, the CloudFormation channel's `GetAtt` of it.
    if (kindByAddress.get(res.address) === 'verifiedpermissions-policy-store') {
      const storeArn = normaliseLogical(tfResolve(res.values.arn), region)
      if (storeArn !== '') arnToNode.set(storeArn, refToNode.get(res.address) ?? res.address)
    }
    if (kindByAddress.get(res.address) === 'logs-log-group') {
      const logGroupName = normaliseLogical(tfResolve(res.values.name), region)
      if (logGroupName !== '') {
        const groupArn = `arn:aws:logs:${REGION_TOKEN}:${ACCOUNT_TOKEN}:log-group:${logGroupName}`
        arnToNode.set(`${groupArn}:*`, refToNode.get(res.address) ?? res.address)
        arnToNode.set(groupArn, refToNode.get(res.address) ?? res.address)
      }
    }
  }
  // The concrete destination literal of each stream whose bucket_arn is bound to the conventional
  // deploy-time var.logs_bucket_arn — the Terraform spelling of the same input the published CloudFormation
  // channel carries as `@ref:LogsBucketArn`; both reduce to the shared {logs-bucket-param} token so the
  // delivery role's S3 grant on the conventional bucket reconciles cross-channel. A stream pointed at a
  // hardcoded literal with no var binding, or bound to a different-named variable, contributes nothing —
  // its grant keeps that literal and diverges from the parameter token (the re-pointed-destination attack).
  const paramDestinations = new Set<string>()
  for (const res of resources) {
    if (kindByAddress.get(res.address) !== 'firehose-delivery-stream') continue
    if (!streamDestinationBoundToParam.has(res.address)) continue
    const bucketArn = normaliseLogical(tfResolve(streamS3Destination(res.values).bucket_arn), region)
    if (bucketArn !== '') paramDestinations.add(bucketArn)
  }
  const canonicaliseResource = (resource: string): string => {
    for (const [arn, node] of arnToNode) {
      if (resource === arn) return node
      if (resource.startsWith(`${arn}:`)) return `${node}${resource.slice(arn.length)}`
      if (resource.startsWith(`${arn}/`)) return `${node}${resource.slice(arn.length)}`
    }
    return canonicaliseLogsBucketParam(resource, paramDestinations)
  }

  const nodes: ResourceNode[] = []
  const edges: ResourceEdge[] = []
  let values: Record<string, string> = {}
  let cosmetics: Record<string, string> = {}
  const grants: PermissionGrant[] = []
  const secrets: SecretRef[] = []
  const egress: EgressRange[] = []
  const poolArn = (arn: string): string => {
    // The planned pool id reads as the token only where the authorizer takes it from the required variable.
    const raw = asString(userPoolIdInput)
    const tokenised = raw !== undefined && requiredUserPoolId !== undefined ? arn.split(raw).join(USER_POOL_ID_TOKEN) : arn
    return deployedPoolArn(tokenised, region, deployAccount)
  }
  const poolNodeByArn = new Map(
    resources
      .filter((res) => kindByAddress.get(res.address) === 'cognito-user-pool' && asString(res.values.arn) !== undefined)
      .map((res) => [asString(res.values.arn) as string, refToNode.get(res.address) ?? res.address]),
  )
  let oauth: OAuthConfig | undefined
  const oauthByClient: Record<string, OAuthConfig> = {}

  for (const res of resources) {
    const kind = kindByAddress.get(res.address) ?? res.type
    const ref = refToNode.get(res.address) ?? kind
    nodes.push({ ref, kind })
    // A taggable primary's name is identity-free under the declared id, so it is a cosmetic note,
    // keyed per node so two resources never collapse onto one name and a tenant/region difference warns.
    const nameAttribute = PRIMARY_NAME_ATTRIBUTE[kind]
    if (nameAttribute !== undefined) {
      const resolvedName = normaliseLogical(tfResolve(res.values[nameAttribute]), region)
      const name = boundToUserPoolIdVar.has(res.address) ? tokeniseUserPoolId(resolvedName) : resolvedName
      if (name !== '') cosmetics[`name:${ref}`] = name
    }
    values = { ...values, ...namespaceByRef(collectValues(kind, res.values), ref) }
    cosmetics = { ...cosmetics, ...collectCosmetics(kind, res.values) }
    secrets.push(...collectSecrets(res.values))
    if (kind === 'apigateway-authorizer') {
      const expressions = expressionsOf(res.address)
      const bound = inputsReadBy(expressions.provider_arns).join() === USER_POOL_ID_VAR_REFERENCE
      // A known ARN that is a pool of this plan reads as that pool's node, as a `GetAtt` of it does.
      const readProvider = (arn: string): string =>
        poolNodeByArn.get(arn) ?? (bound ? poolArn(arn) : deployedPoolArn(arn, region, deployAccount))
      values = { ...values, ...namespaceByRef(authorizerRows(res.values, expressions, readProvider), ref) }
    }
    if (kind === 'verifiedpermissions-policy-store') {
      const attached = schemaByStore.get(res.address)
      const schemaExpressions = attached === undefined ? {} : expressionsOf(attached.address)
      const schemaInput = options.mappingInput ?? CEDAR_SCHEMA_VAR_KEY
      const schema = storeSchema(attached, schemaExpressions, inputs, options.launch?.schema, schemaInput)
      values[`policy-store-validation-mode:${ref}`] = storeValidationMode(res.values, expressionsOf(res.address))
      values[`policy-store-schema:${ref}`] = schema.value
      if (schema.defect !== undefined) defects.push(schema.defect)
    }
    if (kind === 'verifiedpermissions-policy') {
      values[`policy-statement:${ref}`] = statementByAddress.get(res.address) ?? unreadable(channel)
    }
    if (kind === 'iam-role') {
      const assumePolicy = parseJson(res.values.assume_role_policy)
      // A trust condition operand equal to the planned var.external_id, on a trust that references that
      // variable, reduces to the shared token. Any other literal — a hardcoded ID, or the planned ID on
      // a trust that never references the variable — keeps its identity and diverges.
      const resolveTrustConditionOperand =
        requiredExternalId !== undefined && trustBoundToExternalIdVar.has(res.address)
          ? (operand: unknown): string => (operand === requiredExternalId ? EXTERNAL_ID_TOKEN : tfResolve(operand))
          : tfResolve
      // File each trust grant under the role's own node ref, mirroring the CloudFormation side, so two
      // roles' trusts never pool into one multiset where a cross-role swap nets out.
      grants.push(
        ...grantsFromPolicyDocument(assumePolicy, tfResolve, region, 'trust', canonicaliseResource, resolveTrustConditionOperand).map(
          (grant) => ({ ...grant, ref: `${grant.ref}:${ref}` }),
        ),
      )
      const trustAccount = trustedAccountsOf(assumePolicy, tfResolve)
      if (trustAccount !== undefined) values[`role-trust-account:${ref}`] = trustAccount
    }
    if (kind === 'iam-inline-policy') {
      // File each inline-policy grant under the policy's own node ref, mirroring the CloudFormation side,
      // so two roles' policies covering one service set never pool into a shared multiset where a
      // cross-owner loosen/tighten swap nets out. The policy node ref embeds its owning role.
      const canonicalisePolicyResource = boundToUserPoolIdVar.has(res.address)
        ? (resource: string): string => canonicaliseResource(tokeniseUserPoolId(resource))
        : canonicaliseResource
      const standalone = !roleRefByPolicyAddress.has(res.address)
      const policy = inlinePolicyGrants(res.values.policy, standalone, expressionsOf(res.address).policy, inputs, (document) =>
        grantsFromPolicyDocument(document, tfResolve, region, 'inline', canonicalisePolicyResource).map((grant) => ({
          ...grant,
          ref: `${grant.ref}:${ref}`,
        })),
      )
      grants.push(...policy.grants)
      egress.push(...policy.ranges)
      defects.push(...policy.defects)
    }
    if (kind === 's3-bucket-policy') {
      grants.push(...bucketPolicyGrants(res.values.policy, region, securedBucketName(securedBucketByPolicyAddress.get(res.address)), canonicaliseResource))
      // The cross-account write grant by value (deploying account dropped); always emitted ({none} = no external writer).
      values[`bucket-policy-write-accounts:${ref}`] = grantedAccountsValue(resolvedPrincipalsOf(parseJson(res.values.policy), tfResolve), deployAccount)
    }
    if (kind === 'lambda-permission') {
      // File the invoke grant under the permission's own node ref, mirroring the CloudFormation side, so
      // two functions invoked by one principal never pool where a cross-owner swap nets out. The
      // permission node ref embeds its owning function.
      const invokeGrant = lambdaPermissionGrant(res.values, region)
      grants.push({ ...invokeGrant, ref: `${invokeGrant.ref}:${ref}` })
    }
    if (kind === 'cognito-user-pool') {
      // The pool's discovery endpoints as load-bearing value rows, so a divergent issuer or sign-in/token
      // host is caught cross-channel by the value comparison, not merely checked per channel for conformance.
      values = { ...values, ...discoveryValueRows(ref, region, domainPrefixByPoolRef.get(ref)) }
    }
    if (kind === 'cognito-user-pool-client') {
      const poolRef = poolRefByClientAddress.get(res.address)
      const poolName = poolRef !== undefined ? poolNameFromRef(poolRef) : 'pool'
      const clientOauth = oauthFrom(res.values, cognitoDiscovery(poolName, region, poolRef !== undefined ? domainPrefixByPoolRef.get(poolRef) : undefined))
      if (clientOauth !== undefined) {
        // Key by the channel-local address, not the de-duplicating node ref: two same-named or nameless
        // clients share a ref, so ref-keying would drop one client's conformance check.
        oauthByClient[res.address] = clientOauth
        oauth = clientOauth
      }
    }
  }

  // Edges + output nodes come from the configuration's reference expressions.
  for (const entry of configResources) {
    const record = asRecord(entry)
    const address = asString(record.address)
    if (address === undefined || !addresses.has(address)) continue
    const kind = canonicalTfKind(asString(record.type) ?? '')
    const expressions = asRecord(record.expressions)
    const from = refToNode.get(address) ?? address
    // A policy is `attached-to-role` and a permission `invokes` its function, matching the relation the
    // CloudFormation reducer emits, so a lambda-permission's invoke edge reconciles cross-channel instead
    // of false-diverging on the relation string (CFN `invokes` vs a generic `depends-on`). A lambda
    // function's own `role` attribute is NOT an edge — the CloudFormation channel models no function→role
    // edge from its `Role`, so emitting one only on the Terraform side is a phantom graph divergence; the
    // function's execution role is gate-compared by its own node, trust grant, and inline-policy grants.
    if (kind === 'iam-inline-policy' || kind === 'lambda-permission') {
      const relation = kind === 'iam-inline-policy' ? 'attached-to-role' : 'invokes'
      for (const target of referencesOf(expressions.role ?? expressions.function_name, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation })
      }
    }
    // The cognito reference edges: a client/resource-server→pool, a pool→pre-token function, and an
    // authorizer→rest-api/pool binding, so a resource bound to a different (or no) pool diverges.
    if (kind === 'cognito-user-pool-client' || kind === 'cognito-resource-server') {
      for (const target of referencesOf(expressions.user_pool_id, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'bound-to-pool' })
      }
    }
    if (kind === 'cognito-user-pool') {
      const lambdaConfig = block(expressions.lambda_config)
      // The legacy `pre_token_generation` carries the function reference directly; the versioned
      // `pre_token_generation_config` nests it under `lambda_arn` (itself a single-element block).
      const preTokenRef = lambdaConfig.pre_token_generation ?? block(lambdaConfig.pre_token_generation_config).lambda_arn
      for (const target of referencesOf(preTokenRef, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'pre-token-generation' })
      }
    }
    if (kind === 'apigateway-authorizer') {
      for (const target of referencesOf(expressions.rest_api_id, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'authorizes-api' })
      }
      for (const target of referencesOf(expressions.provider_arns, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'bound-to-pool' })
      }
    }
    if (kind === 's3-bucket-policy') {
      for (const target of referencesOf(expressions.bucket, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'secures-bucket' })
      }
    }
    if (kind === 'firehose-delivery-stream') {
      // The stream→delivery-role binding as a graph edge (matching the CloudFormation relation), so a
      // stream rebound to a different role diverges on the graph tier alongside the identity anchor.
      for (const target of referencesOf(block(expressions.extended_s3_configuration).role_arn, addresses)) {
        edges.push({ from, to: refToNode.get(target.address) ?? target.address, relation: 'delivers-via' })
      }
    }
  }

  // A literal-bound resource-server has no configuration reference, so its bound-to-pool edge is emitted
  // from the anchored pool disc to the same pool node a referenced binding resolves to (parity with CFN).
  for (const [address, poolDisc] of literalPoolDiscByResourceServer) {
    edges.push({ from: refToNode.get(address) ?? address, to: nodeRef('cognito-user-pool', poolDisc), relation: 'bound-to-pool' })
  }

  // Pooled per pin, not keyed per resource, so two policies never overwrite each other's range.
  Object.assign(values, egressRows(egress))

  // A child module's resources are not reduced; each is its own node, so it never passes unseen.
  for (const child of childModuleResources(asRecord(root.planned_values).root_module)) {
    nodes.push({ ref: nodeRef('child-module', child.address), kind: canonicalTfKind(child.type) })
  }

  const configOutputs = asRecord(asRecord(asRecord(root.configuration).root_module).outputs)
  for (const [, spec] of Object.entries(configOutputs)) {
    const target = referencesOf(asRecord(spec).expression, addresses)[0]
    if (target === undefined) continue
    const targetKind = kindByAddress.get(target.address) ?? 'resource'
    const attr = canonicalOutputAttr(targetKind, target.attr)
    const outputRef = nodeRef('output', `${targetKind}.${attr}`)
    nodes.push({ ref: outputRef, kind: 'output' })
    edges.push({ from: outputRef, to: refToNode.get(target.address) ?? target.address, relation: `exports:${attr}` })
  }

  // The REST API id reads as its token only where the module takes it from the required variable.
  const restApiId =
    options.restApiId !== undefined && inputs.value(REST_API_ID_VAR_KEY) === options.restApiId && inputs.requiredWithoutDefault(REST_API_ID_VAR_KEY)
      ? options.restApiId
      : undefined
  const authorizerIds = resources
    .filter((res) => kindByAddress.get(res.address) === 'apigateway-authorizer')
    .flatMap((res) => asString(res.values.id) ?? [])

  return {
    channel,
    wellFormed,
    graph: { nodes, edges },
    values,
    grants: grants.map((grant) => canonicaliseRestApiGrant(grant, restApiId, authorizerIds)),
    secrets,
    oauth,
    ...(Object.keys(oauthByClient).length > 0 ? { oauthByClient } : {}),
    cosmetics,
    ...(identityCollisions.length > 0 ? { identityCollisions } : {}),
    ...(defects.length > 0 ? { defects } : {}),
  }
}

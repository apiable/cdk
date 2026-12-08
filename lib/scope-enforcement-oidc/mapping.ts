/**
 * The route-to-scope mapping check: it refuses a mapping or issuer that cannot be built, and turns an accepted
 * mapping into the Cedar schema and scope list the stack is built from. It imports nothing, so it is published as
 * it stands beside the template, with its examples.
 *
 * The Terraform module carries the same checks and builds the same text; its examples run holds the two together.
 */

export const SCOPE_NAMESPACE = 'ScopeEnforcement'

/** The authorizer's name in every launch, channel and version. */
export const AUTHORIZER_NAME = 'apiable-scope-enforcement-oidc'

/** The most a CloudFormation parameter value holds. */
export const SCHEMA_CAP = 4096

/** One or more characters of RFC 6749's scope-token set, the comma left out. */
export const SCOPE_PATTERN_SOURCE = '^[\\x21\\x23-\\x2B\\x2D-\\x5B\\x5D-\\x7E]+$'

export const ISSUER_PATTERN_SOURCE = '^https://\\S+$'

export const METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

/** Printable ASCII without a quotation mark or backslash, starting at the root. */
export const PATH_PATTERN_SOURCE = '^/[\\x21\\x23-\\x5B\\x5D-\\x7E]*$'

export interface MappingEntry {
  readonly method: string
  readonly path: string
  readonly scope: string
}

export interface BuiltMapping {
  /** The Cedar schema, as the exact text the launch input carries. */
  readonly schema: string
  readonly scopes: readonly string[]
}

export interface LaunchValuesInput {
  readonly mapping: readonly MappingEntry[]
  readonly issuerUrl: string
}

/** The two launch parameters generated from a mapping, as the exact strings a launch link carries. */
export interface GeneratedLaunchValues {
  readonly CedarSchema: string
  readonly ScopeList: string
}

export const assertIssuerUrl = (issuerUrl: string): void => {
  if (!new RegExp(ISSUER_PATTERN_SOURCE).test(issuerUrl)) {
    throw new Error('issuer URL: must be an absolute https:// URL')
  }
}

const policyName = (scope: string): string => scope.replace(/[^A-Za-z0-9]/g, '')

const assertMapping = (mapping: readonly MappingEntry[]): void => {
  if (mapping.length === 0) throw new Error('mapping: must have at least one entry')
  const routes = new Set<string>()
  const scopeByPolicyName = new Map<string, string>()
  for (const { method, path, scope } of mapping) {
    const entry = `mapping entry "${method} ${path}"`
    if (!METHODS.includes(method)) throw new Error(`${entry}: method must be one of ${METHODS.join(', ')}`)
    if (!new RegExp(PATH_PATTERN_SOURCE).test(path)) {
      throw new Error(`${entry}: path must start with / and hold no space, quotation mark or backslash`)
    }
    if (routes.has(`${method} ${path}`)) throw new Error(`${entry}: names the same method and route twice`)
    routes.add(`${method} ${path}`)
    if (scope === '') throw new Error(`${entry}: scope is empty`)
    if (!new RegExp(SCOPE_PATTERN_SOURCE).test(scope)) {
      throw new Error(`${entry}: scope holds a character outside the safe set`)
    }
    if ((scopeByPolicyName.get(policyName(scope)) ?? scope) !== scope) {
      throw new Error(`${entry}: scope gives the same policy name as another scope`)
    }
    scopeByPolicyName.set(policyName(scope), scope)
  }
}

/** JSON with sorted keys and Terraform's `jsonencode` escapes, so every channel writes one text. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${canonicalJson(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * One action per method and route, each a member of its scope's group action, with the scopes as shared context. The
 * group actions carry the same `appliesTo`: Verified Permissions' strict validation refuses a rule on `action in` a
 * group whose own context has no `scopes`.
 */
export const buildMapping = (mapping: readonly MappingEntry[]): BuiltMapping => {
  assertMapping(mapping)
  const scopes = [...new Set(mapping.map((entry) => entry.scope))].sort()
  const appliesTo = { context: { type: 'Context' }, principalTypes: ['Client'], resourceTypes: ['Api'] }
  const actions: Record<string, unknown> = Object.create(null)
  for (const scope of scopes) actions[scope] = { appliesTo }
  for (const { method, path, scope } of mapping) {
    actions[`${method.toLowerCase()} ${path}`] = { appliesTo, memberOf: [{ id: scope }] }
  }
  const schema = canonicalJson({
    [SCOPE_NAMESPACE]: {
      actions,
      commonTypes: { Context: { attributes: { scopes: { element: { type: 'String' }, type: 'Set' } }, type: 'Record' } },
      entityTypes: { Api: {}, Client: {} },
    },
  })
  if (schema.length > SCHEMA_CAP) {
    throw new Error('mapping: the generated Cedar schema is over the 4 KB cap of the CedarSchema input')
  }
  return { schema, scopes }
}

/** The one rule of a scope: its actions, and only for a caller that holds it. */
export const policyStatement = (scope: string): string =>
  `permit(principal, action in ${SCOPE_NAMESPACE}::Action::"${scope}", resource) when { context.scopes.contains("${scope}") };`

export const launchValues = ({ mapping, issuerUrl }: LaunchValuesInput): GeneratedLaunchValues => {
  assertIssuerUrl(issuerUrl)
  const { schema, scopes } = buildMapping(mapping)
  return { CedarSchema: schema, ScopeList: scopes.join(',') }
}

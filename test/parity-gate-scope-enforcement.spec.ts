/**
 * The release parity gate compares the scope-enforcement resources by value. Each spec drives the real
 * reducers and `gate()`. A mutation is planted in one channel only; every comparison is also taken out
 * of the reduced models (S25), after which the same mutation passes.
 */
import * as fs from 'fs'
import * as path from 'path'
import { ChannelModel, gate, GateResult, reduceCloudFormation, reduceTerraformShowJson } from '@apiable/parity-gate'
import { EXISTENCE_ONLY_KINDS, TERRAFORM_EXISTENCE_ONLY_KINDS } from '../lib/parity-gate/canonical'
import {
  addPlanned,
  addResource,
  at,
  Channels,
  channels,
  check,
  ConfiguredResource,
  configuredAt,
  DEFAULT_CIDR,
  DEPLOY_ACCOUNT,
  GrantStatement,
  launched,
  models,
  plan,
  Plan,
  planGrant,
  planned,
  put,
  REGION,
  schema,
  SCHEMA_TEXT,
  SCOPES,
  SOURCES,
  statement,
  Template,
  template,
  templateGrant,
} from './support/scope-enforcement-channels'
import { publishedTemplatePath } from './support/published-template'

type Mutated = 'cfn' | 'terraform'
const BOTH: Mutated[] = ['cfn', 'terraform']

const READ = SCOPES[0]
const STORE = 'aws_verifiedpermissions_policy_store.this'
const SCHEMA = 'aws_verifiedpermissions_schema.this'
const AUTHORIZER = 'aws_api_gateway_authorizer.this'
const AUTHORIZER_PROPERTIES = 'Authorizer.Properties'
const PROVIDERS = `${AUTHORIZER_PROPERTIES}.ProviderARNs`
const FIXED_POOL = `arn:aws:cognito-idp:${REGION}:999988887777:userpool/${REGION}_Fixed`
const OTHER_POOL = `arn:aws:cognito-idp:${REGION}:999988887777:userpool/${REGION}_Other`
const WIDER_CIDR = '0.0.0.0/0'
const LAUNCH_CIDR = '198.51.100.7/32'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── Taking a comparison out of the check ────────────────────────────────────────────────────────

type Removal = (model: ChannelModel) => ChannelModel
const rows =
  (prefix: string): Removal =>
  (m) => ({ ...m, values: Object.fromEntries(Object.entries(m.values).filter(([key]) => !key.startsWith(prefix))) })
const defects: Removal = (m) => ({ ...m, defects: [] })
const grants: Removal = (m) => ({ ...m, grants: [] })
const collisions: Removal = (m) => ({ ...m, identityCollisions: [] })
const wellFormedRule: Removal = (m) => ({ ...m, wellFormed: true })
const kind =
  (name: string): Removal =>
  (m) => ({ ...m, graph: { nodes: m.graph.nodes.filter((n) => n.kind !== name), edges: m.graph.edges.filter((e) => !e.from.startsWith(name)) } })
const all =
  (...removals: Removal[]): Removal =>
  (m) =>
    removals.reduce((model, remove) => remove(model), m)
const policies = all(kind('verifiedpermissions-policy'), rows('policy-statement:'), collisions, defects)

// ── The one-channel mutations, one per comparison and variant ───────────────────────────────────

interface Mutation {
  readonly scenario: string
  readonly name: string
  readonly base?: () => Channels
  /** The channels the mutation is planted in; both unless the mistake exists in one language only. */
  readonly only?: Mutated[]
  readonly cfn?: (t: Template) => void
  readonly terraform?: (p: Plan) => void
  /** A fragment the divergence naming the mutated channel carries. */
  readonly expect: string
  readonly without: Removal
}

const removePlanned = (p: Plan, address: string): void => {
  p.planned_values.root_module.resources = p.planned_values.root_module.resources.filter((r) => r.address !== address)
}

const addStatement = (t: Template, id: string, text: string): void =>
  addResource(t, id, 'AWS::VerifiedPermissions::Policy', { PolicyStoreId: { Ref: 'Store' }, Definition: { Static: { Statement: text } } })

/** Add a further permission statement to a plan, bound to its store. */
const addPlanStatement = (p: Plan, name: string, text: string, at = p.planned_values.root_module.resources.length): void => {
  const address = `aws_verifiedpermissions_policy.${name}`
  p.planned_values.root_module.resources.splice(at, 0, { address, type: 'aws_verifiedpermissions_policy', values: { definition: [{ static: [{ statement: text }] }] } })
  const store = { references: [`${STORE}.id`, STORE] }
  p.configuration.root_module.resources.push({ address, type: 'aws_verifiedpermissions_policy', expressions: { policy_store_id: store } })
}

const OTHER_STORE = 'aws_verifiedpermissions_policy_store.other'

/** Channels that declare a second decision store, which holds nothing. */
const twoStores = (): Channels => {
  const run = channels()
  const tags = { 'apiable:logical-id': 'other-store' }
  for (const t of [run.cdk, run.cfn]) {
    addResource(t, 'Other', 'AWS::VerifiedPermissions::PolicyStore', {
      ValidationSettings: { Mode: 'STRICT' },
      Tags: [{ Key: 'apiable:logical-id', Value: 'other-store' }],
    })
  }
  addPlanned(run.terraform, 'other', 'aws_verifiedpermissions_policy_store', { validation_settings: [{ mode: 'STRICT' }], tags })
  return run
}

/** Set what a planned policy's or schema's store id expression references. */
const storeReferences = (p: Plan, address: string, references: string[]): void => {
  configuredAt(p, address).expressions.policy_store_id = { references }
}
const PLAIN_STORE = [`${STORE}.id`, STORE]

const storeMutation = (name: string, address: string, references: string[], without: Removal, base?: () => Channels): Mutation => ({
  scenario: 'S6',
  name,
  base,
  only: ['terraform'],
  terraform: (p) => storeReferences(p, address, references),
  expect: address === SCHEMA ? 'aws_verifiedpermissions_schema' : 'in:literal:',
  without,
})

const READ_STATEMENT = 'ReadPolicy.Properties.Definition.Static.Statement'
const VALIDATION_MODE = 'Store.Properties.ValidationSettings.Mode'
const CFN_SCHEMA = 'Store.Properties.Schema.CedarJson'
const plannedStatement = (p: Plan): Record<string, unknown> => at(planned(p, 'aws_verifiedpermissions_policy.p0'), 'definition.0.static.0')
const planSchemaValue = (p: Plan, text: string): void => put(planned(p, SCHEMA), 'definition.0.value', text)
const both = (scenario: string, name: string, text: string, expect: string, without: Removal): Mutation => ({
  scenario,
  name,
  cfn: (t) => put(t.Resources, READ_STATEMENT, text),
  terraform: (p) => void (plannedStatement(p).statement = text),
  expect,
  without,
})

const withSchema = (scenario: string, name: string, path: string, value: unknown): Mutation => {
  const changed = clone(schema)
  put(changed.Orders, path, value)
  const text = JSON.stringify(changed)
  return {
    scenario,
    name,
    cfn: (t) => put(t.Resources, CFN_SCHEMA, text),
    terraform: (p) => planSchemaValue(p, text),
    expect: 'policy-store-schema',
    without: rows('policy-store-schema:'),
  }
}

const authorizer = (scenario: string, name: string, cfn: [string, unknown], tf: [string, unknown], row: string): Mutation => ({
  scenario,
  name,
  cfn: (t) => put(t.Resources, `Authorizer.Properties.${cfn[0]}`, cfn[1]),
  terraform: (p) => void (planned(p, AUTHORIZER)[tf[0]] = tf[1]),
  expect: row,
  without: rows(`${row}:`),
})

/** Channels whose authorizer is an identity-pool authorizer over one fixed pool. */
const fixedPool = (): Channels => {
  const run = channels()
  for (const t of [run.cdk, run.cfn]) {
    Object.assign(at<object>(t.Resources, AUTHORIZER_PROPERTIES), { Type: 'COGNITO_USER_POOLS', ProviderARNs: [FIXED_POOL] })
  }
  Object.assign(planned(run.terraform, AUTHORIZER), { type: 'COGNITO_USER_POOLS', provider_arns: [FIXED_POOL] })
  return run
}

const inputPoolArn = (input: string): unknown => ({
  'Fn::Sub': `arn:aws:cognito-idp:\${AWS::Region}:\${AWS::AccountId}:userpool/\${${input}}`,
})
const plannedPoolArn = (poolId: string): string => `arn:aws:cognito-idp:${REGION}:${DEPLOY_ACCOUNT}:userpool/${poolId}`
const POOL_ID = `${REGION}_AbCdEfGhI`

const planPoolInput = (p: Plan, variable: string, declaration: object = {}, poolId = POOL_ID): void => {
  p.variables[variable] = { value: poolId }
  p.configuration.root_module.variables[variable] = declaration
  Object.assign(planned(p, AUTHORIZER), { type: 'COGNITO_USER_POOLS', provider_arns: [plannedPoolArn(poolId)] })
  p.configuration.root_module.resources.push({
    address: AUTHORIZER,
    type: 'aws_api_gateway_authorizer',
    expressions: { provider_arns: { references: [`var.${variable}`, 'data.aws_caller_identity.current'] } },
  })
}

/** Channels whose identity pool is the required deploy-time input. */
const inputPool = (): Channels => {
  const run = channels()
  for (const t of [run.cdk, run.cfn]) {
    t.Parameters.UserPoolId = { Type: 'String' }
    Object.assign(at<object>(t.Resources, AUTHORIZER_PROPERTIES), { Type: 'COGNITO_USER_POOLS', ProviderARNs: [inputPoolArn('UserPoolId')] })
  }
  planPoolInput(run.terraform, 'user_pool_id')
  return run
}

const poolMutation = (scenario: string, name: string, base: () => Channels, cfn: (t: Template) => void, terraform: (p: Plan) => void): Mutation => ({
  scenario,
  name,
  base,
  cfn,
  terraform,
  expect: 'authorizer-provider-arns',
  without: rows('authorizer-provider-arns:'),
})

const providers = (arns: unknown[]): Pick<Required<Mutation>, 'cfn' | 'terraform'> => ({
  cfn: (t) => put(t.Resources, PROVIDERS, arns),
  terraform: (p) => void (planned(p, AUTHORIZER).provider_arns = arns),
})

const reconfigured = (p: Plan, references: string[]): void => {
  configuredAt(p, 'aws_iam_role_policy.existence_check').expressions.policy = { references }
}

const sourceIp = (statement: GrantStatement): Record<string, unknown> => (statement.Condition as Record<string, Record<string, unknown>>).IpAddress
const setRange = (statement: GrantStatement, range: unknown): void => void (sourceIp(statement)['aws:SourceIp'] = range)

const pinCondition = all(grants, rows('egress-address-pin'), defects)

const pin = (scenario: string, name: string, change: (statement: GrantStatement) => void, without: Removal): Mutation => ({
  scenario,
  name,
  cfn: (t) => templateGrant(t).forEach(change),
  terraform: (p) => planGrant(p, (statements) => statements.forEach(change)),
  expect: 'verifiedpermissions',
  without,
})

const MUTATIONS: Mutation[] = [
  {
    scenario: 'S2',
    name: 'store validation not strict',
    cfn: (t) => put(t.Resources, VALIDATION_MODE, 'OFF'),
    terraform: (p) => void (planned(p, STORE).validation_settings = [{ mode: 'OFF' }]),
    expect: 'policy-store-validation-mode',
    without: rows('policy-store-validation-mode:'),
  },
  {
    scenario: 'S3',
    name: 'store states no validation mode',
    cfn: (t) => put(t.Resources, 'Store.Properties.ValidationSettings', undefined),
    terraform: (p) => void delete planned(p, STORE).validation_settings,
    expect: 'policy-store-validation-mode',
    without: rows('policy-store-validation-mode:'),
  },
  {
    scenario: 'S3',
    name: 'store takes its validation mode from an input',
    cfn: (t) => {
      t.Parameters.Mode = { Type: 'String', Default: 'STRICT' }
      put(t.Resources, VALIDATION_MODE, { Ref: 'Mode' })
    },
    terraform: (p) => {
      p.configuration.root_module.resources.push({
        address: STORE,
        type: 'aws_verifiedpermissions_policy_store',
        expressions: { validation_settings: [{ mode: { references: ['var.mode'] } }] },
      })
    },
    expect: 'policy-store-validation-mode',
    without: rows('policy-store-validation-mode:'),
  },
  both('S4', 'statement without its condition', `permit(principal, action in Orders::Action::"${READ}", resource);`, `policy-statement:verifiedpermissions-policy:${READ}`, rows('policy-statement:')),
  both('S5', 'condition asks for another scope', statement(READ).replace(`contains("${READ}")`, 'contains("orders:write")'), `:${READ}`, rows('policy-statement:')),
  both('S5', 'permits every caller of one type only', statement(READ).replace('permit(principal,', 'permit(principal is Orders::Client,'), `:${READ}`, rows('policy-statement:')),
  both('S5', 'permits every action', statement(READ).replace(`action in Orders::Action::"${READ}"`, 'action'), `:${READ}`, rows('policy-statement:')),
  both('S5', 'permits every resource of another kind', statement(READ).replace('resource)', 'resource is Orders::Api)'), `:${READ}`, rows('policy-statement:')),
  both('S5', 'condition widened', statement(READ).replace('") };', '") || true };'), `:${READ}`, rows('policy-statement:')),
  {
    scenario: 'S6',
    name: 'no statement for one scope',
    cfn: (t) => void delete t.Resources.WritePolicy,
    terraform: (p) => removePlanned(p, 'aws_verifiedpermissions_policy.p1'),
    expect: 'verifiedpermissions-policy:orders:write',
    without: policies,
  },
  {
    scenario: 'S6',
    name: 'a statement for a scope the others lack',
    cfn: (t) => addStatement(t, 'Admin', statement('orders:admin')),
    terraform: (p) => addPlanStatement(p, 'admin', statement('orders:admin')),
    expect: 'orders:admin',
    without: policies,
  },
  {
    scenario: 'S6',
    name: 'a statement that names no scope',
    cfn: (t) => addStatement(t, 'Open', 'permit(principal, action, resource);'),
    terraform: (p) => addPlanStatement(p, 'open', 'permit(principal, action, resource);'),
    expect: 'cannot be told',
    without: policies,
  },
  {
    scenario: 'S6',
    name: 'a second statement for a scope, without the condition, declared first',
    cfn: (t) => {
      const bare = clone(t.Resources.ReadPolicy)
      put(bare, 'Properties.Definition.Static.Statement', `permit(principal, action in Orders::Action::"${READ}", resource);`)
      t.Resources = { Bare: bare, ...t.Resources }
    },
    terraform: (p) => addPlanStatement(p, 'bare', `permit(principal, action in Orders::Action::"${READ}", resource);`, 2),
    expect: 'duplicate declared identity',
    // The two share one identity, so only the collision tells them apart.
    without: all(collisions, rows('policy-statement:'), (m) => ({ ...m, graph: { ...m.graph, nodes: [...new Map(m.graph.nodes.map((n) => [n.ref, n])).values()] } })),
  },
  storeMutation('a statement whose store may come from a variable', 'aws_verifiedpermissions_policy.p0', ['var.store_override', ...PLAIN_STORE], policies),
  storeMutation(
    'a schema whose store may come from a variable',
    SCHEMA,
    ['var.store_override', ...PLAIN_STORE],
    all(rows('policy-store-schema:'), kind('aws_verifiedpermissions_schema')),
  ),
  storeMutation(
    'a statement placed by a choice between two stores',
    'aws_verifiedpermissions_policy.p0',
    [...PLAIN_STORE, `${OTHER_STORE}.id`, OTHER_STORE],
    policies,
    twoStores,
  ),
  withSchema('S8', 'an action missing', 'actions.get /orders', undefined),
  withSchema('S8', 'a different scope group', 'actions.get /orders.memberOf', [{ id: 'orders:write' }]),
  withSchema('S8', 'a changed context type', 'commonTypes.Context.attributes.scopes.element.type', 'Long'),
  withSchema('S8', 'a changed entity type', 'entityTypes.Client', { memberOfTypes: ['Api'] }),
  {
    scenario: 'S8',
    name: 'no schema at all',
    cfn: (t) => put(t.Resources, 'Store.Properties.Schema', undefined),
    terraform: (p) => removePlanned(p, SCHEMA),
    expect: 'policy-store-schema',
    without: rows('policy-store-schema:'),
  },
  {
    scenario: 'S9',
    name: 'a schema in the human-readable syntax',
    cfn: (t) => put(t.Resources, CFN_SCHEMA, 'namespace Orders { entity Client; }'),
    terraform: (p) => planSchemaValue(p, 'namespace Orders { entity Client; }'),
    expect: '{unreadable:',
    without: rows('policy-store-schema:'),
  },
  authorizer('S15', 'the method dropped from the cache key', ['IdentitySource', 'method.request.header.Authorization,context.resourcePath'], ['identity_source', 'method.request.header.Authorization,context.resourcePath'], 'authorizer-identity-source'),
  authorizer('S15', 'a source added', ['IdentitySource', `${SOURCES},context.stage`], ['identity_source', `${SOURCES},context.stage`], 'authorizer-identity-source'),
  authorizer('S15', 'a source changed in all but its last segment', ['IdentitySource', SOURCES.replace('header', 'querystring')], ['identity_source', SOURCES.replace('header', 'querystring')], 'authorizer-identity-source'),
  authorizer('S16', 'lifetime raised', ['AuthorizerResultTtlInSeconds', 3600], ['authorizer_result_ttl_in_seconds', 3600], 'authorizer-result-ttl'),
  authorizer('S16', 'lifetime lowered', ['AuthorizerResultTtlInSeconds', 60], ['authorizer_result_ttl_in_seconds', 60], 'authorizer-result-ttl'),
  authorizer('S16', 'lifetime zero', ['AuthorizerResultTtlInSeconds', 0], ['authorizer_result_ttl_in_seconds', 0], 'authorizer-result-ttl'),
  poolMutation('S18', 'a different fixed pool', fixedPool, providers([OTHER_POOL]).cfn, providers([OTHER_POOL]).terraform),
  poolMutation('S18', 'the same pool plus another', fixedPool, providers([FIXED_POOL, OTHER_POOL]).cfn, providers([FIXED_POOL, OTHER_POOL]).terraform),
  poolMutation('S19', 'a fixed pool for the input', inputPool, providers([FIXED_POOL]).cfn, (p) => {
    configuredAt(p, AUTHORIZER).expressions = {}
  }),
  poolMutation(
    'S19',
    'a different input',
    inputPool,
    (t) => {
      t.Parameters.OtherPoolId = { Type: 'String' }
      put(t.Resources, PROVIDERS, [inputPoolArn('OtherPoolId')])
    },
    (p) => {
      p.configuration.root_module.resources.pop()
      planPoolInput(p, 'other_pool_id')
    },
  ),
  poolMutation(
    'S19',
    'an input with a default',
    inputPool,
    (t) => void (t.Parameters.UserPoolId.Default = POOL_ID),
    (p) => void (p.configuration.root_module.variables.user_pool_id = { default: POOL_ID }),
  ),
  pin('S20', 'the address pin dropped', (s) => delete s.Condition, pinCondition),
  pin('S21', 'an inverted test', (s) => (s.Condition = { NotIpAddress: sourceIp(s) }), pinCondition),
  pin('S21', 'a different condition key', (s) => (s.Condition = { IpAddress: { 'aws:VpcSourceIp': sourceIp(s)['aws:SourceIp'] } }), pinCondition),
  {
    scenario: 'S21',
    name: 'a wider range written in',
    cfn: (t) => setRange(templateGrant(t)[0], WIDER_CIDR),
    terraform: (p) => planGrant(p, (s) => setRange(s[0], WIDER_CIDR)),
    expect: 'egress-address-pin resolved value',
    without: all(rows('egress-address-pin'), defects),
  },
  {
    scenario: 'S21',
    name: 'an unpinned twin beside the pinned statement',
    cfn: (t) => void templateGrant(t).push({ ...clone(templateGrant(t)[0]), Condition: undefined }),
    terraform: (p) => planGrant(p, (s) => s.push({ ...s[0], Condition: undefined })),
    expect: 'grant grant:verifiedpermissions',
    without: grants,
  },
  {
    scenario: 'S21',
    name: 'the default written in as a fixed value',
    cfn: (t) => setRange(templateGrant(t)[0], DEFAULT_CIDR),
    terraform: (p) => reconfigured(p, []),
    expect: 'named egress input',
    without: defects,
  },
  {
    scenario: 'S21',
    name: 'a differently named input with the same default',
    cfn: (t) => {
      t.Parameters.OtherCidr = { Type: 'String', Default: DEFAULT_CIDR }
      setRange(templateGrant(t)[0], { Ref: 'OtherCidr' })
    },
    terraform: (p) => reconfigured(p, ['var.other_cidr']),
    expect: 'named egress input',
    without: defects,
  },
  {
    scenario: 'S21',
    name: 'a second statement with the default written in beside the bound one',
    cfn: (t) => void templateGrant(t).push({ ...clone(templateGrant(t)[0]), Condition: { IpAddress: { 'aws:SourceIp': DEFAULT_CIDR } } }),
    terraform: (p) => planGrant(p, (s) => s.push(clone(s[0]))),
    // The twin adds a grant and a pooled range as well; taken out together with the binding rule.
    expect: 'named egress input',
    without: all(grants, rows('egress-address-pin'), defects),
  },
  {
    scenario: 'S21',
    name: 'another variable with the same value beside the named one',
    cfn: (t) => {
      t.Parameters.OtherCidr = { Type: 'String', Default: DEFAULT_CIDR }
      setRange(templateGrant(t)[0], { Ref: 'OtherCidr' })
    },
    terraform: (p) => {
      p.variables.other_cidr = { value: DEFAULT_CIDR }
      reconfigured(p, ['var.other_cidr', 'var.egress_cidr'])
    },
    expect: 'named egress input',
    without: defects,
  },
]

// ── Harness ─────────────────────────────────────────────────────────────────────────────────────

const mutated = (mutation: Mutation, channel: Mutated): ChannelModel[] => {
  const run = (mutation.base ?? channels)()
  if (channel === 'cfn') mutation.cfn?.(run.cfn)
  else mutation.terraform?.(run.terraform)
  return models(run)
}

const named = (result: GateResult, channel: string, fragment: string): boolean =>
  result.divergences.some((d) => d.channels.includes(channel as never) && d.detail.includes(fragment))

const expectFailure = (result: GateResult, channel: string, fragment: string): void => {
  expect(result.passed).toBe(false)
  expect(named(result, channel, fragment)).toBe(true)
}

const expectAgreement = (run: Channels): void => {
  const result = check(run)
  expect(result.divergences).toEqual([])
  expect(result.passed).toBe(true)
}

const catches = (scenario: string): void => {
  for (const mutation of MUTATIONS.filter((m) => m.scenario === scenario)) {
    expectAgreement((mutation.base ?? channels)())
    for (const channel of mutation.only ?? BOTH) expectFailure(gate(mutated(mutation, channel)), channel, mutation.expect)
  }
}

/** A launch-bound run with one channel's binding or content changed. */
const launchedWith = (channel: Mutated, cfn: (t: Template) => void, terraform: (p: Plan) => void): Channels => {
  const run = launched()
  if (channel === 'cfn') cfn(run.cfn)
  else terraform(run.terraform)
  return run
}

const loop = (t: Template): unknown[] => at(t.Resources, 'Fn::ForEach::Scopes')
const setLoopStatement = (t: Template, text: unknown): void => put(loop(t)[2], 'Policy&{Scope}.Properties.Definition.Static.Statement', text)
const forEach = (p: Plan): ConfiguredResource => configuredAt(p, 'aws_verifiedpermissions_policy.scope')
const planSchema = (p: Plan): Record<string, unknown> => at(configuredAt(p, SCHEMA).expressions, 'definition.0')

const writtenOutSchema = (channel: Mutated): Channels =>
  launchedWith(
    channel,
    (t) => put(t.Resources, CFN_SCHEMA, SCHEMA_TEXT),
    (p) => void (planSchema(p).value = { constant_value: SCHEMA_TEXT }),
  )

const BINDINGS: { name: string; cfn: (t: Template) => void; terraform: (p: Plan) => void; expect: string }[] = [
  {
    name: 'schema written in',
    cfn: (t) => put(t.Resources, CFN_SCHEMA, SCHEMA_TEXT),
    terraform: (p) => void (planSchema(p).value = { constant_value: SCHEMA_TEXT }),
    expect: 'schema is not taken from its named launch input',
  },
  {
    name: 'schema input with a default',
    cfn: (t) => void (t.Parameters.CedarSchema.Default = SCHEMA_TEXT),
    terraform: (p) => void (p.configuration.root_module.variables.cedar_schema = { default: SCHEMA_TEXT }),
    expect: 'schema is not taken from its named launch input',
  },
  {
    name: 'schema through a differently named input',
    cfn: (t) => {
      t.Parameters.OtherSchema = { Type: 'String', Default: SCHEMA_TEXT }
      put(t.Resources, CFN_SCHEMA, { Ref: 'OtherSchema' })
    },
    terraform: (p) => void (planSchema(p).value = { references: ['var.other_schema'] }),
    expect: 'schema is not taken from its named launch input',
  },
  {
    name: 'scope list written in',
    cfn: (t) => void (loop(t)[1] = SCOPES),
    terraform: (p) => void (forEach(p).for_each_expression = { constant_value: SCOPES }),
    expect: 'not made by a loop over the named launch input',
  },
  {
    name: 'scope list input with a default',
    cfn: (t) => void (t.Parameters.ScopeList.Default = SCOPES.join(',')),
    terraform: (p) => void (p.configuration.root_module.variables.scope_list = { default: SCOPES }),
    expect: 'not made by a loop over the named launch input',
  },
  {
    name: 'scope list through a differently named input',
    cfn: (t) => {
      t.Parameters.OtherList = { Type: 'CommaDelimitedList', Default: SCOPES.join(',') }
      loop(t)[1] = { Ref: 'OtherList' }
    },
    terraform: (p) => void (forEach(p).for_each_expression = { references: ['var.other_list'] }),
    expect: 'not made by a loop over the named launch input',
  },
]

/** A run with the address range given at launch: the package and the module built with it. */
const rangeLaunched = (): Channels => ({
  cdk: template({ cidr: LAUNCH_CIDR }),
  cfn: template(),
  terraform: plan({ cidr: LAUNCH_CIDR }),
  launch: { egressCidr: LAUNCH_CIDR },
  packageDefaultTemplate: template(),
})

const widerDefault = (run: Channels, channel: Mutated): Channels => {
  if (channel === 'cfn') {
    run.cfn.Parameters.ApiableEgressCidr.Default = WIDER_CIDR
    return run
  }
  run.terraform.configuration.root_module.variables.egress_cidr.default = WIDER_CIDR
  if (run.launch?.egressCidr === undefined) {
    run.terraform.variables.egress_cidr.value = WIDER_CIDR
    planGrant(run.terraform, (s) => setRange(s[0], WIDER_CIDR))
  }
  return run
}

describe('013-1-43 parity check — scope-enforcement kinds', () => {
  // contract: S1
  it('S1: equivalent scope-enforcement resources reconcile, each compared by value', () => {
    expectAgreement(channels())
    for (const model of models(channels())) {
      for (const row of ['policy-store-validation-mode:', 'policy-store-schema:', 'policy-statement:', 'authorizer-identity-source:']) {
        expect(Object.keys(model.values).some((key) => key.startsWith(row))).toBe(true)
      }
    }
  })

  // contract: S2
  it('S2: a store that is not strict in one channel is caught', () => catches('S2'))

  // contract: S3
  it('S3: a store with no readable validation mode never counts as strict', () => catches('S3'))

  // contract: S4
  it('S4: a statement that has lost its condition is caught', () => catches('S4'))

  // contract: S5
  it('S5: a statement that names a different scope, or permits more, is caught', () => catches('S5'))

  // contract: S6
  it('S6: a missing, extra, unscoped or duplicated statement is caught', () => catches('S6'))

  // contract: S7
  it('S7: one schema written as text, as structured data or in another order reconciles', () => {
    const reordered = { Orders: { actions: schema.Orders.actions, entityTypes: { Api: {}, Client: {} }, commonTypes: schema.Orders.commonTypes } }
    const run = channels()
    put(run.cfn.Resources, CFN_SCHEMA, reordered)
    planSchemaValue(run.terraform, JSON.stringify(reordered, null, 2))
    expectAgreement(run)
  })

  // contract: S8
  it('S8: a real schema difference is caught', () => catches('S8'))

  // contract: S9
  it('S9: a schema that cannot be read is a divergence, even when every channel carries it', () => {
    catches('S9')
    const run = channels()
    put(run.cdk.Resources, CFN_SCHEMA, 'namespace Orders {}')
    put(run.cfn.Resources, CFN_SCHEMA, 'namespace Orders {}')
    planSchemaValue(run.terraform, 'namespace Orders {}')
    expect(check(run).passed).toBe(false)
  })

  // contract: S10
  it('S10: a published loop over the scopes expands and reconciles with the written-out statements', () => {
    const run = channels()
    run.cfn = template({ launch: true })
    put(run.cfn.Resources, CFN_SCHEMA, SCHEMA_TEXT)
    loop(run.cfn)[1] = SCOPES
    expectAgreement(run)
  })

  // contract: S11
  it('S11: a loop that yields one statement more or fewer is caught', () => {
    for (const [list, scope] of [[[...SCOPES, 'orders:admin'], 'orders:admin'], [[READ], 'orders:write']] as const) {
      const run = channels()
      run.cfn = template({ launch: true })
      put(run.cfn.Resources, CFN_SCHEMA, SCHEMA_TEXT)
      loop(run.cfn)[1] = list
      expectFailure(check(run), 'cfn', `verifiedpermissions-policy:${scope}`)
      expect(gate(models(run).map(policies)).passed).toBe(true)
    }
  })

  // contract: S12
  it('S12: a loop body without the condition, or with one scope in every statement, is caught', () => {
    for (const body of [`permit(principal, action in Orders::Action::"\${Scope}", resource);`, statement(READ)]) {
      const run = launched()
      setLoopStatement(run.cfn, { 'Fn::Sub': body })
      expectFailure(check(run), 'cfn', 'orders:read')
      expect(gate(models(run).map(policies)).passed).toBe(true)
    }
  })

  // contract: S13
  it('S13: a loop without the language extension is not well-formed', () => {
    const run = launched()
    delete run.cfn.Transform
    const result = check(run)
    expect(result.divergences).toEqual([expect.objectContaining({ tier: 'wellformed', channels: ['cfn'] })])
    expect(gate(models(run).map(wellFormedRule)).passed).toBe(true)
  })

  // contract: S14
  it('S14: the same cache-key sources in another order reconcile', () => {
    const reordered = SOURCES.split(',').reverse().join(', ')
    const run = channels()
    put(run.cfn.Resources, 'Authorizer.Properties.IdentitySource', reordered)
    planned(run.terraform, AUTHORIZER).identity_source = reordered
    expectAgreement(run)
  })

  // contract: S15
  it('S15: a cache-key source dropped, added or changed is caught', () => catches('S15'))

  // contract: S16
  it('S16: a changed decision lifetime is caught', () => catches('S16'))

  // contract: S17
  it('S17: an omitted decision lifetime reads as 300 seconds', () => {
    const ttl = 'Authorizer.Properties.AuthorizerResultTtlInSeconds'
    for (const channel of BOTH) {
      const run = channels()
      if (channel === 'cfn') put(run.cfn.Resources, ttl, undefined)
      else delete planned(run.terraform, AUTHORIZER).authorizer_result_ttl_in_seconds
      expectAgreement(run)
      for (const other of [0, 60]) {
        put(run.cdk.Resources, ttl, other)
        if (channel === 'cfn') planned(run.terraform, AUTHORIZER).authorizer_result_ttl_in_seconds = other
        else put(run.cfn.Resources, ttl, other)
        expectFailure(check(run), channel, 'authorizer-result-ttl')
      }
    }
  })

  // contract: S18
  it('S18: an authorizer bound to a different set of fixed pools is caught', () => catches('S18'))

  // contract: S19
  it('S19: a pool taken as the required input reconciles only with the same input', () => catches('S19'))

  // contract: S20
  it('S20: dropping the address pin from the existence-check grant is caught', () => catches('S20'))

  // contract: S21
  it('S21: a different range, test, key, binding or an unpinned twin is caught', () => catches('S21'))

  // contract: S22
  it('S22: a resource the gate cannot compare, in one channel, is an explicit divergence', () => {
    const cfn = channels()
    addResource(cfn.cfn, 'Extra', 'AWS::SQS::Queue')
    expectFailure(check(cfn), 'cfn', 'uncomparable kind AWS::SQS::Queue')
    const terraform = channels()
    addPlanned(terraform.terraform, 'extra', 'aws_sqs_queue')
    expectFailure(check(terraform), 'terraform', 'uncomparable kind aws_sqs_queue')
  })

  // contract: S23
  it('S23: an uncomparable resource present alike in every channel is still a divergence', () => {
    const run = channels()
    for (const t of [run.cdk, run.cfn]) {
      addResource(t, 'Queue', 'AWS::SQS::Queue')
      addResource(t, 'Api', 'AWS::ApiGateway::RestApi')
    }
    addPlanned(run.terraform, 'queue', 'aws_sqs_queue')
    addPlanned(run.terraform, 'api', 'aws_api_gateway_rest_api')
    const uncomparable = check(run).divergences.filter((d) => d.tier === 'uncomparable')
    expect(uncomparable.map((d) => [d.detail.split(' ')[2], d.channels])).toEqual([
      ['AWS::SQS::Queue', ['cdk', 'cfn']],
      ['apigateway-rest-api', ['cdk', 'cfn', 'terraform']],
      ['aws_sqs_queue', ['terraform']],
    ])
  })

  // contract: S24
  it('S24: set-aside entries and existence-only kinds raise nothing, and the listed kinds are still matched', () => {
    expect([...EXISTENCE_ONLY_KINDS].sort()).toEqual(['lambda-function', 'logs-log-group', 'logs-log-stream', 's3-bucket'])
    expect([...TERRAFORM_EXISTENCE_ONLY_KINDS]).toEqual(['organizations-policy-attachment'])

    const tagged = { 'apiable:logical-id': 'listed' }
    const listed: [string, string][] = [
      ['AWS::Lambda::Function', 'aws_lambda_function'],
      ['AWS::S3::Bucket', 'aws_s3_bucket'],
      ['AWS::Logs::LogGroup', 'aws_cloudwatch_log_group'],
      ['AWS::Logs::LogStream', 'aws_cloudwatch_log_stream'],
    ]
    for (const [cfnType, tfType] of listed) {
      const run = channels()
      for (const t of [run.cdk, run.cfn]) addResource(t, 'Listed', cfnType, { Tags: [{ Key: 'apiable:logical-id', Value: 'listed' }] })
      addPlanned(run.terraform, 'listed', tfType, { tags: tagged })
      run.terraform.planned_values.root_module.resources.push(
        { address: 'aws_iam_role_policy_attachment.managed', type: 'aws_iam_role_policy_attachment', values: {} },
        { address: 'data.aws_region.current', mode: 'data', type: 'aws_region', values: {} },
        { address: 'terraform_data.helper', type: 'terraform_data', values: {} },
      )
      expectAgreement(run)
      delete run.cfn.Resources.Listed
      expectFailure(check(run), 'cfn', 'resource ')
      expect(gate(models(run).map(all(kind('lambda-function'), kind('s3-bucket'), kind('logs-log-group'), kind('logs-log-stream')))).passed).toBe(true)
    }

    const released = ['gateway-role', 'cognito-pool-role', 'cognito-pool', 'lambda-authorizer', 'logs-bucket', 'usagelogs-stream', 'usagetokens-stream', 'usage-events']
    const load = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'))
    const reduced = [
      ...released.map((name) => reduceCloudFormation(load(publishedTemplatePath(`apiable-${name}`)), 'cfn', REGION)),
      ...[...released, 'logs-guardrail'].map((name) =>
        reduceTerraformShowJson(load(path.join(__dirname, 'fixtures/parity-gate', `terraform-${name}-show.json`)), 'terraform', REGION, DEPLOY_ACCOUNT),
      ),
    ]
    for (const model of reduced) {
      const result = gate([model, { ...model, channel: 'cdk' }, { ...model, channel: model.channel === 'cfn' ? 'terraform' : 'cfn' }])
      expect(result.divergences.filter((d) => d.channels.includes(model.channel) && (d.tier === 'uncomparable' || d.tier === 'rule'))).toEqual([])
    }
  })

  // contract: S25
  it.each(MUTATIONS.map((m) => [`${m.scenario} ${m.name}`, m] as const))(
    'S25: the comparison is live — %s fails the gate, and passes once the comparison is taken out',
    (_name, mutation) => {
      for (const channel of mutation.only ?? BOTH) {
        const reduced = mutated(mutation, channel)
        expect(gate(reduced).passed).toBe(false)
        const without = gate(reduced.map(mutation.without))
        expect(without.divergences).toEqual([])
      }
    },
  )

  // contract: S26
  it('S26: launch-supplied schema and scope list through their named inputs reconcile, and are compared by value', () => {
    expectAgreement(launched())

    const unconditional = launched()
    setLoopStatement(unconditional.cfn, { 'Fn::Sub': 'permit(principal, action in Orders::Action::"${Scope}", resource);' })
    const sameScope = launched()
    setLoopStatement(sameScope.cfn, statement(READ))
    for (const run of [unconditional, sameScope]) {
      expectFailure(check(run), 'cfn', 'orders:')
      expect(gate(models(run).map(policies)).passed).toBe(true)
    }

    const built = launched()
    const added = { entityTypes: {}, actions: { 'orders:admin': {} }, annotations: { from: { Ref: 'CedarSchema' } } }
    put(built.cfn.Resources, CFN_SCHEMA, { 'Fn::ToJsonString': { ...schema, Admin: added } })
    expectFailure(check(built), 'cfn', 'policy-store-schema')
    expect(gate(models(built).map(rows('policy-store-schema:'))).passed).toBe(true)
  })

  // contract: S27
  it.each(BINDINGS.map((b) => [b.name, b] as const))('S27: %s fails even at the launch value', (_name, binding) => {
    for (const channel of BOTH) {
      const run = launchedWith(channel, binding.cfn, binding.terraform)
      expectFailure(check(run), channel, binding.expect)
      expect(gate(models(run).map(defects)).divergences).toEqual([])
    }
  })

  // contract: S27
  it('S27: statements written out instead of looped over the scope list fail', () => {
    const run = launched()
    run.cfn = template()
    run.cfn.Parameters.CedarSchema = { Type: 'String' }
    put(run.cfn.Resources, CFN_SCHEMA, { Ref: 'CedarSchema' })
    expectFailure(check(run), 'cfn', 'not made by a loop')
    expect(gate(models(run).map(defects)).passed).toBe(true)
    expectFailure(check(writtenOutSchema('terraform')), 'terraform', 'schema is not taken')
  })

  // contract: S28
  it('S28: a launch value that is not given never passes', () => {
    for (const channel of BOTH) {
      const reduced = models(launched())
      const withoutSchema = models({ ...launched(), launch: { scopes: SCOPES } }).find((m) => m.channel === channel) as ChannelModel
      const run = reduced.map((m) => (m.channel === channel ? withoutSchema : m))
      expectFailure(gate(run), channel, `{unreadable:${channel}}`)
      expect(gate(run.map(rows('policy-store-schema:'))).passed).toBe(true)
    }
    const noScopes = models({ ...launched(), launch: { schema: SCHEMA_TEXT } })
    expect(gate(noScopes).divergences).toEqual([expect.objectContaining({ tier: 'wellformed', channels: ['cfn'] })])
    expect(gate(noScopes.map(all(wellFormedRule, policies))).passed).toBe(true)
  })

  // contract: S29
  it('S29: the address pin compares by its resolved value and by each default, in every run', () => {
    const resolved = 'egress-address-pin resolved value'
    const defaulted = 'egress-address-pin default'
    expectAgreement(channels())
    expectAgreement(rangeLaunched())

    for (const channel of BOTH) {
      for (const run of [widerDefault(channels(), channel), widerDefault(rangeLaunched(), channel)]) {
        const result = check(run)
        expectFailure(result, channel, defaulted)
        const detail = result.divergences.find((d) => d.detail.includes(defaulted))?.detail
        expect(detail).toContain(DEFAULT_CIDR)
        expect(detail).toContain(WIDER_CIDR)
      }
      expect(gate(models(widerDefault(rangeLaunched(), channel)).map(rows(defaulted))).passed).toBe(true)

      const renamed = rangeLaunched()
      if (channel === 'cfn') {
        renamed.cfn.Parameters.OtherCidr = { Type: 'String', Default: DEFAULT_CIDR }
        setRange(templateGrant(renamed.cfn)[0], { Ref: 'OtherCidr' })
      } else {
        reconfigured(renamed.terraform, ['var.other_cidr'])
        planGrant(renamed.terraform, (s) => setRange(s[0], DEFAULT_CIDR))
      }
      expectFailure(check(renamed), channel, resolved)
      expect(gate(models(renamed).map(all(rows(resolved), defects))).passed).toBe(true)
    }

    const packageDefault = rangeLaunched()
    packageDefault.packageDefaultTemplate = template({ cidr: WIDER_CIDR })
    expectFailure(check(packageDefault), 'cdk', defaulted)
    expect(gate(models(packageDefault).map(rows(defaulted))).passed).toBe(true)

    const packageResolved = rangeLaunched()
    packageResolved.cdk = template({ cidr: WIDER_CIDR })
    expectFailure(check(packageResolved), 'cdk', resolved)
    expect(gate(models(packageResolved).map(rows(resolved))).passed).toBe(true)

    const noPackageDefault = rangeLaunched()
    delete noPackageDefault.packageDefaultTemplate
    expectFailure(check(noPackageDefault), 'cdk', defaulted)
  })
})

// ── Reading boundaries: what must read the same, and what must never read as something else ───────

describe('parity check — scope-enforcement reading boundaries', () => {
  const cfnOnly = (change: (t: Template) => void): GateResult => {
    const run = channels()
    change(run.cfn)
    return check(run)
  }
  const cfnLoop = (change: (t: Template) => void): GateResult => {
    const run = launched()
    change(run.cfn)
    return check(run)
  }

  it('a statement written with comments, other spacing and no trailing semicolon reconciles', () => {
    const spaced = `// read access\n${statement(READ).replace(/;$/, '').replace('principal, ', 'principal,\n    ')}`
    expect(cfnOnly((t) => put(t.Resources, READ_STATEMENT, spaced)).divergences).toEqual([])
  })

  it.each([
    ['a second policy appended to the statement', `${statement(READ)} permit(principal, action, resource);`],
    ['a forbid in place of the permit', statement(READ).replace('permit', 'forbid')],
    ['a string that is never closed', `${statement(READ)} "`],
    ['an intrinsic that cannot be read', { 'Fn::GetAtt': ['Store', 'Arn'] }],
    ['a statement taking part of its text from an input', { 'Fn::Sub': `${statement(READ)}\${Extra}` }],
  ])('%s never reads as the statement for a scope', (_name, text) => {
    expectFailure(cfnOnly((t) => put(t.Resources, READ_STATEMENT, text)), 'cfn', 'cannot be told')
  })

  it('a store named only inside a condition does not anchor the statement to that store', () => {
    const either = { 'Fn::If': ['Primary', { Ref: 'Store' }, 'PSother'] }
    const result = cfnOnly((t) => put(t.Resources, 'ReadPolicy.Properties.PolicyStoreId', either))
    expectFailure(result, 'cfn', 'in:literal:')
  })

  it.each([
    ['written as an intrinsic', { 'Fn::If': ['Strict', { Mode: 'STRICT' }, { Mode: 'OFF' }] }],
    ['naming an unknown key only', { Modes: 'STRICT' }],
  ])('validation settings %s are unreadable', (_name, settings) => {
    const result = cfnOnly((t) => put(t.Resources, 'Store.Properties.ValidationSettings', settings))
    expectFailure(result, 'cfn', '{unreadable:cfn}')
  })

  it('a provider built around a pool resource does not read as that pool alone', () => {
    const run = channels()
    for (const t of [run.cdk, run.cfn]) {
      addResource(t, 'Pool', 'AWS::Cognito::UserPool', { UserPoolTags: { 'apiable:logical-id': 'pool' } })
      put(t.Resources, 'Authorizer.Properties.ProviderARNs', [{ 'Fn::GetAtt': ['Pool', 'Arn'] }])
    }
    const model = (t: Template): ChannelModel => reduceCloudFormation(t, 'cfn', REGION)
    const row = 'authorizer-provider-arns:apigateway-authorizer:apiable-scope-enforcement'
    expect(model(run.cfn).values[row]).toBe('["cognito-user-pool:pool"]')
    put(run.cfn.Resources, PROVIDERS, [{ 'Fn::If': ['Same', { 'Fn::GetAtt': ['Pool', 'Arn'] }, OTHER_POOL] }])
    expect(model(run.cfn).values[row]).toBe('["{unreadable:cfn}"]')
  })

  it.each([
    ['the whole list', undefined],
    ['the whole list, written as null', null],
    ['one entry', [FIXED_POOL, null]],
  ])('a planned provider list is unreadable when the plan does not know %s, beside a pool of its own', (_name, arns) => {
    const run = fixedPool()
    for (const t of [run.cdk, run.cfn]) {
      addResource(t, 'Pool', 'AWS::Cognito::UserPool', { UserPoolTags: { 'apiable:logical-id': 'pool' } })
      put(t.Resources, PROVIDERS, [{ 'Fn::GetAtt': ['Pool', 'Arn'] }])
    }
    addPlanned(run.terraform, 'pool', 'aws_cognito_user_pool', { tags: { 'apiable:logical-id': 'pool' } })
    planned(run.terraform, AUTHORIZER).provider_arns = arns
    run.terraform.configuration.root_module.resources.push({
      address: AUTHORIZER,
      type: 'aws_api_gateway_authorizer',
      expressions: { provider_arns: { references: ['aws_cognito_user_pool.pool.arn', 'aws_cognito_user_pool.pool'] } },
    })
    expectFailure(check(run), 'terraform', 'authorizer-provider-arns')
    expectFailure(check(run), 'terraform', '{unreadable:terraform}')
  })

  it('a written-out schema that only names the schema input is not taken from it', () => {
    const run = launched()
    put(run.cfn.Resources, CFN_SCHEMA, { 'Fn::Sub': [SCHEMA_TEXT, { Unused: { Ref: 'CedarSchema' } }] })
    expectFailure(check(run), 'cfn', 'schema is not taken from its named launch input')
  })

  it('an address range written in where the plan reads the egress variable elsewhere is not taken from it', () => {
    const run = channels()
    planGrant(run.terraform, (s) => (s[0].Resource = `${s[0].Resource}/${DEFAULT_CIDR}`))
    for (const t of [run.cdk, run.cfn]) templateGrant(t)[0].Resource = `${templateGrant(t)[0].Resource}/${DEFAULT_CIDR}`
    expectFailure(check(run), 'terraform', 'named egress input')
  })

  it('a pool provider built from the pool variable and another input is not read as the pool input', () => {
    const run = inputPool()
    run.terraform.variables.other_pool_id = { value: POOL_ID }
    configuredAt(run.terraform, AUTHORIZER).expressions.provider_arns = { references: ['var.user_pool_id', 'var.other_pool_id'] }
    expectFailure(check(run), 'terraform', 'authorizer-provider-arns')
  })

  it('a statement whose planned store id is another store does not anchor to the referenced one', () => {
    const run = channels()
    planned(run.terraform, 'aws_verifiedpermissions_policy.p0').policy_store_id = 'PSother'
    expectFailure(check(run), 'terraform', 'in:literal:PSother')
  })

  it('a planned provider list with an entry the plan does not know is unreadable', () => {
    const run = fixedPool()
    planned(run.terraform, AUTHORIZER).provider_arns = [FIXED_POOL, null]
    expectFailure(check(run), 'terraform', '{unreadable:terraform}')
  })

  it('a condition operator written as an intrinsic keeps its content', () => {
    const run = channels()
    for (const [i, t] of [run.cdk, run.cfn].entries()) {
      templateGrant(t)[0].Condition = { 'Fn::If': ['Pinned', i, i] } as unknown as GrantStatement['Condition']
    }
    const [cdk, cfn] = models(run).map((m) => m.grants.map((g) => g.condition))
    expect(cdk).not.toEqual(cfn)
  })

  it.each([
    ['a hand-written resource takes a generated logical id', (t: Template) => addResource(t, 'Policyordersread', 'AWS::SQS::Queue')],
    ['a generated logical id is not alphanumeric', (t: Template) => put(loop(t), '2', { 'Policy${Scope}': {} })],
    ['a loop sits inside a resource property', (t: Template) => put(t.Resources, 'Store.Properties.Extra', { 'Fn::ForEach::X': [] })],
    ['a loop collection is another intrinsic', (t: Template) => put(loop(t), '1', { 'Fn::Split': [',', 'a,b'] })],
    [
      'Fn::ToJsonString is used without the language extension',
      (t: Template) => {
        delete t.Transform
        delete t.Resources['Fn::ForEach::Scopes']
        put(t.Resources, CFN_SCHEMA, { 'Fn::ToJsonString': schema })
      },
    ],
  ])('the published template is not well-formed when %s', (_name, change) => {
    expect(cfnLoop(change).divergences).toEqual([expect.objectContaining({ tier: 'wellformed', channels: ['cfn'] })])
  })

  it('a loop nested in a loop expands every combination', () => {
    const run = launched()
    const [identifier, collection, body] = loop(run.cfn)
    run.cfn.Resources['Fn::ForEach::Scopes'] = ['Group', ['orders'], { 'Fn::ForEach::Inner': [identifier, collection, body] }]
    expect(check(run).divergences).toEqual([])
  })

  it('two schemas on one store are a duplicate identity', () => {
    const run = channels()
    addPlanned(run.terraform, 'second', 'aws_verifiedpermissions_schema', { definition: [{ value: SCHEMA_TEXT }] })
    run.terraform.configuration.root_module.resources.push({
      address: 'aws_verifiedpermissions_schema.second',
      type: 'aws_verifiedpermissions_schema',
      expressions: { policy_store_id: { references: [`${STORE}.id`, STORE] } },
    })
    expectFailure(check(run), 'terraform', 'more than one schema')
  })

  it('a schema that belongs to no store of the plan is not silently dropped', () => {
    const run = channels()
    addPlanned(run.terraform, 'loose', 'aws_verifiedpermissions_schema', { definition: [{ value: SCHEMA_TEXT }] })
    expectFailure(check(run), 'terraform', 'uncomparable kind aws_verifiedpermissions_schema')
  })

  it('a resource in a child module is not silently dropped', () => {
    const run = channels()
    const root = run.terraform.planned_values.root_module as { child_modules?: unknown }
    root.child_modules = [{ resources: [{ address: 'module.x.aws_iam_role.r', type: 'aws_iam_role', values: {} }] }]
    expectFailure(check(run), 'terraform', 'child-module:module.x.aws_iam_role.r')
  })

  it('a package default that does not carry the pin never reads as the same default', () => {
    const run = rangeLaunched()
    const unpinned = template()
    delete templateGrant(unpinned)[0].Condition
    run.packageDefaultTemplate = unpinned
    expectFailure(check(run), 'cdk', 'egress-address-pin default')
  })

  it('the store id output reconciles between GetAtt and the Terraform id attribute', () => {
    const run = channels()
    for (const t of [run.cdk, run.cfn]) {
      Object.assign(t, { Outputs: { PolicyStoreId: { Value: { 'Fn::GetAtt': ['Store', 'PolicyStoreId'] } } } })
    }
    put(run.terraform.configuration.root_module.outputs, 'policy_store_id', { expression: { references: [`${STORE}.id`, STORE] } })
    expect(check(run).divergences).toEqual([])
  })
})

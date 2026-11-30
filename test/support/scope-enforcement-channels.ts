/**
 * The three channels of a scope-enforcement stack, as the artifacts the parity gate reads: the CDK and
 * published CloudFormation templates, and `terraform show -json`. Values are written out by default;
 * `launch` builds the published template and the module around their launch inputs.
 */
import { ChannelModel, gate, GateResult, LaunchValues, reduceCloudFormation, reduceTerraformShowJson } from '@apiable/parity-gate'

export const REGION = 'eu-central-1'
export const DEPLOY_ACCOUNT = '111111111111'
export const DEFAULT_CIDR = '63.180.116.108/32'
export const SCOPES = ['orders:read', 'orders:write']
const TAG = 'apiable:logical-id'
const STORE_ID = 'scope-decision-store'
export const SOURCES = 'method.request.header.Authorization,context.httpMethod,context.resourcePath'
const STORE_ARN = 'arn:aws:verifiedpermissions::999988887777:policy-store/PSexample'

export const statement = (scope: string): string =>
  `permit(principal, action in Orders::Action::"${scope}", resource) when { context.scopes.contains("${scope}") };`

export const schema = {
  Orders: {
    commonTypes: { Context: { type: 'Record', attributes: { scopes: { type: 'Set', element: { type: 'String' } } } } },
    entityTypes: { Client: {}, Api: {} },
    actions: {
      'orders:read': { appliesTo: { principalTypes: ['Client'], resourceTypes: ['Api'], context: { type: 'Context' } } },
      'get /orders': { memberOf: [{ id: 'orders:read' }], appliesTo: { principalTypes: ['Client'], resourceTypes: ['Api'] } },
    },
  },
}
export const SCHEMA_TEXT = JSON.stringify(schema)

export interface Template {
  Transform?: string
  Parameters: Record<string, { Type: string; Default?: string }>
  Resources: Record<string, unknown>
}

export interface PlannedResource {
  address: string
  type: string
  mode?: string
  values: Record<string, unknown>
}

export interface ConfiguredResource {
  address: string
  type: string
  expressions: Record<string, unknown>
  for_each_expression?: unknown
}

export interface Plan {
  variables: Record<string, { value: unknown }>
  planned_values: { root_module: { resources: PlannedResource[] } }
  configuration: {
    root_module: { variables: Record<string, { default?: unknown }>; resources: ConfiguredResource[]; outputs: Record<string, unknown> }
  }
}

export interface GrantStatement {
  Effect: string
  Action: string
  Resource: string
  Condition?: Record<string, Record<string, unknown>>
}

/** The node at a dot-separated path of a parsed artifact, as the type the spec expects there. */
export const at = <T>(artifact: unknown, path: string): T =>
  path.split('.').reduce((node, key) => (node as Record<string, unknown>)[key], artifact) as T

/** Set the node at a path; `undefined` removes it. */
export const put = (artifact: unknown, path: string, value: unknown): void => {
  const keys = path.split('.')
  const last = keys.pop() as string
  const parent = keys.length === 0 ? (artifact as Record<string, unknown>) : at<Record<string, unknown>>(artifact, keys.join('.'))
  if (value === undefined) delete parent[last]
  else parent[last] = value
}

const grantStatement = (range: unknown): GrantStatement => ({
  Effect: 'Allow',
  Action: 'verifiedpermissions:GetPolicyStore',
  Resource: STORE_ARN,
  Condition: { IpAddress: { 'aws:SourceIp': range } },
})

const policyResource = (scope: unknown, text: unknown): Record<string, unknown> => ({
  Type: 'AWS::VerifiedPermissions::Policy',
  Properties: { PolicyStoreId: { Ref: 'Store' }, Definition: { Static: { Description: scope, Statement: text } } },
})

export const template = ({ launch = false, cidr = DEFAULT_CIDR } = {}): Template => ({
  ...(launch ? { Transform: 'AWS::LanguageExtensions' } : {}),
  Parameters: {
    ApiableEgressCidr: { Type: 'String', Default: cidr },
    GatewayRoleName: { Type: 'String' },
    RestApiId: { Type: 'String' },
    ...(launch ? { CedarSchema: { Type: 'String' }, ScopeList: { Type: 'CommaDelimitedList' } } : {}),
  },
  Resources: {
    Store: {
      Type: 'AWS::VerifiedPermissions::PolicyStore',
      Properties: {
        ValidationSettings: { Mode: 'STRICT' },
        Schema: { CedarJson: launch ? { Ref: 'CedarSchema' } : SCHEMA_TEXT },
        Tags: [{ Key: TAG, Value: STORE_ID }],
      },
    },
    ...(launch
      ? {
          'Fn::ForEach::Scopes': [
            'Scope',
            { Ref: 'ScopeList' },
            { 'Policy&{Scope}': policyResource({ Ref: 'Scope' }, { 'Fn::Sub': statement('${Scope}') }) },
          ],
        }
      : { ReadPolicy: policyResource(SCOPES[0], statement(SCOPES[0])), WritePolicy: policyResource(SCOPES[1], statement(SCOPES[1])) }),
    Authorizer: {
      Type: 'AWS::ApiGateway::Authorizer',
      Properties: {
        Name: 'apiable-scope-enforcement',
        Type: 'REQUEST',
        IdentitySource: SOURCES,
        AuthorizerResultTtlInSeconds: 300,
        RestApiId: { Ref: 'RestApiId' },
      },
    },
    ExistenceCheck: {
      Type: 'AWS::IAM::Policy',
      Properties: {
        PolicyName: 'existence-check',
        Roles: [{ Ref: 'GatewayRoleName' }],
        PolicyDocument: { Version: '2012-10-17', Statement: [grantStatement({ Ref: 'ApiableEgressCidr' })] },
      },
    },
  },
})

const refs = (...references: string[]): { references: string[] } => ({ references })

export const plan = ({ launch = false, cidr = DEFAULT_CIDR } = {}): Plan => {
  const store = 'aws_verifiedpermissions_policy_store.this'
  const storeRef = refs(`${store}.id`, store)
  const policyAddress = (scope: string, i: number): string =>
    launch ? `aws_verifiedpermissions_policy.scope["${scope}"]` : `aws_verifiedpermissions_policy.p${i}`
  const resource = (address: string, values: Record<string, unknown>): PlannedResource => ({
    address,
    type: address.split('.')[0],
    values,
  })
  const configured = (address: string, expressions: Record<string, unknown>, more: object = {}): ConfiguredResource => ({
    address,
    type: address.split('.')[0],
    expressions,
    ...more,
  })
  return {
    variables: {
      egress_cidr: { value: cidr },
      ...(launch ? { cedar_schema: { value: SCHEMA_TEXT }, scope_list: { value: SCOPES } } : {}),
    },
    planned_values: {
      root_module: {
        resources: [
          resource(store, { validation_settings: [{ mode: 'STRICT' }], tags: { [TAG]: STORE_ID } }),
          resource('aws_verifiedpermissions_schema.this', { definition: [{ value: SCHEMA_TEXT }] }),
          ...SCOPES.map((scope, i) => resource(policyAddress(scope, i), { definition: [{ static: [{ statement: statement(scope) }] }] })),
          resource('aws_api_gateway_authorizer.this', {
            name: 'apiable-scope-enforcement',
            type: 'REQUEST',
            identity_source: SOURCES,
            authorizer_result_ttl_in_seconds: 300,
          }),
          resource('aws_iam_role_policy.existence_check', {
            name: 'existence-check',
            policy: JSON.stringify({ Version: '2012-10-17', Statement: [grantStatement(cidr)] }),
          }),
        ],
      },
    },
    configuration: {
      root_module: {
        variables: {
          egress_cidr: { default: DEFAULT_CIDR },
          ...(launch ? { cedar_schema: {}, scope_list: {} } : {}),
        },
        resources: [
          configured('aws_verifiedpermissions_schema.this', {
            policy_store_id: storeRef,
            definition: [{ value: launch ? refs('var.cedar_schema') : { constant_value: SCHEMA_TEXT } }],
          }),
          ...(launch
            ? [configured('aws_verifiedpermissions_policy.scope', { policy_store_id: storeRef }, { for_each_expression: refs('var.scope_list') })]
            : SCOPES.map((scope, i) => configured(policyAddress(scope, i), { policy_store_id: storeRef }))),
          configured('aws_iam_role_policy.existence_check', { role: refs('var.gateway_role_name'), policy: refs('var.egress_cidr') }),
        ],
        outputs: {},
      },
    },
  }
}

export interface Channels {
  cdk: Template
  cfn: Template
  terraform: Plan
  launch?: LaunchValues
  packageDefaultTemplate?: Template
}

export const channels = (): Channels => ({ cdk: template(), cfn: template(), terraform: plan() })

/** The channels of a run built from a launch schema and scope list. */
export const launched = (): Channels => ({
  cdk: template(),
  cfn: template({ launch: true }),
  terraform: plan({ launch: true }),
  launch: { schema: SCHEMA_TEXT, scopes: SCOPES },
})

export const models = (run: Channels): ChannelModel[] => {
  const options = { launch: run.launch }
  return [
    reduceCloudFormation(run.cdk, 'cdk', REGION, DEPLOY_ACCOUNT, { ...options, packageDefaultTemplate: run.packageDefaultTemplate }),
    reduceCloudFormation(run.cfn, 'cfn', REGION, undefined, options),
    reduceTerraformShowJson(run.terraform, 'terraform', REGION, DEPLOY_ACCOUNT, options),
  ]
}

export const check = (run: Channels): GateResult => gate(models(run))

/** A planned resource's values, by address. */
export const planned = (p: Plan, address: string): Record<string, unknown> =>
  (p.planned_values.root_module.resources.find((r) => r.address === address) as PlannedResource).values

export const configuredAt = (p: Plan, address: string): ConfiguredResource =>
  p.configuration.root_module.resources.find((r) => r.address === address) as ConfiguredResource

/** Add a resource to a template. */
export const addResource = (t: Template, id: string, type: string, properties: object = {}): void => {
  t.Resources[id] = { Type: type, Properties: properties }
}

/** Add a resource to a plan. */
export const addPlanned = (p: Plan, id: string, type: string, values: Record<string, unknown> = {}): void => {
  p.planned_values.root_module.resources.push({ address: `${type}.${id}`, type, values })
}

/** Rewrite the existence-check grant's statements in a plan. */
export const planGrant = (p: Plan, change: (statements: GrantStatement[]) => void): void => {
  const values = planned(p, 'aws_iam_role_policy.existence_check')
  const document = JSON.parse(values.policy as string) as { Statement: GrantStatement[] }
  change(document.Statement)
  values.policy = JSON.stringify(document)
}

export const templateGrant = (t: Template): GrantStatement[] =>
  at<GrantStatement[]>(t.Resources, 'ExistenceCheck.Properties.PolicyDocument.Statement')

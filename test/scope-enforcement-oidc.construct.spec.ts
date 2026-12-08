/**
 * The scope-enforcement template for an OIDC issuer on each channel's output: the construct synthesized with a
 * mapping, the published one-click template, and the module as applied against a mocked provider.
 */
import * as fs from 'fs'
import * as path from 'path'
import { execFileSync } from 'child_process'
import * as os from 'os'
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { gate, reduceCloudFormation, reduceTerraformShowJson } from '@apiable/parity-gate'
import {
  AUTHORIZER_NAME,
  GeneratedLaunchValues,
  LaunchValuesInput,
  ScopeEnforcementOidc,
  ScopeEnforcementOidcProps,
  launchValues,
  policyStatement,
} from '@apiable/cdk-scope-enforcement-oidc'
import { DEFAULT_APIABLE_EGRESS_CIDR } from '../lib/gateway-role/launch-stack-url'
import { SCOPE_ENFORCEMENT_OIDC as ROW } from './support/parity-channels'
import { mayCall, refusedParameters } from './support/role-decision'
import { publishedTemplatePath, publishedVersion } from './support/published-template'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cedar = require('@cedar-policy/cedar-wasm/nodejs')

const REPO = path.join(__dirname, '..')
const read = (file: string): string => fs.readFileSync(path.join(REPO, file), 'utf8')
const json = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'))

interface Refusal {
  name: string
  input: LaunchValuesInput
  message: string
}
interface Accepted {
  name: string
  input: LaunchValuesInput
  launchValues: GeneratedLaunchValues
}
const examples: { refusals: Refusal[]; accepted: Accepted[] } = JSON.parse(read('lib/scope-enforcement-oidc/examples.json'))
const inputs = JSON.parse(read('test/fixtures/parity-gate/scope-enforcement-oidc-inputs.json'))
const published = (): any => json(publishedTemplatePath('apiable-scope-enforcement-oidc'))
const terraform = (): any => json(ROW.tfFixture)

const props = (extra: Partial<ScopeEnforcementOidcProps> = {}): ScopeEnforcementOidcProps => ({
  mapping: inputs.mapping,
  issuerUrl: inputs.issuer_url,
  restApiId: inputs.rest_api_id,
  gatewayRoleName: inputs.gateway_role_name,
  ...extra,
})

const synth = (extra: Partial<ScopeEnforcementOidcProps> = {}, stackName = 'enforcement'): any => {
  const stack = new cdk.Stack(new cdk.App(), stackName, { env: { region: 'eu-central-1', account: '111111111111' } })
  new ScopeEnforcementOidc(stack, 'Enforcement', props(extra))
  return Template.fromStack(stack).toJSON()
}

const ofType = (template: any, type: string): any[] =>
  Object.values<any>(template.Resources).filter((resource) => resource.Type === type)
const only = (template: any, type: string): any => {
  const found = ofType(template, type)
  expect(found).toHaveLength(1)
  return found[0]
}

describe('inputs', () => {
  // contract: S1
  it('takes the same inputs in every channel, with the claim and the address defaulted alike', () => {
    expect(Object.keys(published().Parameters)).toEqual([
      'CedarSchema',
      'ScopeList',
      'IssuerUrl',
      'RestApiId',
      'PrincipalClaim',
      'GatewayRoleName',
      'ApiableEgressCidr',
      'CacheTtlSeconds',
      'LogRetentionDays',
      'RequireApiKey',
    ])
    const variables = [...read('terraform/apiable-scope-enforcement-oidc/variables.tf').matchAll(/^variable "(\w+)"/gm)].map((m) => m[1])
    expect(variables).toEqual(['mapping', 'issuer_url', 'rest_api_id', 'principal_claim', 'gateway_role_name', 'egress_cidr', 'cache_ttl_seconds', 'log_retention_days', 'require_api_key'])
    expect(published().Parameters.PrincipalClaim.Default).toBe('client_id')
    expect(only(synth(), 'AWS::Lambda::Function').Properties.Environment.Variables.PRINCIPAL_CLAIM).toBe('client_id')
    expect(terraform().configuration.root_module.variables.principal_claim.default).toBe('client_id')
  })

  // contract: S1
  it('uses scope names exactly as written', () => {
    const statements = ofType(synth({ mapping: [{ method: 'GET', path: '/a', scope: 'My.Scope' }] }), 'AWS::VerifiedPermissions::Policy')
    expect(statements.map((p) => p.Properties.Definition.Static.Statement)).toEqual([policyStatement('My.Scope')])
  })

  // contract: S2, S3
  it.each<Refusal>(examples.refusals)('the construct and the generator refuse $name with its message', ({ input, message }) => {
    expect(() => launchValues(input)).toThrow(message)
    expect(() => synth({ mapping: input.mapping, issuerUrl: input.issuerUrl })).toThrow(message)
  })

  // contract: S3, S27
  it.each<Accepted>(examples.accepted)('builds $name as its expected launch values', ({ input, launchValues: expected }) => {
    expect(launchValues(input)).toEqual(expected)
    const template = synth({ mapping: input.mapping, issuerUrl: input.issuerUrl })
    expect(only(template, 'AWS::VerifiedPermissions::PolicyStore').Properties.Schema.CedarJson).toBe(expected.CedarSchema)
    expect(ofType(template, 'AWS::VerifiedPermissions::Policy').map((p) => p.Properties.Definition.Static.Statement)).toEqual(
      expected.ScopeList.split(',').map(policyStatement),
    )
  })

  const launch = (parameters: Record<string, string> = {}): string[] => {
    const values = examples.accepted[0].launchValues
    const { ScopeList, ...rest } = {
      CedarSchema: values.CedarSchema,
      ScopeList: values.ScopeList,
      IssuerUrl: inputs.issuer_url,
      RestApiId: inputs.rest_api_id,
      GatewayRoleName: inputs.gateway_role_name,
      ...parameters,
    }
    const template = published()
    const { ScopeList: scopeList, ...others } = template.Parameters
    // CloudFormation applies a list parameter's pattern to each item.
    const items = ScopeList.split(',').filter((item: string) => !new RegExp(`^(?:${scopeList.AllowedPattern})$`).test(item))
    return [...refusedParameters({ Parameters: others }, rest), ...items.map(() => 'ScopeList: an item does not match')]
  }

  // contract: S2, S3
  it('the one-click template accepts generated values', () => {
    expect(launch()).toEqual([])
  })

  it('the one-click template takes a cache time from 0 to 3600 seconds and a CloudWatch retention period', () => {
    expect(launch({ CacheTtlSeconds: '0', LogRetentionDays: '365' })).toEqual([])
    expect(launch({ CacheTtlSeconds: '3601' })).toEqual(['CacheTtlSeconds: above 3600'])
    expect(launch({ LogRetentionDays: '45' })).toEqual([expect.stringContaining('LogRetentionDays: not one of')])
  })

  // contract: S2, S3, S4
  it.each([
    ['an http issuer', { IssuerUrl: 'http://issuer.example.com' }, 'IssuerUrl'],
    ['an empty scope list', { ScopeList: '' }, 'ScopeList'],
    ['an empty scope', { ScopeList: 'a,,b' }, 'ScopeList'],
    ['a scope that would close the quoted name', { ScopeList: 'a")}||true;//' }, 'ScopeList'],
    ['a schema over the cap', { CedarSchema: 'x'.repeat(4097) }, 'CedarSchema'],
    ['an address that is not one range', { ApiableEgressCidr: '203.0.113.4' }, 'ApiableEgressCidr'],
  ])('the one-click template refuses %s, naming the input', (_name, parameters, input) => {
    expect(launch(parameters)).toEqual([expect.stringContaining(`${input}:`)])
    expect(published().Parameters[input].ConstraintDescription).toBeDefined()
  })

  // contract: S4
  it("names and defaults Apiable's address as the gateway role does, with no way to leave the grant out", () => {
    const gatewayRole = json(publishedTemplatePath('apiable-gateway-role')).Parameters.ApiableEgressCidr
    expect(published().Parameters.ApiableEgressCidr).toMatchObject({ Default: gatewayRole.Default, AllowedPattern: gatewayRole.AllowedPattern })
    expect(terraform().configuration.root_module.variables.egress_cidr.default).toBe(DEFAULT_APIABLE_EGRESS_CIDR)
    expect(() => synth({ egressCidr: '203.0.113.4' })).toThrow('egressCidr must be one IPv4 CIDR block')
    expect(published().Resources.ExistenceCheckPolicy.Condition).toBeUndefined()
    expect(read('terraform/apiable-scope-enforcement-oidc/main.tf')).not.toMatch(/count\s*=/)
  })
})

describe('what the stack creates', () => {
  // contract: S5
  it('holds exactly its resources, and changes no method', () => {
    const types = Object.values<any>(synth().Resources).map((resource) => resource.Type)
    expect([...types].sort()).toEqual(
      [
        'AWS::ApiGateway::Authorizer',
        'AWS::IAM::Policy',
        'AWS::IAM::Policy',
        'AWS::IAM::Policy',
        'AWS::IAM::Role',
        'AWS::Lambda::Function',
        'AWS::Lambda::Permission',
        'AWS::Logs::LogGroup',
        'AWS::VerifiedPermissions::Policy',
        'AWS::VerifiedPermissions::Policy',
        'AWS::VerifiedPermissions::Policy',
        'AWS::VerifiedPermissions::PolicyStore',
      ].sort(),
    )
  })

  // contract: S5
  it('keys the authorizer on credential, method and route, cached for 300 seconds, under its fixed name', () => {
    for (const template of [synth(), synth({ gatewayRoleName: 'another' }, 'another-stack'), published()]) {
      const ttl = template.Parameters?.CacheTtlSeconds === undefined ? 300 : { Ref: 'CacheTtlSeconds' }
      expect(only(template, 'AWS::ApiGateway::Authorizer').Properties).toMatchObject({
        Name: 'apiable-scope-enforcement-oidc',
        Type: 'REQUEST',
        IdentitySource: 'method.request.header.Authorization,context.httpMethod,context.resourcePath',
        AuthorizerResultTtlInSeconds: ttl,
      })
      expect(only(template, 'AWS::Lambda::Function').Properties.Runtime).toBe('nodejs22.x')
      expect(template.Outputs.AuthorizerId.Description).toContain(AUTHORIZER_NAME)
    }
    const planned = terraform().planned_values.root_module.resources.find((r: any) => r.type === 'aws_api_gateway_authorizer')
    expect(planned.values.name).toBe(AUTHORIZER_NAME)
  })

  it('lets the provider set the cache time from 0 to 3600 seconds, for the gateway and the function alike', () => {
    const template = synth({ cacheTtlSeconds: 0 })
    expect(only(template, 'AWS::ApiGateway::Authorizer').Properties.AuthorizerResultTtlInSeconds).toBe(0)
    expect(only(template, 'AWS::Lambda::Function').Properties.Environment.Variables.CACHE_TTL_SECONDS).toBe('0')
    for (const [i, cacheTtlSeconds] of [-1, 3601, 1.5].entries()) {
      expect(() => synth({ cacheTtlSeconds }, `ttl-${i}`)).toThrow('cacheTtlSeconds')
    }
    const launch = published()
    expect(launch.Parameters.CacheTtlSeconds).toMatchObject({ Type: 'Number', Default: 300, MinValue: 0, MaxValue: 3600 })
    expect(only(launch, 'AWS::Lambda::Function').Properties.Environment.Variables.CACHE_TTL_SECONDS).toEqual({ Ref: 'CacheTtlSeconds' })
  })

  it('lets the customer require a usage plan key, off by default, in every channel', () => {
    expect(only(synth(), 'AWS::Lambda::Function').Properties.Environment.Variables.REQUIRE_USAGE_KEY).toBe('false')
    expect(only(synth({ requireApiKey: true }, 'require-key'), 'AWS::Lambda::Function').Properties.Environment.Variables.REQUIRE_USAGE_KEY).toBe('true')
    const launch = published()
    expect(launch.Parameters.RequireApiKey).toMatchObject({ Type: 'String', Default: 'false', AllowedValues: ['false', 'true'] })
    expect(only(launch, 'AWS::Lambda::Function').Properties.Environment.Variables.REQUIRE_USAGE_KEY).toEqual({ Ref: 'RequireApiKey' })
    expect(read('terraform/apiable-scope-enforcement-oidc/variables.tf')).toMatch(/variable "require_api_key" \{[^}]*type\s*=\s*bool[^}]*default\s*=\s*false/)
    expect(read('terraform/apiable-scope-enforcement-oidc/main.tf')).toMatch(/REQUIRE_USAGE_KEY\s*=\s*tostring\(var\.require_api_key\)/)
  })

  it("keeps the function's log for a set time and removes it with the stack", () => {
    const group = only(synth(), 'AWS::Logs::LogGroup')
    expect(group.Properties.RetentionInDays).toBe(90)
    expect(group.DeletionPolicy ?? 'Delete').toBe('Delete')
    expect(() => synth({ logRetentionDays: 45 }, 'retention-45')).toThrow('logRetentionDays')
  })

  // contract: S5
  it('outputs the ids under one name each, and the instructions for every method, later ones included', () => {
    for (const template of [synth(), published()]) {
      expect(Object.keys(template.Outputs).sort()).toEqual(
        ['AuthorizerId', 'ConsoleSteps', 'EveryOtherMethod', 'ListMethodsCommand', 'OpenApiSecurity', 'PolicyStoreArn', 'PolicyStoreId'].sort(),
      )
      expect(JSON.stringify(template.Outputs.EveryOtherMethod)).toMatch(/every other method.*added later.*deployed to its stage.*after each change/)
      expect(JSON.stringify(template.Outputs.ListMethodsCommand)).toContain('aws apigateway get-resources')
    }
    expect(Object.keys(terraform().configuration.root_module.outputs)).toEqual(
      expect.arrayContaining(['policy_store_id', 'policy_store_arn', 'authorizer_id', 'every_other_method', 'list_methods_command']),
    )
  })

  // contract: S5, S6
  it('makes a strict store with no identity source, whose schema and rules pass strict validation', () => {
    const template = synth()
    const store = only(template, 'AWS::VerifiedPermissions::PolicyStore').Properties
    expect(store.ValidationSettings).toEqual({ Mode: 'STRICT' })
    expect(JSON.stringify(template)).not.toContain('IdentitySource::')
    const rules = ofType(template, 'AWS::VerifiedPermissions::Policy').map((p, i) => [`p${i}`, p.Properties.Definition.Static.Statement])
    const result = cedar.validate({
      validationSettings: { mode: 'strict' },
      schema: JSON.parse(store.Schema.CedarJson),
      policies: { staticPolicies: Object.fromEntries(rules) },
    })
    expect(result).toMatchObject({ type: 'success', validationErrors: [] })
  })

  // contract: S6
  it('has one rule per scope, each permitting its own group only to a caller holding the scope', () => {
    const rules = ofType(synth(), 'AWS::VerifiedPermissions::Policy').map((p) => p.Properties.Definition.Static.Statement)
    expect(rules).toEqual(
      ['invoices:read', 'orders:read', 'orders:write'].map(
        (scope) => `permit(principal, action in ScopeEnforcement::Action::"${scope}", resource) when { context.scopes.contains("${scope}") };`,
      ),
    )
    const loop = published().Resources['Fn::ForEach::Scopes']
    expect(loop[1]).toEqual({ Ref: 'ScopeList' })
    const statement = loop[2]['ScopePolicy&{Scope}'].Properties.Definition.Static.Statement
    // The scope is placed by reference, so a name holding `${...}` is never substituted into.
    expect(JSON.stringify(statement)).not.toContain('Fn::Sub')
    const text = statement['Fn::Join'][1].map((part: any) => (typeof part === 'string' ? part : 'a:b')).join('')
    expect(text).toBe(policyStatement('a:b'))
  })
})

/** The identity documents of each channel, with this stack's store and this account written out. */
const STORE = 'arn:aws:verifiedpermissions:eu-central-1:111111111111:policy-store/PSexample'
const LOGS = `arn:aws:logs:eu-central-1:111111111111:log-group:/aws/lambda/apiable-scope-oidc-${inputs.rest_api_id}:*`
const API_ARN = `arn:aws:execute-api:eu-central-1:111111111111:${inputs.rest_api_id}`

const resolve = (value: any): any => {
  if (Array.isArray(value)) return value.map(resolve)
  if (typeof value !== 'object' || value === null) return value
  if (value.Ref !== undefined) {
    const known: Record<string, string> = {
      'AWS::Region': 'eu-central-1',
      'AWS::AccountId': '111111111111',
      RestApiId: inputs.rest_api_id,
      GatewayRoleName: inputs.gateway_role_name,
      ApiableEgressCidr: DEFAULT_APIABLE_EGRESS_CIDR,
      AuthorizerRole: 'authorizer-role',
      Authorizer: 'authorizer-id',
    }
    return known[value.Ref] ?? value.Ref
  }
  if (value['Fn::Join'] !== undefined) return resolve(value['Fn::Join'][1]).join(value['Fn::Join'][0])
  if (value['Fn::GetAtt'] !== undefined) {
    const [logical, attribute] = value['Fn::GetAtt']
    if (attribute === 'Arn' && logical === 'PolicyStore') return STORE
    // A log group's ARN, as CloudFormation gives it, ends in `:*`.
    if (attribute === 'Arn' && logical === 'AuthorizerLogGroup') return LOGS
    return value['Fn::GetAtt'].join('.')
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]))
}

interface Identities {
  readonly functionRole: unknown[]
  readonly gatewayRole: unknown
  readonly invoke: { principal: string; sourceArn: string }
}

const merge = (documents: any[]) => ({ Statement: documents.flatMap((document) => document.Statement) })

const fromTemplate = (template: any): Identities => {
  const policies = ofType(template, 'AWS::IAM::Policy').map((p) => resolve(p.Properties))
  const gateway = policies.filter((p) => p.Roles[0] === inputs.gateway_role_name)
  expect(gateway).toHaveLength(1)
  const permission = resolve(only(template, 'AWS::Lambda::Permission').Properties)
  return {
    functionRole: policies.filter((p) => p.Roles[0] === 'authorizer-role').map((p) => p.PolicyDocument),
    gatewayRole: gateway[0].PolicyDocument,
    invoke: { principal: permission.Principal, sourceArn: permission.SourceArn },
  }
}

const fromPlan = (): Identities => {
  const resources = terraform().planned_values.root_module.resources
  const policy = (name: string) => JSON.parse(resources.find((r: any) => r.address === `aws_iam_role_policy.${name}`).values.policy)
  const permission = resources.find((r: any) => r.type === 'aws_lambda_permission').values
  return {
    functionRole: [policy('decide'), policy('logs')],
    gatewayRole: policy('existence_check'),
    invoke: { principal: permission.principal, sourceArn: permission.source_arn },
  }
}

describe.each<[string, () => Identities, string]>([
  ['construct', () => fromTemplate(synth()), STORE],
  ['one-click template', () => fromTemplate(published()), STORE],
  ['module', fromPlan, STORE],
])('permissions from the %s', (_channel, identities, store) => {
  const call = (action: string, resource: string, sourceIp?: string) => ({ action, resource, principalAccount: '111111111111', sourceIp })
  const otherStore = store.replace('PSexample', 'PSother')

  // contract: S10, S11
  it('lets the function ask this store for decisions and write its own logs, and nothing else', () => {
    const role = merge(identities().functionRole as any[])
    expect(mayCall(role, call('verifiedpermissions:IsAuthorized', store))).toBe(true)
    expect(mayCall(role, call('logs:PutLogEvents', LOGS.replace('*', 'log-stream:x')))).toBe(true)
    for (const [action, resource] of [
      ['verifiedpermissions:IsAuthorized', otherStore],
      ['verifiedpermissions:IsAuthorizedWithToken', store],
      ['verifiedpermissions:CreatePolicy', store],
      ['verifiedpermissions:IsAuthorized', '*'],
      ['logs:PutLogEvents', 'arn:aws:logs:eu-central-1:111111111111:log-group:/aws/lambda/other:*'],
      ['sts:AssumeRole', 'arn:aws:iam::111111111111:role/other'],
    ]) {
      expect([action, resource, mayCall(role, call(action, resource))]).toEqual([action, resource, false])
    }
  })

  // contract: S11, S24
  it("lets the gateway role read this store only, from Apiable's address only", () => {
    const grant = identities().gatewayRole as any
    const inside = DEFAULT_APIABLE_EGRESS_CIDR.split('/')[0]
    expect(grant.Statement).toHaveLength(1)
    expect(mayCall(grant, call('verifiedpermissions:GetPolicyStore', store, inside))).toBe(true)
    for (const [action, resource, ip] of [
      ['verifiedpermissions:GetPolicyStore', store, '203.0.113.9'],
      ['verifiedpermissions:GetPolicyStore', store, undefined],
      ['verifiedpermissions:GetPolicyStore', otherStore, inside],
      ['verifiedpermissions:GetPolicyStore', '*', inside],
      ['verifiedpermissions:IsAuthorized', store, inside],
      ['verifiedpermissions:ListPolicyStores', store, inside],
    ]) {
      expect(mayCall(grant, call(action as string, resource as string, ip))).toBe(false)
    }
  })

  // contract: S11
  it("lets only this API's authorizer run the function", () => {
    const { principal, sourceArn } = identities().invoke
    expect(principal).toBe('apigateway.amazonaws.com')
    expect(sourceArn).toBe(`${API_ARN}/authorizers/authorizer-id`)
    expect(sourceArn).not.toContain('*')
  })
})

it('carries no account number in any published source', () => {
  // contract: S10
  for (const text of [
    JSON.stringify(published()),
    read('terraform/apiable-scope-enforcement-oidc/main.tf'),
    read('lib/scope-enforcement-oidc/scope-enforcement-oidc.ts'),
  ]) {
    expect(text).not.toMatch(/\b\d{12}\b/)
  }
})

describe('the release check', () => {
  const synthRow = (): unknown => Template.fromStack(ROW.buildCdk(new cdk.App())).toJSON()
  const channels = (drift: { cfn?: (t: any) => void; terraform?: (p: any) => void } = {}) => {
    const cfn = published()
    const plan = terraform()
    drift.cfn?.(cfn)
    drift.terraform?.(plan)
    return gate([
      reduceCloudFormation(synthRow(), 'cdk', ROW.cfnRegion, ROW.tfDeployAccount, ROW.options?.cdk),
      reduceCloudFormation(cfn, 'cfn', ROW.cfnRegion, undefined, ROW.options?.cfn),
      reduceTerraformShowJson(plan, 'terraform', ROW.tfRegion, ROW.tfDeployAccount, ROW.options?.terraform),
    ])
  }
  const planned = (plan: any, address: string): any =>
    plan.planned_values.root_module.resources.find((r: any) => r.address === address).values
  const rewrite = (values: any, change: (document: any) => void): void => {
    const document = JSON.parse(values.policy)
    change(document.Statement[0])
    values.policy = JSON.stringify(document)
  }

  // contract: S26
  it('passes the three channels as built', () => {
    expect(channels().divergences).toEqual([])
  })

  // contract: S26
  it.each<[string, Parameters<typeof channels>[0]]>([
    ['a rule', { cfn: (t) => void (t.Resources['Fn::ForEach::Scopes'][2]['ScopePolicy&{Scope}'].Properties.Definition.Static.Statement = 'permit(principal, action, resource);') }],
    ['the schema', { terraform: (p) => void (planned(p, 'aws_verifiedpermissions_schema.this').definition = [{ value: '{"ScopeEnforcement":{"actions":{},"entityTypes":{}}}' }]) }],
    ["the authorizer's key", { cfn: (t) => void (t.Resources.Authorizer.Properties.IdentitySource = 'method.request.header.Authorization') }],
    ["the authorizer's cache time", { terraform: (p) => void (planned(p, 'aws_api_gateway_authorizer.authorizer').authorizer_result_ttl_in_seconds = 3600) }],
    ["the function role's permissions", { cfn: (t) => void (t.Resources.AuthorizerDecisionPolicy.Properties.PolicyDocument.Statement[0].Resource = '*') }],
    ['who may run the function', { terraform: (p) => void (planned(p, 'aws_lambda_permission.invoke').source_arn = 'arn:aws:execute-api:eu-central-1:111111111111:*') }],
    ["another API's authorizer", { cfn: (t) => void (t.Resources.AuthorizerInvokePermission.Properties.SourceArn['Fn::Join'][1][5] = 'otherapi') }],
    ["the grant's address condition", { terraform: (p) => rewrite(planned(p, 'aws_iam_role_policy.existence_check'), (s) => delete s.Condition) }],
    ["the grant's store", { cfn: (t) => void (t.Resources.ExistenceCheckPolicy.Properties.PolicyDocument.Statement[0].Resource = '*') }],
    ['a resource it cannot compare', { cfn: (t) => void (t.Resources.Extra = { Type: 'AWS::SQS::Queue', Properties: {} }) }],
    [
      'a schema the module does not build from its mapping',
      { terraform: (p) => void (p.configuration.root_module.resources.find((r: any) => r.type === 'aws_verifiedpermissions_schema').expressions.definition.value = { constant_value: 'fixed' }) },
    ],
  ])('fails when one channel differs in %s', (_name, drift) => {
    expect(channels(drift).passed).toBe(false)
  })

  // contract: S26
  it('requires provider 5.100 or later within major 5, and is validated by the release check', () => {
    expect(read('terraform/apiable-scope-enforcement-oidc/versions.tf')).toContain('version = "~> 5.100"')
    const workflow = read('.github/workflows/parity-gate.yml')
    expect(workflow).toContain('working-directory: terraform/apiable-scope-enforcement-oidc')
    expect(workflow).toContain('node scripts/scope-enforcement-tf-examples.mjs')
    expect(workflow).toContain('node scripts/scope-enforcement-tf-show.mjs')
  })
})

describe('publication', () => {
  const version = publishedVersion('apiable-scope-enforcement-oidc')
  const dist = path.join(REPO, 'dist/launchstack/apiable-scope-enforcement-oidc', version)

  const unzipped = (archive: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-enforcement-zip-'))
    execFileSync('python3', ['-I', '-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', path.join(dist, archive), dir])
    return dir
  }

  // contract: S27
  it('builds the template, the code, the module and the mapping check at one version', () => {
    for (const artifact of ['template.yaml', 'authorizer.zip', 'terraform.zip', 'generator.zip']) {
      expect(fs.existsSync(path.join(dist, artifact))).toBe(true)
    }
    expect(only(published(), 'AWS::Lambda::Function').Properties.Code).toEqual({
      S3Bucket: 'apiable-launchstack-templates',
      S3Key: `apiable-scope-enforcement-oidc/${version}/authorizer.zip`,
    })
    expect(fs.existsSync(path.join(unzipped('authorizer.zip'), 'node_modules/jose/package.json'))).toBe(true)
  })

  // contract: S27
  it('publishes a mapping check that gives every example its expected answer exactly', () => {
    const dir = unzipped('generator.zip')
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const check = require(path.join(dir, 'mapping.js'))
    const shipped = json(path.join(dir, 'examples.json'))
    expect(shipped.version).toBe(version)
    expect(check.AUTHORIZER_NAME).toBe('apiable-scope-enforcement-oidc')
    expect(shipped.authorizerName).toBe(check.AUTHORIZER_NAME)
    for (const { input, message } of shipped.refusals) expect(() => check.launchValues(input)).toThrow(message)
    for (const { input, launchValues: expected } of shipped.accepted) expect(check.launchValues(input)).toEqual(expected)
  })

  // contract: S27
  it('ships the same function code in the module as in the published archive', () => {
    const files = (root: string): string[] =>
      fs
        .readdirSync(root, { withFileTypes: true })
        .flatMap((entry) => (entry.isDirectory() ? files(path.join(root, entry.name)) : [path.join(root, entry.name)]))
    const asset = path.join(REPO, 'lib/assets/lambdas/scope-enforcement-oidc')
    const module = path.join(REPO, 'terraform/apiable-scope-enforcement-oidc/lambda')
    const relative = (root: string) => files(root).map((file) => path.relative(root, file)).sort()
    expect(relative(module)).toEqual(relative(asset))
    for (const file of relative(asset)) expect(fs.readFileSync(path.join(module, file)).equals(fs.readFileSync(path.join(asset, file)))).toBe(true)
  })

  // contract: S27
  it('tags the store, the role and the function with their channel identity', () => {
    for (const template of [synth(), published()]) {
      for (const [type, id] of [
        ['AWS::VerifiedPermissions::PolicyStore', 'apiable-scope-enforcement-oidc-store'],
        ['AWS::IAM::Role', 'apiable-scope-enforcement-oidc-role'],
        ['AWS::Lambda::Function', 'apiable-scope-enforcement-oidc-fn'],
      ]) {
        expect(only(template, type).Properties.Tags).toContainEqual({ Key: 'apiable:logical-id', Value: id })
      }
    }
  })
})

describe('what the documents say', () => {
  const flat = (file: string): string => read(file).replace(/\s+/g, ' ')
  const own = 'lib/scope-enforcement-oidc/README.md'
  const mapMode = 'lib/lambda-authorizer/README.md'

  // contract: S25, S28
  it('says the template adds a grant to the gateway role, and what launching it needs', () => {
    expect(published().Description).toContain('Adds a grant to your Apiable gateway role')
    expect(published().Description).toContain('deleting the stack removes it')
    expect(flat(own)).toContain('iam:PutRolePolicy')
  })

  // contract: S2, S21, S28
  it.each([own, mapMode])('%s discloses what is protected and how long an answer is kept', (file) => {
    const text = flat(file)
    for (const phrase of [
      'apiable-scope-enforcement-oidc',
      'deployed to its stage',
      'aws apigateway get-resources',
      'cached for 300 seconds per token, method and route',
      'takes effect within 300 seconds',
      'shorter-lived tokens',
    ]) {
      expect(text).toContain(phrase)
    }
    expect(text).toMatch(/added (to the API )?later/)
    expect(text).toMatch(/does not ask the issuer whether a token was revoked/)
    expect(text).not.toContain('disableRollback')
  })

  // contract: S21, S28
  it('names what is outside its protection, and gives the confirmed issuer rows', () => {
    const text = flat(own)
    expect(text).toContain('CORS preflight `OPTIONS` included')
    expect(text).toContain('| Keycloak | `azp` | `scope`, a string | confirmed against a real token |')
    expect(text).toContain('| Duende IdentityServer | `client_id` | `scope`, an array | confirmed against a real token |')
    expect(text).toContain('| Amazon Cognito | `client_id` | `scope`, a string | confirmed against a real token |')
  })

  // contract: S29
  it.each([own, mapMode])('%s says map mode remains supported', (file) => {
    expect(flat(file)).toMatch(/[Mm]ap mode.*remains supported/)
  })
})

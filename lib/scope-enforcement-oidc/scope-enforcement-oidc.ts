import * as cdk from 'aws-cdk-lib'
import { CfnOutput, CfnParameter, CfnResource } from 'aws-cdk-lib'
import { Construct } from 'constructs'
import * as fs from 'fs'
import * as path from 'path'
import { CIDR_PATTERN, CIDR_PATTERN_SOURCE, DEFAULT_APIABLE_EGRESS_CIDR } from '../gateway-role/launch-stack-url'
import {
  CEDAR_SCHEMA_PARAMETER,
  EGRESS_PIN_PARAMETER,
  REST_API_ID_PARAMETER,
  SCOPE_LIST_PARAMETER,
} from '../parity-gate/canonical'
import {
  AUTHORIZER_NAME,
  ISSUER_PATTERN_SOURCE,
  MappingEntry,
  SCHEMA_CAP,
  SCOPE_NAMESPACE,
  SCOPE_PATTERN_SOURCE,
  assertIssuerUrl,
  buildMapping,
  policyStatement,
} from './mapping'
import { CONSTRUCT_NAME, DEFAULT_LAUNCHSTACK_BUCKET, launchStackCodeKey } from './launch-stack-url'

export const AUTHORIZER_TYPE = 'REQUEST'
export const AUTHORIZER_IDENTITY_SOURCES = 'method.request.header.Authorization,context.httpMethod,context.resourcePath'
export const AUTHORIZER_TTL_SECONDS = 300
export const MAX_AUTHORIZER_TTL_SECONDS = 3600
export const LOG_RETENTION_DAYS = 90
export const LOG_RETENTION_CHOICES = [7, 14, 30, 60, 90, 180, 365, 731, 1827, 3653]
export const FUNCTION_TIMEOUT_SECONDS = 10

export const STORE_LOGICAL_ID_TAG = 'apiable-scope-enforcement-oidc-store'
export const ROLE_LOGICAL_ID_TAG = 'apiable-scope-enforcement-oidc-role'
export const FUNCTION_LOGICAL_ID_TAG = 'apiable-scope-enforcement-oidc-fn'

const DECLARED_ID_TAG = 'apiable:logical-id'
const FUNCTION_NAME_PREFIX = 'apiable-scope-oidc-'
const DEFAULT_PRINCIPAL_CLAIM = 'client_id'

const CONSTRUCT_VERSION: string = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version

export interface ScopeEnforcementOidcProps {
  /** Which scope each method and route needs. Scope names are used exactly as written. */
  readonly mapping: readonly MappingEntry[]
  /** The OIDC issuer of the access tokens, an absolute https URL. */
  readonly issuerUrl: string
  /** The REST API the authorizer is added to. */
  readonly restApiId: string
  /** Name (not ARN) of the Apiable gateway role that is granted a read of the policy store. */
  readonly gatewayRoleName: string
  /** The token claim that names the client; defaults to `client_id`. */
  readonly principalClaim?: string
  /** Address range the gateway role's grant is limited to; defaults to Apiable's published address. */
  readonly egressCidr?: string
  /** Seconds an answer is cached, by the gateway and inside the function; 0 to 3600, 0 caches nothing. Defaults to 300. */
  readonly cacheTtlSeconds?: number
  /** Days the function's log is kept; one of CloudWatch's retention periods. Defaults to 90. */
  readonly logRetentionDays?: number
  /** Refuse (403) a verified, allowed token that has no `apiable_api_key` claim. Defaults to false. */
  readonly requireApiKey?: boolean
}

/** What the resources are built from, once the two ways of stating the rules are told apart. */
interface StackInputs {
  readonly schema: string
  /** Written-out scopes, or the launch parameter the one-click template loops over. */
  readonly scopes: readonly string[] | { readonly parameter: string }
  readonly issuerUrl: string
  readonly restApiId: string
  readonly gatewayRoleName: string
  readonly principalClaim: string
  readonly egressCidr: string
  readonly cacheTtlSeconds: number | string
  readonly logRetentionDays: number | string
  /** 'true' or 'false', or the launch parameter's value. */
  readonly requireApiKey: string
}

const staticPolicy = (statement: unknown): Record<string, unknown> => ({
  Type: 'AWS::VerifiedPermissions::Policy',
  Properties: {
    PolicyStoreId: { 'Fn::GetAtt': ['PolicyStore', 'PolicyStoreId'] },
    Definition: { Static: { Statement: statement } },
  },
})

/** The rule of the loop's scope. `Ref`, never `Fn::Sub`: a scope holding `${...}` stays as written. */
const loopStatement = { 'Fn::Join': ['', splitAtScope(policyStatement('\u0000'))] }

function splitAtScope(statement: string): unknown[] {
  return statement.split('\u0000').flatMap((text, i) => (i === 0 ? [text] : [{ Ref: 'Scope' }, text]))
}

/** One rule per entry of a launch list: a `Fn::ForEach` fragment, which has no CDK resource of its own. */
class ScopeLoop extends cdk.CfnElement {
  constructor(
    scope: Construct,
    id: string,
    private readonly listParameter: string,
  ) {
    super(scope, id)
  }

  public _toCloudFormation(): object {
    return {
      Resources: {
        'Fn::ForEach::Scopes': ['Scope', { Ref: this.listParameter }, { 'ScopePolicy&{Scope}': staticPolicy(loopStatement) }],
      },
    }
  }
}

const methodInstructions = (restApiId: string): Record<string, { value: string; description: string }> => ({
  OpenApiSecurity: {
    description: 'OpenAPI settings for each method the authorizer guards',
    value: `security: [{"${AUTHORIZER_NAME}": [], "api_key": []}] with the API property x-amazon-apigateway-api-key-source: AUTHORIZER`,
  },
  ConsoleSteps: {
    description: 'Console steps for each method the authorizer guards',
    value: `API Gateway, API ${restApiId}: set API key source to AUTHORIZER. For each method in your mapping: Method request, Authorization = ${AUTHORIZER_NAME}, API key required = true. Then deploy the API to its stage.`,
  },
  EveryOtherMethod: {
    description: 'Every method your mapping does not name must be attached too',
    value: `Attach every other method of the API, those your mapping does not name, to ${AUTHORIZER_NAME}: it refuses them. This includes every method added later: a new method is not protected until it is attached to this authorizer and the API is deployed to its stage. Run the listing command after each change.`,
  },
  ListMethodsCommand: {
    description: 'Read-only command that lists the methods of the API',
    value: `aws apigateway get-resources --rest-api-id ${restApiId} --embed methods`,
  },
})

const buildResources = (scope: Construct, inputs: StackInputs) => {
  const stack = cdk.Stack.of(scope)
  const { region, account } = stack
  const resource = (id: string, type: string, properties: Record<string, unknown>): CfnResource => {
    const created = new CfnResource(scope, id, { type, properties })
    created.overrideLogicalId(id)
    return created
  }
  const tags = (value: string) => [{ Key: DECLARED_ID_TAG, Value: value }]

  const store = resource('PolicyStore', 'AWS::VerifiedPermissions::PolicyStore', {
    ValidationSettings: { Mode: 'STRICT' },
    Schema: { CedarJson: inputs.schema },
    Description: `Scope enforcement for the REST API ${inputs.restApiId}`,
    Tags: tags(STORE_LOGICAL_ID_TAG),
  })
  const storeId = store.getAtt('PolicyStoreId').toString()
  const storeArn = store.getAtt('Arn').toString()

  if (Array.isArray(inputs.scopes)) {
    inputs.scopes.forEach((name: string, i: number) => {
      resource(`ScopePolicy${i}`, 'AWS::VerifiedPermissions::Policy', {
        PolicyStoreId: storeId,
        Definition: { Static: { Statement: policyStatement(name) } },
      })
    })
  } else {
    stack.templateOptions.transforms = ['AWS::LanguageExtensions']
    new ScopeLoop(scope, 'Scopes', (inputs.scopes as { parameter: string }).parameter)
  }

  const role = resource('AuthorizerRole', 'AWS::IAM::Role', {
    AssumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    },
    Tags: tags(ROLE_LOGICAL_ID_TAG),
  })
  const functionName = `${FUNCTION_NAME_PREFIX}${inputs.restApiId}`
  const rolePolicy = (id: string, name: string, statement: Record<string, unknown>): CfnResource =>
    resource(id, 'AWS::IAM::Policy', {
      PolicyName: name,
      Roles: [role.ref],
      PolicyDocument: { Version: '2012-10-17', Statement: [statement] },
    })
  const decide = rolePolicy('AuthorizerDecisionPolicy', 'decide', {
    Effect: 'Allow',
    Action: 'verifiedpermissions:IsAuthorized',
    Resource: storeArn,
  })
  // Created by the stack, so its retention is set and it goes with the stack.
  const logGroup = resource('AuthorizerLogGroup', 'AWS::Logs::LogGroup', {
    LogGroupName: `/aws/lambda/${functionName}`,
    RetentionInDays: inputs.logRetentionDays,
  })
  const logs = rolePolicy('AuthorizerLogsPolicy', 'logs', {
    Effect: 'Allow',
    Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
    // The group's ARN ends in `:*`, so it covers the group's streams.
    Resource: logGroup.getAtt('Arn').toString(),
  })

  const fn = resource('AuthorizerFunction', 'AWS::Lambda::Function', {
    FunctionName: functionName,
    Runtime: 'nodejs22.x',
    Handler: 'index.handler',
    Role: role.getAtt('Arn').toString(),
    // Too large to inline, so the code is fetched from the public, write-once launch-stack store.
    Code: { S3Bucket: DEFAULT_LAUNCHSTACK_BUCKET, S3Key: launchStackCodeKey(CONSTRUCT_VERSION) },
    Timeout: FUNCTION_TIMEOUT_SECONDS,
    MemorySize: 256,
    Environment: {
      Variables: {
        ISSUER_URL: inputs.issuerUrl,
        PRINCIPAL_CLAIM: inputs.principalClaim,
        POLICY_STORE_ID: storeId,
        CACHE_TTL_SECONDS: String(inputs.cacheTtlSeconds),
        REQUIRE_USAGE_KEY: inputs.requireApiKey,
      },
    },
    Tags: tags(FUNCTION_LOGICAL_ID_TAG),
  })
  fn.addDependency(decide)
  fn.addDependency(logs)
  fn.addDependency(logGroup)

  const authorizer = resource('Authorizer', 'AWS::ApiGateway::Authorizer', {
    Name: AUTHORIZER_NAME,
    RestApiId: inputs.restApiId,
    Type: AUTHORIZER_TYPE,
    IdentitySource: AUTHORIZER_IDENTITY_SOURCES,
    AuthorizerResultTtlInSeconds: inputs.cacheTtlSeconds,
    AuthorizerUri: `arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/${fn.getAtt('Arn').toString()}/invocations`,
  })
  const authorizerId = authorizer.ref

  resource('AuthorizerInvokePermission', 'AWS::Lambda::Permission', {
    Action: 'lambda:InvokeFunction',
    FunctionName: fn.ref,
    Principal: 'apigateway.amazonaws.com',
    // This authorizer of this API only: no other API can borrow the function.
    SourceArn: `arn:aws:execute-api:${region}:${account}:${inputs.restApiId}/authorizers/${authorizerId}`,
  })

  resource('ExistenceCheckPolicy', 'AWS::IAM::Policy', {
    PolicyName: `apiable-scope-check-${storeId}`,
    Roles: [inputs.gatewayRoleName],
    PolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: 'verifiedpermissions:GetPolicyStore',
          Resource: storeArn,
          Condition: { IpAddress: { 'aws:SourceIp': inputs.egressCidr } },
        },
      ],
    },
  })

  const output = (id: string, value: string, description: string): void => {
    new CfnOutput(scope, id, { value, description }).overrideLogicalId(id)
  }
  output('PolicyStoreId', storeId, 'Id of the Verified Permissions policy store')
  output('PolicyStoreArn', storeArn, 'ARN of the Verified Permissions policy store')
  output('AuthorizerId', authorizerId, `Id of the authorizer named ${AUTHORIZER_NAME}`)
  for (const [id, { value, description }] of Object.entries(methodInstructions(inputs.restApiId))) {
    output(id, value, description)
  }

  return { policyStoreId: storeId, policyStoreArn: storeArn, authorizerId }
}

/**
 * Scope enforcement per method and route on an existing REST API, for access tokens from an OIDC issuer. A small
 * REQUEST authorizer verifies the token and Amazon Verified Permissions decides from one rule per scope. It changes no
 * method: the per-method settings are outputs.
 */
export class ScopeEnforcementOidc extends Construct {
  public readonly policyStoreId: string
  public readonly policyStoreArn: string
  public readonly authorizerId: string

  constructor(scope: Construct, id: string, props: ScopeEnforcementOidcProps) {
    super(scope, id)
    if (!cdk.Token.isUnresolved(props.issuerUrl)) assertIssuerUrl(props.issuerUrl)
    if (!props.restApiId) throw new Error('restApiId is required')
    if (!props.gatewayRoleName) throw new Error('gatewayRoleName is required')
    const egressCidr = props.egressCidr ?? DEFAULT_APIABLE_EGRESS_CIDR
    if (!CIDR_PATTERN.test(egressCidr)) {
      throw new Error('egressCidr must be one IPv4 CIDR block, for example 203.0.113.4/32')
    }
    const principalClaim = props.principalClaim ?? DEFAULT_PRINCIPAL_CLAIM
    if (principalClaim === '') throw new Error('principalClaim must not be empty')
    const cacheTtlSeconds = props.cacheTtlSeconds ?? AUTHORIZER_TTL_SECONDS
    if (!Number.isInteger(cacheTtlSeconds) || cacheTtlSeconds < 0 || cacheTtlSeconds > MAX_AUTHORIZER_TTL_SECONDS) {
      throw new Error(`cacheTtlSeconds must be a whole number from 0 to ${MAX_AUTHORIZER_TTL_SECONDS}`)
    }
    const logRetentionDays = props.logRetentionDays ?? LOG_RETENTION_DAYS
    if (!LOG_RETENTION_CHOICES.includes(logRetentionDays)) {
      throw new Error(`logRetentionDays must be one of ${LOG_RETENTION_CHOICES.join(', ')}`)
    }

    const built = buildMapping(props.mapping)
    const created = buildResources(this, {
      schema: built.schema,
      scopes: built.scopes,
      issuerUrl: props.issuerUrl,
      restApiId: props.restApiId,
      gatewayRoleName: props.gatewayRoleName,
      principalClaim,
      egressCidr,
      cacheTtlSeconds,
      logRetentionDays,
      requireApiKey: String(props.requireApiKey ?? false),
    })
    this.policyStoreId = created.policyStoreId
    this.policyStoreArn = created.policyStoreArn
    this.authorizerId = created.authorizerId
  }
}

/**
 * The one-click template. It takes the generated schema and scope list, never the mapping, so that one published
 * template serves every mapping.
 */
export class ScopeEnforcementOidcStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps = {}) {
    super(scope, id, props)

    const parameter = (name: string, props: cdk.CfnParameterProps): CfnParameter => {
      const created = new CfnParameter(this, name, props)
      created.overrideLogicalId(name)
      return created
    }
    const schema = parameter(CEDAR_SCHEMA_PARAMETER, {
      type: 'String',
      minLength: 1,
      maxLength: SCHEMA_CAP,
      description: 'Cedar schema generated from your route-to-scope mapping',
      constraintDescription: `CedarSchema must be a Cedar JSON schema of at most ${SCHEMA_CAP} characters (4 KB)`,
    })
    parameter(SCOPE_LIST_PARAMETER, {
      type: 'CommaDelimitedList',
      allowedPattern: SCOPE_PATTERN_SOURCE,
      description: 'The scopes of your mapping, generated with the schema; one rule is made for each',
      constraintDescription: 'ScopeList must be one or more scope names without spaces, quotation marks, backslashes or empty items',
    })
    const issuer = parameter('IssuerUrl', {
      type: 'String',
      allowedPattern: ISSUER_PATTERN_SOURCE,
      description: 'OIDC issuer of the access tokens',
      constraintDescription: 'IssuerUrl must be an absolute https:// URL',
    })
    const restApiId = parameter(REST_API_ID_PARAMETER, {
      type: 'String',
      allowedPattern: '^[a-z0-9]+$',
      description: 'Id of the REST API the authorizer is added to',
      constraintDescription: 'RestApiId must be the id of an API Gateway REST API',
    })
    const principalClaim = parameter('PrincipalClaim', {
      type: 'String',
      default: DEFAULT_PRINCIPAL_CLAIM,
      minLength: 1,
      description: 'Token claim that names the client',
    })
    const gatewayRoleName = parameter('GatewayRoleName', {
      type: 'String',
      allowedPattern: '^[A-Za-z0-9+=,.@_-]{1,64}$',
      description: 'Name (not ARN) of your Apiable gateway role',
      constraintDescription: 'GatewayRoleName must be a role name, not an ARN',
    })
    const egress = parameter(EGRESS_PIN_PARAMETER, {
      type: 'String',
      default: DEFAULT_APIABLE_EGRESS_CIDR,
      allowedPattern: CIDR_PATTERN_SOURCE,
      description: 'CIDR Apiable calls from; the grant on the gateway role is limited to it',
      constraintDescription: 'must be an IPv4 CIDR block, for example 203.0.113.4/32',
    })

    const cacheTtl = parameter('CacheTtlSeconds', {
      type: 'Number',
      default: AUTHORIZER_TTL_SECONDS,
      minValue: 0,
      maxValue: MAX_AUTHORIZER_TTL_SECONDS,
      description: 'Seconds an answer is cached, by the gateway and inside the function; 0 caches nothing',
      constraintDescription: `CacheTtlSeconds must be from 0 to ${MAX_AUTHORIZER_TTL_SECONDS}`,
    })
    const retention = parameter('LogRetentionDays', {
      type: 'Number',
      default: LOG_RETENTION_DAYS,
      allowedValues: LOG_RETENTION_CHOICES.map(String),
      description: "Days the authorizer's log is kept",
    })

    const requireApiKey = parameter('RequireApiKey', {
      type: 'String',
      default: 'false',
      allowedValues: ['false', 'true'],
      description: 'true refuses a token that has no apiable_api_key claim; false lets it through without a usage plan key',
    })

    buildResources(this, {
      schema: schema.valueAsString,
      scopes: { parameter: SCOPE_LIST_PARAMETER },
      issuerUrl: issuer.valueAsString,
      restApiId: restApiId.valueAsString,
      gatewayRoleName: gatewayRoleName.valueAsString,
      principalClaim: principalClaim.valueAsString,
      egressCidr: egress.valueAsString,
      cacheTtlSeconds: cacheTtl.valueAsString,
      logRetentionDays: retention.valueAsString,
      requireApiKey: requireApiKey.valueAsString,
    })
  }
}

export const buildPublishedStack = (app: cdk.App): ScopeEnforcementOidcStack =>
  new ScopeEnforcementOidcStack(app, CONSTRUCT_NAME, {
    description:
      `Apiable scope enforcement per method and route (${SCOPE_NAMESPACE}) for an OIDC issuer, decided by Amazon Verified Permissions. ` +
      'Adds a grant to your Apiable gateway role to read the policy store; deleting the stack removes it. Leave rollback on when you launch.',
    analyticsReporting: false,
    synthesizer: new cdk.DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
  })

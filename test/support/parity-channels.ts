import * as fs from 'fs'
import * as path from 'path'
import * as cdk from 'aws-cdk-lib'
import { buildPublishedStack as buildGatewayRoleStack } from '@apiable/cdk-gateway-role'
import { buildPublishedStack as buildCognitoPoolRoleStack } from '@apiable/cdk-cognito-pool-role'
import { buildPublishedStack as buildLogsBucketStack } from '@apiable/cdk-logs-bucket'
import { buildPublishedStack as buildCognitoPoolStack } from '@apiable/cdk-cognito-pool'
import { buildPublishedStack as buildLambdaAuthorizerStack } from '@apiable/cdk-lambda-authorizer'
import { buildPublishedStack as buildUsageLogsStreamStack, buildPublishedTokensStack as buildUsageTokensStreamStack } from '@apiable/cdk-usagelogs-stream'
import { buildPublishedStack as buildUsageEventsStack } from '@apiable/cdk-usage-events'
import { ScopeEnforcementOidc, launchValues } from '@apiable/cdk-scope-enforcement-oidc'
import type { ReduceOptions } from '@apiable/parity-gate'
import { publishedTemplatePath } from './published-template'

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'parity-gate')

/** Where each channel of one construct comes from, and the arguments its reducers take. */
export interface ParityChannelRow {
  readonly construct: string
  readonly buildCdk: (app: cdk.App) => cdk.Stack
  readonly publishedCfn: string
  readonly tfFixture: string
  readonly tfRegion: string
  /** The launch values and bindings of a construct whose rules are launch inputs, per channel. */
  readonly options?: Readonly<Partial<Record<'cdk' | 'cfn' | 'terraform', ReduceOptions>>>
  /** Region handed to the CDK and published-CFN reducers; unset where that construct's spec reduces them region-less. */
  readonly cfnRegion?: string
  /** The committed fixture's deploying account (CI regenerates it credentialed), so its tenant root tokenises like AWS::AccountId. */
  readonly tfDeployAccount?: string
}

export const GATEWAY_ROLE: ParityChannelRow = {
  construct: 'apiable-gateway-role',
  buildCdk: (app) => buildGatewayRoleStack(app),
  publishedCfn: publishedTemplatePath('apiable-gateway-role'),
  tfFixture: path.join(FIXTURES, 'terraform-gateway-role-show.json'),
  tfRegion: 'eu-central-1',
}

export const COGNITO_POOL_ROLE: ParityChannelRow = {
  construct: 'apiable-cognito-pool-role',
  buildCdk: (app) => buildCognitoPoolRoleStack(app),
  publishedCfn: publishedTemplatePath('apiable-cognito-pool-role'),
  tfFixture: path.join(FIXTURES, 'terraform-cognito-pool-role-show.json'),
  tfRegion: 'eu-central-1',
}

export const LOGS_BUCKET: ParityChannelRow = {
  construct: 'apiable-logs-bucket',
  buildCdk: (app) => buildLogsBucketStack(app),
  publishedCfn: publishedTemplatePath('apiable-logs-bucket'),
  tfFixture: path.join(FIXTURES, 'terraform-logs-bucket-show.json'),
  tfRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

export const COGNITO_POOL: ParityChannelRow = {
  construct: 'apiable-cognito-pool',
  buildCdk: (app) => buildCognitoPoolStack(app),
  publishedCfn: publishedTemplatePath('apiable-cognito-pool'),
  tfFixture: path.join(FIXTURES, 'terraform-cognito-pool-show.json'),
  tfRegion: 'eu-central-1',
  cfnRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

export const LAMBDA_AUTHORIZER: ParityChannelRow = {
  construct: 'apiable-lambda-authorizer',
  buildCdk: (app) => buildLambdaAuthorizerStack(app),
  publishedCfn: publishedTemplatePath('apiable-lambda-authorizer'),
  tfFixture: path.join(FIXTURES, 'terraform-lambda-authorizer-show.json'),
  tfRegion: 'eu-central-1',
  cfnRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

export const USAGELOGS_STREAM: ParityChannelRow = {
  construct: 'apiable-usagelogs-stream',
  buildCdk: (app) => buildUsageLogsStreamStack(app),
  publishedCfn: publishedTemplatePath('apiable-usagelogs-stream'),
  tfFixture: path.join(FIXTURES, 'terraform-usagelogs-stream-show.json'),
  tfRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

export const USAGETOKENS_STREAM: ParityChannelRow = {
  construct: 'apiable-usagetokens-stream',
  buildCdk: (app) => buildUsageTokensStreamStack(app),
  publishedCfn: publishedTemplatePath('apiable-usagetokens-stream'),
  tfFixture: path.join(FIXTURES, 'terraform-usagetokens-stream-show.json'),
  tfRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

export const USAGE_EVENTS: ParityChannelRow = {
  construct: 'apiable-usage-events',
  buildCdk: (app) => buildUsageEventsStack(app),
  publishedCfn: publishedTemplatePath('apiable-usage-events'),
  tfFixture: path.join(FIXTURES, 'terraform-usage-events-show.json'),
  tfRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
}

const SCOPE_INPUTS = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'scope-enforcement-oidc-inputs.json'), 'utf8'))
const SCOPE_LAUNCH = launchValues({ mapping: SCOPE_INPUTS.mapping, issuerUrl: SCOPE_INPUTS.issuer_url })
const SCOPE_OPTIONS: ReduceOptions = {
  launch: { schema: SCOPE_LAUNCH.CedarSchema, scopes: SCOPE_LAUNCH.ScopeList.split(',') },
  restApiId: SCOPE_INPUTS.rest_api_id,
}

export const SCOPE_ENFORCEMENT_OIDC: ParityChannelRow = {
  construct: 'apiable-scope-enforcement-oidc',
  buildCdk: (app) => {
    const stack = new cdk.Stack(app, 'scope-enforcement-oidc', { env: { region: 'eu-central-1', account: '111111111111' } })
    new ScopeEnforcementOidc(stack, 'Enforcement', {
      mapping: SCOPE_INPUTS.mapping,
      issuerUrl: SCOPE_INPUTS.issuer_url,
      restApiId: SCOPE_INPUTS.rest_api_id,
      gatewayRoleName: SCOPE_INPUTS.gateway_role_name,
    })
    return stack
  },
  publishedCfn: publishedTemplatePath('apiable-scope-enforcement-oidc'),
  // CI sets this to a plan it has just built from the module, in place of the committed one.
  tfFixture: process.env.SCOPE_ENFORCEMENT_TF_SHOW ?? path.join(FIXTURES, 'terraform-scope-enforcement-oidc-show.json'),
  tfRegion: 'eu-central-1',
  cfnRegion: 'eu-central-1',
  tfDeployAccount: '111111111111',
  options: { cdk: SCOPE_OPTIONS, cfn: SCOPE_OPTIONS, terraform: { ...SCOPE_OPTIONS, mappingInput: 'mapping' } },
}

export const PARITY_CHANNELS: readonly ParityChannelRow[] = [
  GATEWAY_ROLE,
  COGNITO_POOL_ROLE,
  LOGS_BUCKET,
  COGNITO_POOL,
  LAMBDA_AUTHORIZER,
  USAGELOGS_STREAM,
  USAGETOKENS_STREAM,
  USAGE_EVENTS,
  SCOPE_ENFORCEMENT_OIDC,
]

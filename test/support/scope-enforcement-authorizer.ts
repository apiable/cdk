/**
 * Runs the scope-enforcement authorizer as a module: the real handler and the token library vendored beside it, an issuer
 * whose discovery document and keys are served by a stubbed `fetch`, and a stand-in for Verified Permissions that puts
 * each request to the real Cedar engine with the schema and rules of the synthesized stack.
 */
import { constants, createHmac, generateKeyPairSync, KeyObject, sign } from 'crypto'
import * as path from 'path'
import * as cdk from 'aws-cdk-lib'
import { Template } from 'aws-cdk-lib/assertions'
import { ScopeEnforcementOidc, MappingEntry } from '@apiable/cdk-scope-enforcement-oidc'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cedar = require('@cedar-policy/cedar-wasm/nodejs')

export const ISSUER = 'https://issuer.example.com/realms/demo'
export const JWKS_URI = `${ISSUER}/protocol/keys`
export const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`
export const API_ID = 'abc123'
export const METHOD_ARN_BASE = `arn:aws:execute-api:eu-central-1:111111111111:${API_ID}/prod`

const route = (method: string, p: string, scope: string): MappingEntry => ({ method, path: p, scope })

/** The test mapping: a read and a write scope for one resource, and another resource's scope. */
export const MAPPING: readonly MappingEntry[] = [
  route('GET', '/orders/{proxy+}', 'orders:read'),
  route('HEAD', '/orders/{proxy+}', 'orders:read'),
  route('POST', '/orders/{proxy+}', 'orders:write'),
  route('PUT', '/orders/{proxy+}', 'orders:write'),
  route('DELETE', '/orders/{proxy+}', 'orders:write'),
  route('GET', '/invoices/{id}', 'invoices:read'),
]

export const synthStack = (mapping: readonly MappingEntry[] = MAPPING): Record<string, any> => {
  const stack = new cdk.Stack(new cdk.App(), 'authorizer', { env: { region: 'eu-central-1', account: '111111111111' } })
  new ScopeEnforcementOidc(stack, 'Enforcement', { mapping, issuerUrl: ISSUER, restApiId: API_ID, gatewayRoleName: 'gateway-role' })
  return Template.fromStack(stack).toJSON()
}

const rulesOf = (template: Record<string, any>): { schema: unknown; policies: Record<string, string> } => {
  const resources = Object.entries<any>(template.Resources)
  const store = resources.find(([, r]) => r.Type === 'AWS::VerifiedPermissions::PolicyStore')!
  const policies = resources
    .filter(([, r]) => r.Type === 'AWS::VerifiedPermissions::Policy')
    .map(([id, r]) => [id, r.Properties.Definition.Static.Statement] as const)
  return { schema: JSON.parse(store[1].Properties.Schema.CedarJson), policies: Object.fromEntries(policies) }
}

export interface DecisionInput {
  policyStoreId: string
  principal: { entityType: string; entityId: string }
  action: { actionType: string; actionId: string }
  resource: { entityType: string; entityId: string }
  context: { contextMap: { scopes: { set: { string: string }[] } } }
}

export interface Keys {
  readonly privateKey: KeyObject
  readonly publicKey: KeyObject
  readonly kid: string
}

export const keyPair = (kid: string): Keys => ({ ...generateKeyPairSync('rsa', { modulusLength: 2048 }), kid })

export type Algorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256' | 'PS384' | 'PS512' | 'ES256' | 'ES384' | 'ES512' | 'EdDSA'

/** A key pair of the kind the algorithm signs with. */
export const keyPairFor = (alg: Algorithm, kid: string): Keys => {
  if (alg === 'EdDSA') return { ...generateKeyPairSync('ed25519'), kid }
  if (!alg.startsWith('ES')) return keyPair(kid)
  const namedCurve = { ES256: 'prime256v1', ES384: 'secp384r1', ES512: 'secp521r1' }[alg as 'ES256']
  return { ...generateKeyPairSync('ec', { namedCurve }), kid }
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

export const now = (): number => Math.floor(Date.now() / 1000)

export const claims = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISSUER,
  exp: now() + 600,
  client_id: 'client-1',
  apiable_api_key: 'key-for-client-1',
  ...extra,
})

export const signed = (alg: Algorithm, keys: Keys, payload: Record<string, unknown>, header: Record<string, unknown> = {}): string => {
  const input = `${encode({ alg, typ: 'JWT', kid: keys.kid, ...header })}.${encode(payload)}`
  const digest = alg === 'EdDSA' ? null : `sha${alg.slice(2)}`
  const padding = alg.startsWith('PS') ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}
  const signature = sign(digest, Buffer.from(input), { key: keys.privateKey, dsaEncoding: 'ieee-p1363', ...padding })
  return `${input}.${signature.toString('base64url')}`
}

export const rs256 = (keys: Keys, payload: Record<string, unknown>, header: Record<string, unknown> = {}): string =>
  signed('RS256', keys, payload, header)

export const unsigned = (payload: Record<string, unknown>, kid: string): string =>
  `${encode({ alg: 'none', kid })}.${encode(payload)}.`

/** An HMAC token whose shared secret is the issuer's public key. */
export const hmacWithPublicKey = (keys: Keys, payload: Record<string, unknown>): string => {
  const input = `${encode({ alg: 'HS256', kid: keys.kid })}.${encode(payload)}`
  const secret = keys.publicKey.export({ type: 'spki', format: 'pem' }) as string
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`
}

const jwk = (keys: Keys): Record<string, unknown> => ({ ...keys.publicKey.export({ format: 'jwk' }), kid: keys.kid, use: 'sig' })

export interface Served {
  readonly status?: number
  readonly body?: string
  readonly location?: string
}

export interface Authorizer {
  /** What each address answers; change it to break the issuer. An address not listed is unreachable. */
  readonly served: Record<string, Served>
  readonly fetched: string[]
  readonly decisions: DecisionInput[]
  readonly lines: () => Record<string, any>[]
  /** Set to make the decision service fail with an error of this name. */
  decisionError?: string
  call(token: string | undefined, method?: string, resourcePath?: string, requestPath?: string): Promise<any>
}

export const publishedKeys = (...keys: Keys[]): Served => ({ body: JSON.stringify({ keys: keys.map(jwk) }) })

export const issuerDocuments = (keys: Keys, issuer: string = ISSUER): Record<string, Served> => ({
  [DISCOVERY]: { body: JSON.stringify({ issuer, jwks_uri: JWKS_URI }) },
  [JWKS_URI]: publishedKeys(keys),
})

/** A freshly started authorizer, as one new container runs it. */
export const startAuthorizer = (keys: Keys, env: Record<string, string> = {}): Authorizer => {
  const template = synthStack()
  const served = issuerDocuments(keys)
  const fetched: string[] = []
  const decisions: DecisionInput[] = []
  const logged: string[] = []
  const state: { decisionError?: string } = {}
  let requests = 0

  global.fetch = jest.fn(async (url: string) => {
    fetched.push(url)
    const answer = served[url]
    if (answer === undefined) throw new TypeError('fetch failed')
    const body = new TextEncoder().encode(answer.body ?? '')
    return {
      status: answer.status ?? 200,
      headers: { get: (name: string) => (name === 'location' ? answer.location ?? null : null) },
      arrayBuffer: async () => body.buffer,
    }
  }) as unknown as typeof fetch
  jest.spyOn(console, 'log').mockImplementation((line: string) => void logged.push(line))

  Object.assign(process.env, { ISSUER_URL: ISSUER, PRINCIPAL_CLAIM: 'client_id', POLICY_STORE_ID: 'PSexample', REQUIRE_USAGE_KEY: 'false', CACHE_TTL_SECONDS: '300', ...env })

  let handler: (event: unknown) => Promise<any> = async () => undefined
  jest.isolateModules(() => {
    jest.doMock(
      '@aws-sdk/client-verifiedpermissions',
      () => ({
        IsAuthorizedCommand: class {
          constructor(readonly input: DecisionInput) {}
        },
        VerifiedPermissionsClient: class {
          async send({ input }: { input: DecisionInput }) {
            if (state.decisionError !== undefined) {
              throw Object.assign(new Error('the decision service failed'), { name: state.decisionError })
            }
            decisions.push(input)
            return decideWithCedar(template, input)
          }
        },
      }),
      { virtual: true },
    )
    handler = require('../../lib/assets/lambdas/scope-enforcement-oidc/index.mjs').handler
  })

  return {
    served,
    fetched,
    decisions,
    lines: () => logged.map((line) => JSON.parse(line)),
    set decisionError(name: string | undefined) {
      state.decisionError = name
    },
    call(token, method = 'GET', resourcePath = '/orders/{proxy+}', requestPath = '/orders/42') {
      return handler({
        methodArn: `${METHOD_ARN_BASE}/${method}${requestPath}`,
        headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
        requestContext: { httpMethod: method, resourcePath, apiId: API_ID, requestId: `request-${++requests}` },
      })
    },
  }
}

const decideWithCedar = (template: Record<string, any>, input: DecisionInput) => {
  const { schema, policies } = rulesOf(template)
  const result = cedar.isAuthorized({
    principal: { type: input.principal.entityType, id: input.principal.entityId },
    action: { type: input.action.actionType, id: input.action.actionId },
    resource: { type: input.resource.entityType, id: input.resource.entityId },
    context: { scopes: input.context.contextMap.scopes.set.map((entry) => entry.string) },
    policies: { staticPolicies: policies },
    // The schema's action groups, as the service reads them. An action it does not name belongs to none.
    entities: Object.entries<any>((schema as any).ScopeEnforcement.actions).map(([id, action]) => ({
      uid: { type: 'ScopeEnforcement::Action', id },
      attrs: {},
      parents: (action.memberOf ?? []).map((group: { id: string }) => ({ type: 'ScopeEnforcement::Action', id: group.id })),
    })),
  })
  if (result.type !== 'success') throw new Error(JSON.stringify(result.errors))
  return {
    decision: result.response.decision === 'allow' ? 'ALLOW' : 'DENY',
    determiningPolicies: result.response.diagnostics.reason.map((policyId: string) => ({ policyId })),
    errors: result.response.diagnostics.errors,
  }
}

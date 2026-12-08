/**
 * Live checks of the scope-enforcement template for an OIDC issuer, through a deployed gateway. They need a real,
 * non-production AWS account and issuers under the operator's control, so the `.live.spec.ts` name keeps them out of
 * `npm test` and CI. Run with `SCOPE_ENFORCEMENT_LIVE=<config.json> npm run test:live`; without it every check is a
 * documented no-op that asserts nothing about AWS.
 *
 * Set-up: a REST API with the routes `/orders/{proxy+}` (GET, HEAD, POST, PUT, DELETE, and OPTIONS left unmapped),
 * `/orders-archive` (GET), `/invoices/{id}` (GET), `/invoices/{id}/lines` (GET), `/reports` (GET, and HEAD left
 * unmapped) and `/health` (GET, a route the mapping never names), API keys
 * required, with a usage plan. Launch the published one-click template with the values of the mapping check for
 * MAPPING below, attach every method by following the stack's outputs, and deploy the stage. Do this twice: for an
 * issuer writing `scope` as a string and for one writing it as an array, both able to add `apiable_api_key`.
 *
 * config.json: { "deployments": [{ "name": "...", "url": "https://.../stage", "tokens": {
 *   "read", "readWrite", "none", "extended", "containing", "otherCase", "noKey", "allScopes",
 *   "expired", "notYetValid", "otherIssuer" } }] }
 *
 * By hand, in the same account (printed by the test of the same name):
 *   S2 to S4: launch the published template with an http issuer, an empty scope list, `a,,b`, a scope holding a
 *     quotation mark, a schema over 4096 characters and an address without a prefix length: each is refused before
 *     anything is created, naming the input. Then with a schema the service refuses, and a scope list that disagrees
 *     with the schema: the stack fails and rolls back, leaving nothing, the gateway-role policy included. If a list
 *     item with a quotation mark is NOT refused at launch, CloudFormation does not apply the pattern per item.
 *   S15: a stack on https://demo.duendesoftware.com mapping one route to a scope its `m2m` client holds; call it with
 *     a real token and read the authorizer's log line: decision ALLOW.
 *   S19: `aws apigateway get-usage` shows the call counted against the key named in the token.
 *   S25: `aws iam list-role-policies` on the gateway role shows the grant after create and not after delete.
 *   Also record: whether a second authorizer of the same name is accepted on one API, and the latency figures.
 */
import { createHmac, generateKeyPairSync, sign } from 'crypto'
import * as fs from 'fs'
import { launchValues } from '@apiable/cdk-scope-enforcement-oidc'

const MAPPING = [
  { method: 'GET', path: '/orders/{proxy+}', scope: 'orders:read' },
  { method: 'HEAD', path: '/orders/{proxy+}', scope: 'orders:read' },
  { method: 'POST', path: '/orders/{proxy+}', scope: 'orders:write' },
  { method: 'PUT', path: '/orders/{proxy+}', scope: 'orders:write' },
  { method: 'DELETE', path: '/orders/{proxy+}', scope: 'orders:write' },
  { method: 'GET', path: '/orders-archive', scope: 'archive:read' },
  { method: 'GET', path: '/invoices/{id}', scope: 'orders:read' },
  { method: 'GET', path: '/invoices/{id}/lines', scope: 'invoices:read' },
  { method: 'GET', path: '/reports', scope: 'reports:read' },
]

interface Deployment {
  name: string
  url: string
  tokens: Record<string, string>
}

const config: { deployments: Deployment[] } | undefined =
  process.env.SCOPE_ENFORCEMENT_LIVE === undefined
    ? undefined
    : JSON.parse(fs.readFileSync(process.env.SCOPE_ENFORCEMENT_LIVE, 'utf8'))

type Call = readonly [method: string, path: string]
const READ: Call[] = [['GET', '/orders/1'], ['HEAD', '/orders/1']]
const WRITE: Call[] = [['POST', '/orders/1'], ['PUT', '/orders/1'], ['DELETE', '/orders/1']]
const OTHER: Call[] = [['GET', '/invoices/1/lines'], ['GET', '/reports']]
const EVERY_CALL = [...READ, ...WRITE, ...OTHER]

const status = async (deployment: Deployment, [method, path]: Call, token?: string): Promise<number> => {
  const headers: Record<string, string> = token === undefined ? {} : { Authorization: `Bearer ${token}` }
  return (await fetch(`${deployment.url}${path}`, { method, headers })).status
}

const statuses = (deployment: Deployment, calls: Call[], token?: string): Promise<number[]> =>
  Promise.all(calls.map((call) => status(deployment, call, token)))

const all = (calls: Call[], expected: number): number[] => calls.map(() => expected)

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
const part = (token: string, i: number): any => JSON.parse(Buffer.from(token.split('.')[i], 'base64url').toString())

/** Forgeries of a valid token: each claims what the original does. */
const forged = async (token: string): Promise<string[]> => {
  const header = part(token, 0)
  const claims = part(token, 1)
  const [, body, signature] = token.split('.')
  const issuer = String(claims.iss).replace(/\/$/, '')
  const discovery: any = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json()
  const keys: any = await (await fetch(discovery.jwks_uri)).json()
  const published = keys.keys.find((key: any) => key.kid === header.kid)
  const { createPublicKey } = await import('crypto')
  const secret = createPublicKey({ key: published, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string
  const own = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const signed = (head: object): string => {
    const input = `${encode(head)}.${body}`
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), own.privateKey).toString('base64url')}`
  }
  const hmacInput = `${encode({ alg: 'HS256', kid: header.kid })}.${body}`
  return [
    `${encode(header)}.${encode({ ...claims, client_id: 'someone-else' })}.${signature}`,
    `${encode({ alg: 'none' })}.${body}.`,
    `${hmacInput}.${createHmac('sha256', secret).update(hmacInput).digest('base64url')}`,
    signed({ ...header, kid: 'not-published' }),
    signed({ ...header, jwk: own.publicKey.export({ format: 'jwk' }), jku: 'https://forger.example.com/keys' }),
  ]
}

const live = (title: string, check: (deployment: Deployment) => Promise<void>): void => {
  it(title, async () => {
    if (config === undefined) {
      // eslint-disable-next-line no-console
      console.log('manual hand-off: set SCOPE_ENFORCEMENT_LIVE as described in the header of this spec')
      return
    }
    expect(config.deployments).toHaveLength(2)
    for (const deployment of config.deployments) await check(deployment)
  }, 120_000)
}

describe('scope enforcement for an OIDC issuer: live, through the deployed gateway', () => {
  it('S2, S3, S4, S15, S19, S25: by hand, as the header of this spec says', () => {
    // contract: S2, S3, S4, S15, S19, S25
    // eslint-disable-next-line no-console
    console.log(`manual hand-off: follow "By hand" in the header of this spec; launch values for the mapping:`, launchValues({ mapping: MAPPING, issuerUrl: 'https://issuer.example.com' }))
  })

  // contract: S12
  live('lets each token through exactly where its scopes allow', async (deployment) => {
    const { read, readWrite, extended, containing, otherCase } = deployment.tokens
    expect(await statuses(deployment, READ, read)).toEqual(all(READ, 200))
    expect(await statuses(deployment, [...WRITE, ...OTHER], read)).toEqual(all([...WRITE, ...OTHER], 403))
    expect(await statuses(deployment, [...READ, ...WRITE], readWrite)).toEqual(all([...READ, ...WRITE], 200))
    expect(await statuses(deployment, OTHER, readWrite)).toEqual(all(OTHER, 403))
    for (const token of [extended, containing, otherCase]) {
      expect(await statuses(deployment, EVERY_CALL, token)).toEqual(all(EVERY_CALL, 403))
    }
  })

  // contract: S13
  live('answers 401 to forged and altered tokens on every mapped call', async (deployment) => {
    for (const token of await forged(deployment.tokens.allScopes)) {
      expect(await statuses(deployment, EVERY_CALL, token)).toEqual(all(EVERY_CALL, 401))
    }
  })

  // contract: S14
  live('answers 401 to a missing, expired, not yet valid or foreign token', async (deployment) => {
    const { expired, notYetValid, otherIssuer } = deployment.tokens
    for (const token of [undefined, expired, notYetValid, otherIssuer]) {
      expect(await statuses(deployment, EVERY_CALL, token)).toEqual(all(EVERY_CALL, 401))
    }
  })

  // contract: S17
  live('never lets a cached allow cover another method, route or token', async (deployment) => {
    const { read, none } = deployment.tokens
    expect(await status(deployment, ['GET', '/orders/1'], read)).toBe(200)
    expect(await status(deployment, ['POST', '/orders/1'], read)).toBe(403)
    expect(await status(deployment, ['GET', '/reports'], read)).toBe(403)
    expect(await status(deployment, ['GET', '/orders/1'], none)).toBe(403)
    expect(await status(deployment, ['GET', '/orders/1'])).toBe(401)
  })

  // contract: S18
  live('keeps an allow on a path parameter inside its own route', async (deployment) => {
    const { read } = deployment.tokens
    expect(await status(deployment, ['GET', '/orders/a/b'], read)).toBe(200)
    expect(await status(deployment, ['GET', '/invoices/1'], read)).toBe(200)
    expect(await status(deployment, ['GET', '/orders/other'], read)).toBe(200)
    expect(await status(deployment, ['GET', '/invoices/2'], read)).toBe(200)
    expect(await status(deployment, ['GET', '/orders-archive'], read)).toBe(403)
    expect(await status(deployment, ['GET', '/invoices/1/lines'], read)).toBe(403)
  })

  // contract: S20
  live('never answers success to a token without a usage plan key', async (deployment) => {
    const answer = await status(deployment, ['GET', '/orders/1'], deployment.tokens.noKey)
    // eslint-disable-next-line no-console
    console.log(`S20 ${deployment.name}: the gateway answered ${answer}`)
    expect(answer).toBeGreaterThanOrEqual(400)
  })

  // contract: S21
  live('refuses what the mapping does not name as forbidden', async (deployment) => {
    const unmapped: Call[] = [['OPTIONS', '/orders/1'], ['HEAD', '/reports'], ['GET', '/health']]
    expect(await statuses(deployment, unmapped, deployment.tokens.allScopes)).toEqual(all(unmapped, 403))
    expect(await statuses(deployment, unmapped)).toEqual(all(unmapped, 401))
  })
})

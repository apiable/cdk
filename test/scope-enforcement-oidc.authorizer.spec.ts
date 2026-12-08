/** The scope-enforcement authorizer's own decisions, with the issuer and the decision service stood in. */
import { generateKeyPairSync } from 'crypto'
import { readdirSync, readFileSync, statSync } from 'fs'
import * as path from 'path'
import {
  Algorithm,
  Authorizer,
  DISCOVERY,
  ISSUER,
  JWKS_URI,
  METHOD_ARN_BASE,
  claims,
  hmacWithPublicKey,
  issuerDocuments,
  keyPair,
  keyPairFor,
  now,
  publishedKeys,
  rs256,
  signed,
  startAuthorizer,
  unsigned,
} from './support/scope-enforcement-authorizer'

const keys = keyPair('key-1')
const reader = (extra: Record<string, unknown> = {}) => rs256(keys, claims({ scope: 'orders:read', ...extra }))

const effect = (answer: any): string => answer.policyDocument.Statement[0].Effect
const resourceOf = (answer: any): string => answer.policyDocument.Statement[0].Resource
const unauthenticated = 'Unauthorized'
const ourError = 'AuthorizerFailure'

afterEach(() => jest.restoreAllMocks())

describe("the issuer's keys come from its discovery document", () => {
  // contract: S7
  it('reads the keys address from the discovery document and ignores the audience', async () => {
    const authorizer = startAuthorizer(keys)
    for (const aud of [undefined, 'one', ['two', 'three']]) {
      expect(effect(await authorizer.call(reader({ aud })))).toBe('Allow')
    }
    expect(authorizer.fetched).toEqual([DISCOVERY, JWKS_URI])
  })

  // contract: S7
  it.each([
    ['names the issuer with a trailing slash', { body: JSON.stringify({ issuer: `${ISSUER}/`, jwks_uri: JWKS_URI }) }, 'issuer_mismatch'],
    ['names another host', { body: JSON.stringify({ issuer: 'https://other.example.com', jwks_uri: JWKS_URI }) }, 'issuer_mismatch'],
    ['cannot be fetched', { status: 503 }, 'unreachable'],
    ['is not a document', { body: '<html></html>' }, 'invalid_document'],
    ['names no keys', { body: JSON.stringify({ issuer: ISSUER }) }, 'no_jwks_uri'],
    ['names keys at an insecure address', { body: JSON.stringify({ issuer: ISSUER, jwks_uri: 'http://issuer.example.com/keys' }) }, 'no_jwks_uri'],
    ['redirects to an insecure address', { status: 302, location: 'http://issuer.example.com/discovery' }, 'unreachable'],
  ])('refuses every call as our error when the discovery document %s, and tries again 30 seconds later', async (_name, served, reason) => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[DISCOVERY] = served
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ fault: 'ours', class: 'discovery_failed', reason }))
    expect(authorizer.decisions).toHaveLength(0)

    Object.assign(authorizer.served, issuerDocuments(keys))
    const reads = authorizer.fetched.length
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.fetched).toHaveLength(reads)
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000)
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
  })

  // contract: S7
  it('logs both issuer names for a mismatch', async () => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[DISCOVERY] = { body: JSON.stringify({ issuer: `${ISSUER}/`, jwks_uri: JWKS_URI }) }
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()[0]).toMatchObject({ configuredIssuer: ISSUER, documentIssuer: `${ISSUER}/` })
  })

  // contract: S7
  it('refuses as our error when the keys redirect to an insecure address', async () => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[JWKS_URI] = { status: 301, location: 'http://issuer.example.com/keys' }
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.fetched).not.toContain('http://issuer.example.com/keys')
    expect(authorizer.decisions).toHaveLength(0)
  })

  // contract: S7
  it('refuses as our error when the configured issuer is not secure at start, without fetching it', async () => {
    const authorizer = startAuthorizer(keys, { ISSUER_URL: 'http://issuer.example.com' })
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.fetched).toHaveLength(0)
  })

  // contract: S7
  it('keeps a successful discovery, so a later outage of the document changes nothing', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    delete authorizer.served[DISCOVERY]
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
    expect(authorizer.fetched.filter((url) => url === DISCOVERY)).toHaveLength(1)
  })
})

describe("the caller's scopes", () => {
  const write = (authorizer: Authorizer, extra: Record<string, unknown>) =>
    authorizer.call(rs256(keys, claims(extra)), 'POST')

  // contract: S8
  it.each([
    ['a space-separated string', { scope: 'openid orders:write' }, 'Allow'],
    ['an array', { scope: ['orders:write'] }, 'Allow'],
    ['an scp array when there is no scope', { scp: ['orders:write'] }, 'Allow'],
    ['scp beside a scope without it', { scope: 'orders:read', scp: ['orders:write'] }, 'Deny'],
    ['scp beside a scope that is a number', { scope: 5, scp: ['orders:write'] }, 'Deny'],
    ['an object', { scope: { 'orders:write': true } }, 'Deny'],
    ['an array holding a number', { scope: ['orders:write', 1] }, 'Deny'],
    ['neither claim', {}, 'Deny'],
  ])('reads %s', async (_name, extra, expected) => {
    const authorizer = startAuthorizer(keys)
    expect(effect(await write(authorizer, extra))).toBe(expected)
    expect(authorizer.decisions[0].context.contextMap.scopes.set).toBeDefined()
  })

  // contract: S8
  it.each(['orders:read-all', 'my-orders:read', 'Orders:Read'])('does not count %s as the mapped scope', async (scope) => {
    const authorizer = startAuthorizer(keys)
    expect(effect(await authorizer.call(rs256(keys, claims({ scope }))))).toBe('Deny')
  })
})

describe('the client', () => {
  // contract: S9
  it('is the configured claim, with no fallback', async () => {
    const authorizer = startAuthorizer(keys)
    const withoutClient = reader({ client_id: undefined, azp: 'azp-1', sub: 'sub-1' })
    expect(effect(await authorizer.call(withoutClient))).toBe('Deny')
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ missing: 'principal_claim', action: 'get /orders/{proxy+}' }))
    expect(authorizer.decisions).toHaveLength(0)

    await authorizer.call(reader())
    expect(authorizer.decisions[0].principal).toEqual({ entityType: 'ScopeEnforcement::Client', entityId: 'client-1' })
  })

  // contract: S9
  it('is azp when azp is configured', async () => {
    const authorizer = startAuthorizer(keys, { PRINCIPAL_CLAIM: 'azp' })
    expect(effect(await authorizer.call(reader({ client_id: undefined, azp: 'azp-1' })))).toBe('Allow')
    expect(authorizer.decisions[0].principal.entityId).toBe('azp-1')
    expect(effect(await authorizer.call(reader()))).toBe('Deny')
  })
})

describe("the issuer's signature algorithms", () => {
  const algorithms: Algorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA']

  it.each(algorithms)('verifies a token signed with %s', async (alg) => {
    const issuerKeys = keyPairFor(alg, 'key-1')
    const authorizer = startAuthorizer(issuerKeys)
    expect(effect(await authorizer.call(signed(alg, issuerKeys, claims({ scope: 'orders:read' }))))).toBe('Allow')
  })
})

describe('a token that fails verification', () => {
  const forger = keyPair('key-1')
  const everyScope = claims({ scope: 'orders:read orders:write invoices:read' })
  const [header, , signature] = rs256(keys, everyScope).split('.')
  const edited = `${header}.${Buffer.from(JSON.stringify({ ...everyScope, client_id: 'other' })).toString('base64url')}.${signature}`

  // contract: S23
  it.each([
    ['an expired token', rs256(keys, { ...everyScope, exp: now() - 10 }), 'expired'],
    ['a token without an expiry', rs256(keys, { ...everyScope, exp: undefined }), 'expired'],
    ['a token not yet valid', rs256(keys, { ...everyScope, nbf: now() + 600 }), 'not_yet_valid'],
    ['a token of another issuer', rs256(keys, { ...everyScope, iss: 'https://other.example.com' }), 'wrong_issuer'],
    ['an edited payload', edited, 'bad_signature'],
    ["a forger's own key, carried in the header", rs256(forger, everyScope, { jwk: forger.publicKey.export({ format: 'jwk' }), jku: 'https://forger.example.com/keys' }), 'bad_signature'],
    ['an unsigned token', unsigned(everyScope, 'key-1'), 'unsupported_algorithm'],
    ['a token declaring no algorithm', `${unsigned(everyScope, 'key-1')}${signature}`, 'unsupported_algorithm'],
    ["an HMAC token over the issuer's public key", hmacWithPublicKey(keys, everyScope), 'unsupported_algorithm'],
    ['an unknown key', rs256(keyPair('key-2'), everyScope), 'unknown_key'],
    ['something that is not a token', 'not-a-token', 'malformed'],
    ['a token whose header is not readable', `!!.${edited.split('.')[1]}.${signature}`, 'malformed'],
    ['a token whose expiry is not a number', rs256(keys, { ...everyScope, exp: 'never' }), 'expired'],
    ['a token whose issue time is not a number', rs256(keys, { ...everyScope, iat: 'then' }), 'invalid_claim'],
    ['a token naming no issuer', rs256(keys, { ...everyScope, iss: undefined }), 'wrong_issuer'],
    ['a token listing the issuer among others', rs256(keys, { ...everyScope, iss: [ISSUER, 'https://other.example.com'] }), 'wrong_issuer'],
    ['a token whose not-before is not a number', rs256(keys, { ...everyScope, nbf: 'later' }), 'not_yet_valid'],
    ['a token demanding an unknown header extension', rs256(keys, everyScope, { crit: ['x'], x: 1 }), 'unsupported_algorithm'],
  ])('answers 401 to %s, logs only its class, and asks for no decision', async (_name, token, failure) => {
    const authorizer = startAuthorizer(keys)
    await expect(authorizer.call(token)).rejects.toThrow(unauthenticated)
    expect(authorizer.lines()).toEqual([{ requestId: expect.any(String), class: failure }])
    expect(authorizer.decisions).toHaveLength(0)
    expect(authorizer.fetched.every((url) => url === DISCOVERY || url === JWKS_URI)).toBe(true)
  })

  // contract: S13
  it.each([
    ['declares no algorithm', `${unsigned(everyScope, 'key-1')}${signature}`],
    ["is an HMAC over the issuer's public key", hmacWithPublicKey(keys, everyScope)],
  ])('refuses a token that %s on its algorithm alone, before any key is read', async (_name, token) => {
    const authorizer = startAuthorizer(keys)
    await expect(authorizer.call(token)).rejects.toThrow(unauthenticated)
    expect(authorizer.fetched).toEqual([DISCOVERY])
  })

  // contract: S13
  it('answers 401 to a token naming no key when the issuer publishes several', async () => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[JWKS_URI] = publishedKeys(keys, keyPair('key-2'))
    await expect(authorizer.call(rs256(forger, everyScope, { kid: undefined }))).rejects.toThrow(unauthenticated)
    expect(authorizer.lines()).toEqual([{ requestId: expect.any(String), class: 'unknown_key' }])
    expect(authorizer.decisions).toHaveLength(0)
  })

  it('does not read the keys again for each token naming an unknown key', async () => {
    const authorizer = startAuthorizer(keys)
    for (const kid of ['key-2', 'key-3', 'key-4']) {
      await expect(authorizer.call(rs256(keyPair(kid), everyScope))).rejects.toThrow(unauthenticated)
    }
    expect(authorizer.fetched.filter((url) => url === JWKS_URI)).toHaveLength(1)
  })

  it('answers 401 to a call with no token without reaching the issuer', async () => {
    const authorizer = startAuthorizer(keys)
    await expect(authorizer.call(undefined)).rejects.toThrow(unauthenticated)
    expect(authorizer.fetched).toHaveLength(0)
  })
})

describe('when a dependency fails', () => {
  // contract: S16
  it("answers our error, never 401 or Allow, when the issuer's keys cannot be fetched", async () => {
    const authorizer = startAuthorizer(keys)
    delete authorizer.served[JWKS_URI]
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ fault: 'ours', dependency: 'issuer_keys' }))
    expect(authorizer.decisions).toHaveLength(0)
  })

  // contract: S16
  it.each(['ThrottlingException', 'InternalServerException', 'ResourceNotFoundException'])(
    'answers our error when the decision service answers %s',
    async (name) => {
      const authorizer = startAuthorizer(keys)
      authorizer.decisionError = name
      await expect(authorizer.call(reader())).rejects.toThrow(ourError)
      expect(authorizer.lines()).toEqual([{ requestId: expect.any(String), fault: 'ours', dependency: 'verified_permissions', error: name }])
    },
  )
})

describe("the issuer's keys over the life of a container", () => {
  const after = (seconds: number) => {
    const later = Date.now() + seconds * 1000
    jest.spyOn(Date, 'now').mockReturnValue(later)
  }
  const rotated = keyPair('key-2')
  const rotatedToken = () => rs256(rotated, claims({ scope: 'orders:read' }))

  it('picks up a new signing key once the last read is 30 seconds old', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    authorizer.served[JWKS_URI] = publishedKeys(keys, rotated)
    after(31)
    expect(effect(await authorizer.call(rotatedToken()))).toBe('Allow')
  })

  it('stops trusting a withdrawn key after ten minutes', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    authorizer.served[JWKS_URI] = publishedKeys(rotated)
    after(601)
    await expect(authorizer.call(reader())).rejects.toThrow(unauthenticated)
  })

  // contract: S16
  it('keeps trusting the last keys read for an hour after the issuer stops answering, then answers our error', async () => {
    const authorizer = startAuthorizer(keys, { CACHE_TTL_SECONDS: '0' })
    await authorizer.call(reader())
    delete authorizer.served[JWKS_URI]
    after(601)
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ fault: 'ours', dependency: 'issuer_keys', class: 'stale_keys' }))
    after(3000)
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
    after(601)
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.decisions).toHaveLength(3)
  })

  // contract: S16
  it('answers our error, never 401, for a key it does not hold while the issuer cannot be read', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    delete authorizer.served[JWKS_URI]
    after(601)
    await authorizer.call(reader())
    after(31)
    await expect(authorizer.call(rotatedToken())).rejects.toThrow(ourError)
  })

  // contract: S16
  it('asks the issuer at most once in 30 seconds while it is down', async () => {
    const authorizer = startAuthorizer(keys, { CACHE_TTL_SECONDS: '0' })
    await authorizer.call(reader())
    delete authorizer.served[JWKS_URI]
    after(601)
    await authorizer.call(reader())
    const reads = authorizer.fetched.filter((url) => url === JWKS_URI).length
    for (let i = 0; i < 5; i += 1) await authorizer.call(rotatedToken()).catch(() => undefined)
    expect(authorizer.fetched.filter((url) => url === JWKS_URI)).toHaveLength(reads)
  })

  // contract: S16
  it('reads the keys again 30 seconds after a read that failed, and not before', async () => {
    const authorizer = startAuthorizer(keys)
    delete authorizer.served[JWKS_URI]
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    authorizer.served[JWKS_URI] = publishedKeys(keys)
    const reads = authorizer.fetched.length
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.fetched).toHaveLength(reads)
    after(31)
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
  })

  it('answers our error when the keys address redirects without end', async () => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[JWKS_URI] = { status: 302, location: JWKS_URI }
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.fetched.filter((url) => url === JWKS_URI)).toHaveLength(4)
  })

  it('answers our error when the published key is too short to trust', async () => {
    const short = { ...generateKeyPairSync('rsa', { modulusLength: 1024 }), kid: 'key-1' }
    const authorizer = startAuthorizer(short)
    await expect(authorizer.call(rs256(short, claims({ scope: 'orders:read' })))).rejects.toThrow(ourError)
    expect(authorizer.decisions).toHaveLength(0)
  })
})

describe('what an allow covers', () => {
  // contract: S17
  it('names the called method and route only, never every route of the stage', async () => {
    const authorizer = startAuthorizer(keys)
    const allow = await authorizer.call(reader(), 'GET', '/orders/{proxy+}', '/orders/42/lines')
    expect(resourceOf(allow)).toBe(`${METHOD_ARN_BASE}/GET/orders/*`)
    expect(allow.usageIdentifierKey).toBe('key-for-client-1')
  })

  // contract: S18
  it('turns each path parameter into a wildcard inside its own route', async () => {
    // A route sharing the first characters of the allowed one is not covered by the allow.
    const orders = resourceOf(await startAuthorizer(keys).call(reader()))
    const covers = (arn: string) => new RegExp(`^${orders.replace(/\*/g, '.*')}$`).test(arn)
    expect(covers(`${METHOD_ARN_BASE}/GET/orders/7/lines`)).toBe(true)
    expect(covers(`${METHOD_ARN_BASE}/GET/orders-archive`)).toBe(false)

    const authorizer = startAuthorizer(keys)
    const token = reader({ scope: 'invoices:read' })
    const allow = await authorizer.call(token, 'GET', '/invoices/{id}', '/invoices/7')
    expect(resourceOf(allow)).toBe(`${METHOD_ARN_BASE}/GET/invoices/*`)
  })

  it('carries no usage plan key when the token has none', async () => {
    const authorizer = startAuthorizer(keys)
    const allow = await authorizer.call(reader({ apiable_api_key: undefined }))
    expect(effect(allow)).toBe('Allow')
    expect(allow).not.toHaveProperty('usageIdentifierKey')
  })

  it('refuses a token with no usage plan key when the customer requires one, and lets a keyed token through', async () => {
    const authorizer = startAuthorizer(keys, { REQUIRE_USAGE_KEY: 'true' })
    expect(effect(await authorizer.call(reader({ apiable_api_key: undefined })))).toBe('Deny')
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ decision: 'DENY', missing: 'apiable_api_key' }))
    expect(effect(await authorizer.call(reader({ apiable_api_key: '' }), 'GET', '/orders/2', '/orders/{proxy+}'))).toBe('Deny')
    const keyed = await authorizer.call(reader())
    expect(effect(keyed)).toBe('Allow')
    expect(keyed).toHaveProperty('usageIdentifierKey')
  })

  it('denies a method and route the mapping does not name, even to a caller with every scope', async () => {
    const authorizer = startAuthorizer(keys)
    const token = reader({ scope: 'orders:read orders:write invoices:read' })
    expect(effect(await authorizer.call(token, 'OPTIONS'))).toBe('Deny')
    expect(effect(await authorizer.call(token, 'GET', '/reports', '/reports'))).toBe('Deny')
  })
})

describe("Verified Permissions' answers within a container", () => {
  it('asks once for an action and scope set, whichever client and token ask again', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    const again = await authorizer.call(reader({ client_id: 'client-2', scope: 'orders:read orders:read' }))
    expect(effect(again)).toBe('Allow')
    expect(again.principalId).toBe('client-2')
    expect(authorizer.decisions).toHaveLength(1)
    expect(authorizer.lines()[1]).toMatchObject({ clientId: 'client-2', decision: 'ALLOW', cached: true })
  })

  it('asks again for another action or another scope set', async () => {
    const authorizer = startAuthorizer(keys)
    await authorizer.call(reader())
    expect(effect(await authorizer.call(reader(), 'POST'))).toBe('Deny')
    expect(effect(await authorizer.call(reader({ scope: 'orders:read orders:write' }), 'POST'))).toBe('Allow')
    expect(authorizer.decisions).toHaveLength(3)
  })

  it('keeps no answer when the cache time is 0', async () => {
    const authorizer = startAuthorizer(keys, { CACHE_TTL_SECONDS: '0' })
    await authorizer.call(reader())
    await authorizer.call(reader())
    expect(authorizer.decisions).toHaveLength(2)
  })

  it('asks again once the cache time has passed', async () => {
    const authorizer = startAuthorizer(keys, { CACHE_TTL_SECONDS: '60' })
    const start = Date.now()
    jest.spyOn(Date, 'now').mockReturnValue(start)
    await authorizer.call(reader())
    jest.spyOn(Date, 'now').mockReturnValue(start + 61_000)
    await authorizer.call(reader())
    expect(authorizer.decisions).toHaveLength(2)
  })
})

describe('what is logged', () => {
  const secretFree = (lines: Record<string, any>[], token: string) => {
    const text = JSON.stringify(lines)
    for (const secret of [token, token.split('.')[1], 'key-for-client-1', 'orders:write openid', 'person@example.com']) {
      expect(text).not.toContain(secret)
    }
  }

  // contract: S22
  it('carries the client, action, decision, determining rules and decision time, and no secret', async () => {
    const authorizer = startAuthorizer(keys)
    const token = reader({ scope: 'orders:write openid', email: 'person@example.com' })
    await authorizer.call(token, 'POST')
    await authorizer.call(token, 'GET')
    await authorizer.call(token, 'OPTIONS')
    const [allow, deny, unmapped] = authorizer.lines()
    expect(allow).toEqual({
      requestId: 'request-1',
      clientId: 'client-1',
      action: 'post /orders/{proxy+}',
      decision: 'ALLOW',
      determiningPolicies: [expect.any(String)],
      avpMs: expect.any(Number),
      verifyMs: expect.any(Number),
    })
    expect(deny).toMatchObject({ decision: 'DENY', determiningPolicies: [] })
    expect(unmapped).toMatchObject({ decision: 'DENY', action: 'options /orders/{proxy+}' })
    secretFree(authorizer.lines(), token)
  })

  // contract: S22
  it('carries no secret on the paths that are our error or a missing claim', async () => {
    const authorizer = startAuthorizer(keys)
    const token = reader({ client_id: undefined, sub: 'person@example.com' })
    await authorizer.call(token)
    authorizer.decisionError = 'ThrottlingException'
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    secretFree(authorizer.lines(), token)
  })
})

describe('the issuer and the request at their edges', () => {
  // contract: S7
  it('gives up on a discovery document that does not answer, as our error', async () => {
    const authorizer = startAuthorizer(keys)
    global.fetch = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    ) as unknown as typeof fetch
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ class: 'discovery_failed', reason: 'unreachable' }))
  }, 10_000)

  // contract: S7
  it('follows a redirect to another secure address', async () => {
    const authorizer = startAuthorizer(keys)
    authorizer.served['https://moved.example.com/keys'] = authorizer.served[JWKS_URI]
    authorizer.served[JWKS_URI] = { status: 307, location: 'https://moved.example.com/keys' }
    expect(effect(await authorizer.call(reader()))).toBe('Allow')
  })

  it.each([
    ['a key set that is not keys', '{"keys": "none"}'],
    ['something that is not a document', '<html></html>'],
  ])('answers our error, not 401, when the issuer publishes %s', async (_name, body) => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[JWKS_URI] = { body }
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ fault: 'ours', dependency: 'issuer_keys' }))
  })

  // contract: S7
  it.each(['https://', 'https://[keys'])('refuses as our error a keys address that is no address: %s', async (jwks_uri) => {
    const authorizer = startAuthorizer(keys)
    authorizer.served[DISCOVERY] = { body: JSON.stringify({ issuer: ISSUER, jwks_uri }) }
    await expect(authorizer.call(reader())).rejects.toThrow(ourError)
    expect(authorizer.lines()).toContainEqual(expect.objectContaining({ class: 'discovery_failed', reason: 'no_jwks_uri' }))
  })

  it('names the root route as the root only', async () => {
    const authorizer = startAuthorizer(keys)
    const answer = await authorizer.call(reader(), 'GET', '/', '/')
    expect(resourceOf(answer)).toBe(`${METHOD_ARN_BASE}/GET/`)
    expect(effect(answer)).toBe('Deny')
  })

  // contract: S9
  it('refuses a principal claim that is not a non-empty string', async () => {
    const authorizer = startAuthorizer(keys)
    for (const client_id of ['', 42, ['client-1']]) {
      expect(effect(await authorizer.call(reader({ client_id })))).toBe('Deny')
    }
    expect(authorizer.decisions).toHaveLength(0)
  })
})

describe("the two channels' copies of the authorizer", () => {
  const filesOf = (root: string): Record<string, string> =>
    Object.fromEntries(
      (readdirSync(root, { recursive: true }) as string[])
        .sort()
        .map((name) => [name, path.join(root, name)] as const)
        .filter(([, file]) => statSync(file).isFile())
        .map(([name, file]) => [name, readFileSync(file).toString('base64')]),
    )

  it('are identical, so a launch channel cannot run other code than the one tested here', () => {
    const construct = filesOf(path.join(__dirname, '../lib/assets/lambdas/scope-enforcement-oidc'))
    expect(Object.keys(construct)).toContain('node_modules/jose/dist/webapi/jwt/verify.js')
    expect(filesOf(path.join(__dirname, '../terraform/apiable-scope-enforcement-oidc/lambda'))).toEqual(construct)
  })
})

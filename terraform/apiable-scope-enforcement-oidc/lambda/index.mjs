// REQUEST authorizer: this function verifies the access token, Amazon Verified Permissions decides, API Gateway
// enforces.
//
// The authorizer's identity sources are the Authorization header, context.httpMethod and context.resourcePath, so a
// cached answer belongs to one token on one method and route, and an Allow names that method and route only.
//
// IsAuthorized trusts whatever principal and scopes it is handed, so nothing reaches it from a token that has not
// been verified. A token that fails verification is 401. A verified token that may not do this is 403. A failure of
// the issuer or of Verified Permissions is 500: never 401, never Allow.
import { VerifiedPermissionsClient, IsAuthorizedCommand } from '@aws-sdk/client-verifiedpermissions'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'

const NAMESPACE = 'ScopeEnforcement'
const FETCH_TIMEOUT_MS = 3000
const DECISION_TIMEOUT_MS = 4000
const MAX_REDIRECTS = 3
// After a failed read of the issuer, the same answer is given without asking it again for this long.
const FAILURE_HOLD_MS = 30_000
// After the issuer's keys could not be read again, the last keys read are still trusted for this long, counted from
// the first failed read. A token signed with another key is answered 500 meanwhile, never 401 and never Allow.
const STALE_KEYS_MS = 3_600_000

// The signature algorithms an issuer may use. Shared-secret algorithms and `none` are not among them.
const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519']

const avp = new VerifiedPermissionsClient({})

// API Gateway's id of the request being decided, on every line, so a line can be matched to the gateway's access log.
let requestId
const log = (line) => console.log(JSON.stringify({ requestId, ...line }))

// Seconds an answer is kept, the gateway's authorizer cache time as well; 0 keeps nothing.
const REQUIRE_USAGE_KEY = process.env.REQUIRE_USAGE_KEY === 'true'
const CACHE_SECONDS = Math.max(0, Number.parseInt(process.env.CACHE_TTL_SECONDS ?? '300', 10) || 0)
const DECISION_CACHE_ENTRIES = 1000

/** A fault of the issuer or of our own dependencies: answered 500 and logged as ours. */
class OurFault extends Error {
  constructor(dependency, detail) {
    super(dependency)
    this.line = { fault: 'ours', dependency, ...detail }
  }
}

const discoveryFailed = (reason, detail) => new OurFault('discovery', { class: 'discovery_failed', reason, ...detail })

const isHttps = (url) => typeof url === 'string' && /^https:\/\/\S+$/.test(url)

/** Fetch over https only, following a redirect only to another https address. */
const httpsGet = async (url) => {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  let target = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isHttps(target)) throw new Error('InsecureAddress')
    const response = await fetch(target, { redirect: 'manual', signal })
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      target = new URL(location, target).toString()
      continue
    }
    if (response.status !== 200) throw new Error(`Http${response.status}`)
    return response.arrayBuffer()
  }
  throw new Error('TooManyRedirects')
}

/**
 * The key set's fetch, so that the keys are read under the same rules as the discovery document. A failed read is
 * not repeated for FAILURE_HOLD_MS: an issuer that is down is not asked once per call. Meanwhile, and for up to
 * STALE_KEYS_MS after the first failed read, the last keys read are served in its place.
 */
let lastKeys
let keysFailure
let servingStaleKeys = false
const staleKeysOrFault = () => {
  if (lastKeys === undefined || Date.now() - keysFailure.since >= STALE_KEYS_MS) {
    servingStaleKeys = false
    throw keysFailure.error
  }
  servingStaleKeys = true
  log({ fault: 'ours', dependency: 'issuer_keys', class: 'stale_keys', staleSeconds: Math.floor((Date.now() - keysFailure.since) / 1000) })
  return new Response(lastKeys.slice())
}
const fetchKeys = async (url) => {
  if (keysFailure !== undefined && Date.now() - keysFailure.at < FAILURE_HOLD_MS) return staleKeysOrFault()
  try {
    const body = new Uint8Array(await httpsGet(url))
    lastKeys = body
    keysFailure = undefined
    servingStaleKeys = false
    return new Response(body.slice())
  } catch (error) {
    const fault = new OurFault('issuer_keys', { error: error.name === 'Error' ? error.message : error.name })
    keysFailure = { at: Date.now(), since: keysFailure?.since ?? Date.now(), error: fault }
    return staleKeysOrFault()
  }
}

const discover = async () => {
  const issuer = process.env.ISSUER_URL
  if (!isHttps(issuer)) throw discoveryFailed('unreachable', { configuredIssuer: issuer })
  let body
  try {
    body = await httpsGet(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`)
  } catch {
    throw discoveryFailed('unreachable')
  }
  let document
  try {
    document = JSON.parse(new TextDecoder().decode(body))
  } catch {
    throw discoveryFailed('invalid_document')
  }
  if (document === null || typeof document !== 'object') throw discoveryFailed('invalid_document')
  if (document.issuer !== issuer) {
    throw discoveryFailed('issuer_mismatch', { configuredIssuer: issuer, documentIssuer: String(document.issuer).slice(0, 512) })
  }
  if (!isHttps(document.jwks_uri) || !URL.canParse(document.jwks_uri)) throw discoveryFailed('no_jwks_uri')
  return { issuer, keySet: createRemoteJWKSet(new URL(document.jwks_uri), { [customFetch]: fetchKeys }) }
}

// A successful discovery is kept for the life of the container; a failed one is repeated for FAILURE_HOLD_MS.
let discovery
let discoveryFailure
const trustedIssuer = () => {
  if (discoveryFailure !== undefined && Date.now() - discoveryFailure.at < FAILURE_HOLD_MS) {
    return Promise.reject(discoveryFailure.error)
  }
  discovery ??= discover().catch((error) => {
    discovery = undefined
    discoveryFailure = { at: Date.now(), error }
    throw error
  })
  return discovery
}

// The log class of each verification failure, by the library's error code. An unlisted error is our fault, not the token's.
const VERIFICATION_CLASSES = {
  ERR_JWT_EXPIRED: 'expired',
  ERR_JWS_SIGNATURE_VERIFICATION_FAILED: 'bad_signature',
  ERR_JOSE_ALG_NOT_ALLOWED: 'unsupported_algorithm',
  ERR_JOSE_NOT_SUPPORTED: 'unsupported_algorithm',
  ERR_JWKS_NO_MATCHING_KEY: 'unknown_key',
  // A token that names no key, from an issuer publishing several it could be.
  ERR_JWKS_MULTIPLE_MATCHING_KEYS: 'unknown_key',
  ERR_JWT_INVALID: 'malformed',
  ERR_JWS_INVALID: 'malformed',
}

const CLAIM_CLASSES = { iss: 'wrong_issuer', nbf: 'not_yet_valid', exp: 'expired' }

const verificationClass = (error) =>
  error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED'
    ? (CLAIM_CLASSES[error.claim] ?? 'invalid_claim')
    : VERIFICATION_CLASSES[error.code]

/** The verified claims, or undefined for a token that fails verification (already logged by its class). */
const verify = async (token) => {
  const { issuer, keySet } = await trustedIssuer()
  try {
    // No audience check: some supported issuers (Amazon Cognito) put no `aud` in access tokens. So any client of this
    // issuer that holds a mapped scope passes here, a client of another API on the same issuer included. Without
    // `apiable_api_key` such a call carries no usage key: it is refused below when REQUIRE_USAGE_KEY is on, and
    // otherwise only by a method that requires an API key.
    const { payload } = await jwtVerify(token, keySet, { issuer, algorithms: ALGORITHMS, requiredClaims: ['exp'] })
    return payload
  } catch (error) {
    if (error instanceof OurFault) throw error
    // While the issuer cannot be read, a key we do not hold may be a new one it published: that is ours, not the token's.
    if (servingStaleKeys && error.code === 'ERR_JWKS_NO_MATCHING_KEY') {
      throw new OurFault('issuer_keys', { class: 'stale_keys', error: error.code })
    }
    const failure = verificationClass(error)
    if (failure === undefined) {
      throw new OurFault('issuer_keys', { error: typeof error.code === 'string' ? error.code : error.name })
    }
    log({ class: failure })
    return undefined
  }
}

/** `scope`, or `scp` only when there is no `scope`: a string split on whitespace, or an array of strings. */
const scopesOf = (claims) => {
  const value = Object.hasOwn(claims, 'scope') ? claims.scope : claims.scp
  if (typeof value === 'string') return value.split(/\s+/).filter((scope) => scope !== '')
  if (Array.isArray(value) && value.every((scope) => typeof scope === 'string')) return value
  return []
}

/** The called method and route only: a path parameter becomes a wildcard inside that route. */
const routeArn = (methodArn, method, resourcePath) => {
  const [apiArn, stage] = methodArn.split('/')
  return `${apiArn}/${stage}/${method}${resourcePath.replace(/\{[^}]+\}/g, '*')}`
}

const answer = (principalId, effect, resource, extra = {}) => ({
  principalId,
  policyDocument: { Version: '2012-10-17', Statement: [{ Action: 'execute-api:Invoke', Effect: effect, Resource: resource }] },
  ...extra,
})

const bearerToken = (headers) => {
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1]
  return String(header ?? '')
    .replace(/^\s*Bearer\s+/i, '')
    .trim()
}

// Verified Permissions' answers, by action and scope set. The rules this template writes depend on nothing else.
const decisions = new Map()

const cachedDecision = (key) => {
  const held = decisions.get(key)
  if (held === undefined) return undefined
  if (Date.now() - held.at < CACHE_SECONDS * 1000) return held.result
  decisions.delete(key)
  return undefined
}

const keepDecision = (key, result) => {
  if (CACHE_SECONDS === 0) return
  if (decisions.size >= DECISION_CACHE_ENTRIES) decisions.delete(decisions.keys().next().value)
  decisions.set(key, { at: Date.now(), result: { decision: result.decision, determiningPolicies: result.determiningPolicies } })
}

const decide = async (principal, action, apiId, scopes) => {
  const key = `${action}|${[...new Set(scopes)].sort().join(' ')}`
  const held = cachedDecision(key)
  if (held !== undefined) return { ...held, cached: true }
  const result = await askVerifiedPermissions(principal, action, apiId, scopes)
  keepDecision(key, result)
  return result
}

const askVerifiedPermissions = async (principal, action, apiId, scopes) => {
  try {
    return await avp.send(
      new IsAuthorizedCommand({
        policyStoreId: process.env.POLICY_STORE_ID,
        principal: { entityType: `${NAMESPACE}::Client`, entityId: principal },
        action: { actionType: `${NAMESPACE}::Action`, actionId: action },
        resource: { entityType: `${NAMESPACE}::Api`, entityId: apiId },
        context: { contextMap: { scopes: { set: scopes.map((scope) => ({ string: scope })) } } },
      }),
      { abortSignal: AbortSignal.timeout(DECISION_TIMEOUT_MS) },
    )
  } catch (error) {
    throw new OurFault('verified_permissions', { error: error.name })
  }
}

const authorize = async (event) => {
  const token = bearerToken(event.headers)
  if (token === '') {
    log({ class: 'no_token' })
    throw new Error('Unauthorized')
  }
  const started = Date.now()
  const claims = await verify(token)
  if (claims === undefined) throw new Error('Unauthorized')
  const verifyMs = Date.now() - started

  const method = event.requestContext.httpMethod
  const route = event.requestContext.resourcePath
  const action = `${method.toLowerCase()} ${route}`
  const resource = routeArn(event.methodArn, method, route)
  const apiId = event.requestContext.apiId

  const claim = process.env.PRINCIPAL_CLAIM
  const principal = Object.hasOwn(claims, claim) ? claims[claim] : undefined
  if (typeof principal !== 'string' || principal === '') {
    log({ action, decision: 'DENY', missing: 'principal_claim', principalClaim: claim })
    return answer('unknown', 'Deny', resource)
  }

  const asked = Date.now()
  const result = await decide(principal, action, apiId, scopesOf(claims))
  log({
    clientId: principal,
    action,
    decision: result.decision,
    determiningPolicies: (result.determiningPolicies ?? []).map((policy) => policy.policyId),
    avpMs: Date.now() - asked,
    verifyMs,
    ...(result.cached ? { cached: true } : {}),
  })
  if (result.decision !== 'ALLOW') return answer(principal, 'Deny', resource)
  const key = claims.apiable_api_key
  if (typeof key !== 'string' || key === '') {
    // Off by default: clients set up outside Apiable carry no key. On, a call is never let through unmetered.
    if (REQUIRE_USAGE_KEY) {
      log({ clientId: principal, action, decision: 'DENY', missing: 'apiable_api_key' })
      return answer(principal, 'Deny', resource)
    }
    return answer(principal, 'Allow', resource)
  }
  return answer(principal, 'Allow', resource, { usageIdentifierKey: key })
}

export const handler = async (event) => {
  requestId = event?.requestContext?.requestId
  try {
    return await authorize(event)
  } catch (error) {
    if (error.message === 'Unauthorized') throw error
    // Any message other than "Unauthorized" makes API Gateway answer 500.
    log(error instanceof OurFault ? error.line : { fault: 'ours', dependency: 'authorizer', error: error.name })
    throw new Error('AuthorizerFailure')
  }
}

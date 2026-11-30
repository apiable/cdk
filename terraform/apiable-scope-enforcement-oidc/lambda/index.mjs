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
import { JwtVerifier } from 'aws-jwt-verify'
import { SimpleJwksCache } from 'aws-jwt-verify/jwk'

const NAMESPACE = 'ScopeEnforcement'
const FETCH_TIMEOUT_MS = 3000
const DECISION_TIMEOUT_MS = 4000
const MAX_REDIRECTS = 3

const avp = new VerifiedPermissionsClient({})

const log = (line) => console.log(JSON.stringify(line))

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

const keysFetcher = {
  fetch: async (uri) => {
    try {
      return await httpsGet(uri)
    } catch (error) {
      throw new OurFault('issuer_keys', { error: error.name === 'Error' ? error.message : error.name })
    }
  },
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
  if (!isHttps(document.jwks_uri)) throw discoveryFailed('no_jwks_uri')
  // No audience check: each subscription has its own client, so their ids cannot be listed in advance.
  return JwtVerifier.create(
    { issuer, audience: null, jwksUri: document.jwks_uri },
    { jwksCache: new SimpleJwksCache({ fetcher: keysFetcher }) },
  )
}

// Only a successful discovery is kept for the life of the container.
let discovery
const verifier = () => {
  discovery ??= discover().catch((error) => {
    discovery = undefined
    throw error
  })
  return discovery
}

const VERIFICATION_CLASSES = {
  JwtExpiredError: 'expired',
  JwtNotBeforeError: 'not_yet_valid',
  JwtInvalidIssuerError: 'wrong_issuer',
  JwtInvalidSignatureError: 'bad_signature',
  JwtInvalidSignatureAlgorithmError: 'unsupported_algorithm',
  KidNotFoundInJwksError: 'unknown_key',
  WaitPeriodNotYetEndedJwkError: 'unknown_key',
  JwtWithoutValidKidError: 'unknown_key',
  JwtParseError: 'malformed',
  JwtInvalidClaimError: 'invalid_claim',
  FailedAssertionError: 'invalid_claim',
}

/** The verified claims, or undefined for a token that fails verification (already logged by its class). */
const verify = async (token) => {
  const tokenVerifier = await verifier()
  try {
    const claims = await tokenVerifier.verify(token)
    if (typeof claims.exp !== 'number') {
      log({ class: 'expired' })
      return undefined
    }
    return claims
  } catch (error) {
    if (error instanceof OurFault) throw error
    const failure = VERIFICATION_CLASSES[error.constructor.name]
    if (failure === undefined) throw new OurFault('issuer_keys', { error: error.constructor.name })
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

const decide = async (principal, action, apiId, scopes) => {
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
  })
  if (result.decision !== 'ALLOW') return answer(principal, 'Deny', resource)
  const key = claims.apiable_api_key
  return answer(principal, 'Allow', resource, typeof key === 'string' ? { usageIdentifierKey: key } : {})
}

export const handler = async (event) => {
  try {
    return await authorize(event)
  } catch (error) {
    if (error.message === 'Unauthorized') throw error
    // Any message other than "Unauthorized" makes API Gateway answer 500.
    log(error instanceof OurFault ? error.line : { fault: 'ours', dependency: 'authorizer', error: error.name })
    throw new Error('AuthorizerFailure')
  }
}

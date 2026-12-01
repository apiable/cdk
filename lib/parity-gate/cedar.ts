/**
 * Cedar policy statements and Cedar JSON schemas reduced to comparable strings, so a statement or a
 * schema compares by what it says rather than by how a channel spells it.
 */
import { isRecord, asRecord } from './narrow'

const CEDAR_TOKEN = /"(?:\\.|[^"\\])*"|\/\/[^\n]*|[A-Za-z_][A-Za-z0-9_]*|::|&&|\|\||==|!=|<=|>=|\s+|[^\s"]/g

/** The statement's tokens without whitespace and comments; undefined when it does not tokenise whole. */
const tokensOf = (statement: string): string[] | undefined => {
  const all = statement.match(CEDAR_TOKEN) ?? []
  if (all.join('').length !== statement.length) return undefined
  return all.filter((token) => !/^\s/.test(token) && !token.startsWith('//'))
}

const OPENERS = new Set(['(', '[', '{'])
const CLOSERS = new Set([')', ']', '}'])

/** The tokens split at every `separator` that is outside any bracket. */
const splitAtTopLevel = (tokens: readonly string[], separator: string): string[][] => {
  const parts: string[][] = [[]]
  let depth = 0
  for (const token of tokens) {
    if (OPENERS.has(token)) depth += 1
    if (CLOSERS.has(token)) depth -= 1
    if (depth === 0 && token === separator) parts.push([])
    else parts[parts.length - 1].push(token)
  }
  return parts
}

const unquote = (token: string): string => token.slice(1, -1)

/** The action group a head clause names: `action in Ns::Action::"x"`, `action == …`, or a one-entry list. */
const actionScope = (clause: readonly string[]): string | undefined => {
  if (clause[0] !== 'action' || (clause[1] !== 'in' && clause[1] !== '==')) return undefined
  let entity = clause.slice(2)
  if (entity[0] === '[' && entity[entity.length - 1] === ']') entity = entity.slice(1, -1)
  const [type, separator, id] = entity.slice(-3)
  const named = type === 'Action' && separator === '::' && id?.startsWith('"') === true
  return named && !entity.includes(',') ? unquote(id) : undefined
}

/** The one scope the statement's conditions ask the context for; undefined unless exactly one. */
const conditionScope = (tokens: readonly string[]): string | undefined => {
  const asked = new Set<string>()
  tokens.forEach((token, i) => {
    const [dot, scopes, dot2, contains, open, id] = tokens.slice(i + 1, i + 7)
    if (token === 'context' && `${dot}${scopes}${dot2}${contains}${open}` === '.scopes.contains(' && id?.startsWith('"')) {
      asked.add(unquote(id))
    }
  })
  return asked.size === 1 ? [...asked][0] : undefined
}

export interface CedarStatement {
  /** The statement's whole text, one space between tokens. */
  readonly canonical: string
  /** The scope it permits; undefined when it is not exactly one `permit` that names one. */
  readonly scope?: string
}

/**
 * Read one static policy statement. The scope is the action group in its head; a head that names no
 * action group takes the scope its condition asks for, so a statement widened to every action still
 * compares against the scope it was written for.
 */
export const readCedarStatement = (statement: string): CedarStatement => {
  const tokens = tokensOf(statement)
  if (tokens === undefined) return { canonical: statement }
  const policies = splitAtTopLevel(tokens, ';').filter((policy) => policy.length > 0)
  const canonical = policies.map((policy) => policy.join(' ')).join(' ; ')
  if (policies.length !== 1) return { canonical }
  const policy = policies[0]
  let start = 0
  while (policy[start] === '@') start = policy.indexOf(')', start) + 1 || policy.length
  if (policy[start] !== 'permit' || policy[start + 1] !== '(') return { canonical }
  let depth = 0
  let end = start + 1
  for (; end < policy.length; end += 1) {
    if (OPENERS.has(policy[end])) depth += 1
    if (CLOSERS.has(policy[end])) depth -= 1
    if (depth === 0) break
  }
  const action = splitAtTopLevel(policy.slice(start + 2, end), ',')[1] ?? []
  return { canonical, scope: actionScope(action) ?? conditionScope(policy.slice(end + 1)) }
}

/** A JSON value as text with object keys and array entries sorted: every list in a Cedar schema is a set. */
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).sort().join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A Cedar JSON schema, given as text or as structured data, in one canonical form; undefined when it is not one. */
export const canonicalCedarSchema = (schema: unknown): string | undefined => {
  const document = typeof schema === 'string' ? parsed(schema) : schema
  if (!isRecord(document) || Object.keys(document).length === 0) return undefined
  const isNamespace = (value: unknown): boolean => isRecord(asRecord(value).entityTypes) && isRecord(asRecord(value).actions)
  return Object.values(document).every(isNamespace) ? stableJson(document) : undefined
}

/**
 * Reading CloudFormation intrinsics where a value must be read whole or not at all, and expanding the
 * `Fn::ForEach` loops of the `AWS::LanguageExtensions` transform before a template is compared.
 */
import { REGION_TOKEN, ACCOUNT_TOKEN } from './model'
import { asArray, asRecord, asString, isRecord } from './narrow'

export const PSEUDO: Readonly<Record<string, string>> = {
  'AWS::Region': REGION_TOKEN,
  'AWS::Partition': 'aws',
  'AWS::AccountId': ACCOUNT_TOKEN,
  'AWS::URLSuffix': 'amazonaws.com',
}

/** The value of a template parameter, or undefined when it is not known. */
export type ParameterLookup = (name: string) => string | undefined

const SUB_VARIABLE = /\$\{([^}]*)\}/g

/** A value as one string, or undefined when any part of it cannot be read. */
export const readString = (value: unknown, lookup: ParameterLookup): string | undefined => {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (!isRecord(value) || Object.keys(value).length !== 1) return undefined
  const ref = asString(value.Ref)
  if (ref !== undefined) return PSEUDO[ref] ?? lookup(ref)
  const join = value['Fn::Join']
  if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
    const parts = join[1].map((part) => readString(part, lookup))
    return parts.includes(undefined) ? undefined : parts.join(join[0])
  }
  const sub = value['Fn::Sub']
  if (sub === undefined) return undefined
  const [text, variables] = Array.isArray(sub) ? [asString(sub[0]), asRecord(sub[1])] : [asString(sub), {} as Record<string, unknown>]
  if (text === undefined) return undefined
  let unread = false
  const substituted = text.replace(SUB_VARIABLE, (_match, key: string) => {
    if (key.startsWith('!')) return `\${${key.slice(1)}}`
    const read = key in variables ? readString(variables[key], lookup) : PSEUDO[key] ?? lookup(key)
    unread = unread || read === undefined
    return read ?? ''
  })
  return unread ? undefined : substituted
}

/** The parameters (pseudo-parameters aside) a value reads, by `Ref` or inside an `Fn::Sub` string. */
export const parametersReadBy = (value: unknown): string[] => {
  const found = new Set<string>()
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!isRecord(node)) return
    const ref = asString(node.Ref)
    if (ref !== undefined && !(ref in PSEUDO)) found.add(ref)
    const sub = node['Fn::Sub']
    const [text, variables] = Array.isArray(sub) ? [asString(sub[0]), asRecord(sub[1])] : [asString(sub), {} as Record<string, unknown>]
    for (const match of (text ?? '').matchAll(SUB_VARIABLE)) {
      const key = match[1]
      if (!key.startsWith('!') && !(key in PSEUDO) && !(key in variables)) found.add(key)
    }
    Object.values(node).forEach(walk)
  }
  walk(value)
  return [...found].sort()
}

const FOR_EACH = 'Fn::ForEach::'
const LANGUAGE_EXTENSIONS = 'AWS::LanguageExtensions'

/** The entries a loop runs over, and whether they come from the launch input they are expected from. */
export interface LoopCollection {
  readonly values: readonly string[]
  readonly fromNamedInput: boolean
}

/** Reads a loop's collection; undefined when its entries are not known. */
export type CollectionReader = (collection: unknown) => LoopCollection | undefined

export interface ExpandedSection {
  readonly entries: Record<string, unknown>
  /** The expanded entries that a loop over the named launch input produced. */
  readonly fromNamedInput: ReadonlySet<string>
  /** False when a loop cannot be expanded, or the template could not deploy with it. */
  readonly wellFormed: boolean
}

/** A loop body with the loop identifier replaced by one entry, wherever the transform replaces it. */
const substitute = (node: unknown, identifier: string, entry: string): unknown => {
  const inText = (text: string): string =>
    text.split(`\${${identifier}}`).join(entry).split(`&{${identifier}}`).join(entry.replace(/[^A-Za-z0-9]/g, ''))
  if (Array.isArray(node)) return node.map((item) => substitute(item, identifier, entry))
  if (!isRecord(node)) return node
  if (node.Ref === identifier) return entry
  return Object.fromEntries(
    Object.entries(node).map(([key, child]) => {
      if (key !== 'Fn::Sub') return [inText(key), substitute(child, identifier, entry)]
      if (typeof child === 'string') return [key, inText(child)]
      const [text, variables] = asArray(child)
      return [key, [inText(asString(text) ?? ''), substitute(variables, identifier, entry)]]
    }),
  )
}

const hasKey = (node: unknown, matches: (key: string) => boolean): boolean => {
  if (Array.isArray(node)) return node.some((item) => hasKey(item, matches))
  if (!isRecord(node)) return false
  return Object.entries(node).some(([key, child]) => matches(key) || hasKey(child, matches))
}

const containsLoop = (node: unknown): boolean => hasKey(node, (key) => key.startsWith(FOR_EACH))

/** Expand every loop in a `Resources` or `Outputs` section. */
export const expandSection = (section: unknown, read: CollectionReader): ExpandedSection => {
  const entries: Record<string, unknown> = {}
  const fromNamedInput = new Set<string>()
  let wellFormed = true
  const walk = (fragment: Record<string, unknown>, named: boolean, generated: boolean): void => {
    for (const [key, value] of Object.entries(fragment)) {
      if (!key.startsWith(FOR_EACH)) {
        // A logical id used twice, or a generated one that is not alphanumeric, does not deploy.
        if (key in entries || (generated && !/^[A-Za-z0-9]+$/.test(key))) wellFormed = false
        if (containsLoop(value)) wellFormed = false
        entries[key] = value
        if (named) fromNamedInput.add(key)
        continue
      }
      const [identifier, collection, body] = asArray(value)
      const loop = read(collection)
      if (typeof identifier !== 'string' || !isRecord(body) || loop === undefined) {
        wellFormed = false
        continue
      }
      for (const entry of loop.values) {
        walk(asRecord(substitute(body, identifier, entry)), named || loop.fromNamedInput, true)
      }
    }
  }
  walk(asRecord(section), false, false)
  return { entries, fromNamedInput, wellFormed }
}

/** Whether a template that uses a loop or `Fn::ToJsonString` declares the transform that makes it deployable. */
export const languageExtensionsAreDeclared = (template: Record<string, unknown>): boolean => {
  const extension = (key: string): boolean => key.startsWith(FOR_EACH) || key === 'Fn::ToJsonString'
  if (!hasKey(template.Resources, extension) && !hasKey(template.Outputs, extension)) return true
  const transform = template.Transform
  return transform === LANGUAGE_EXTENSIONS || asArray(transform).includes(LANGUAGE_EXTENSIONS)
}

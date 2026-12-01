// Holds the Terraform module to the published mapping check's examples: every refusal example is refused with
// its message, and every accepted one plans the schema and scopes of its expected launch values.
//
// Usage: node scripts/scope-enforcement-tf-examples.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspace } from './scope-enforcement-tf-lib.mjs'

const examples = JSON.parse(readFileSync(new URL('../lib/scope-enforcement-oidc/examples.json', import.meta.url), 'utf8'))
const tf = await workspace()
const failures = []

const plan = (input, extra = {}) => {
  writeFileSync(
    join(tf.dir, 'terraform.tfvars.json'),
    JSON.stringify({ mapping: input.mapping, issuer_url: input.issuerUrl, rest_api_id: 'abc123', gateway_role_name: 'gateway-role', ...extra }),
  )
  return tf.run(['plan', '-input=false', '-refresh=false', '-no-color', '-out=tfplan.bin'])
}

const oneLine = (text) => text.replace(/[│╷╵]/g, ' ').replace(/\s+/g, ' ')

/** The planned values, read from the saved plan. */
const planned = async () => JSON.parse((await tf.run(['show', '-json', 'tfplan.bin'])).stdout).planned_values.root_module.resources

try {
  for (const { name, input, message } of examples.refusals) {
    const result = await plan(input)
    if (result.status === 0) failures.push(`${name}: accepted`)
    else if (!oneLine(result.stdout + result.stderr).includes(oneLine(message))) {
      failures.push(`${name}: refused without its message\n${result.stdout}${result.stderr}`)
    }
  }
  for (const { name, input, launchValues } of examples.accepted) {
    const result = await plan(input)
    if (result.status !== 0) {
      failures.push(`${name}: refused\n${result.stdout}${result.stderr}`)
      continue
    }
    const resources = await planned()
    const schema = resources.find((r) => r.type === 'aws_verifiedpermissions_schema').values.definition
    const text = (Array.isArray(schema) ? schema[0] : schema).value
    if (text !== launchValues.CedarSchema) failures.push(`${name}: another schema\n  ${text}\n  ${launchValues.CedarSchema}`)
    const scopes = resources
      .filter((r) => r.type === 'aws_verifiedpermissions_policy')
      .map((r) => r.index)
      .sort()
      .join(',')
    if (scopes !== launchValues.ScopeList) failures.push(`${name}: other scopes ${scopes}, expected ${launchValues.ScopeList}`)
  }
  const cidr = await plan(examples.accepted[0].input, { egress_cidr: '203.0.113.4' })
  if (cidr.status === 0 || !oneLine(cidr.stderr).includes('egress_cidr must be one IPv4 CIDR block')) {
    failures.push('a malformed egress_cidr was not refused as the gateway role refuses it')
  }
} finally {
  tf.close()
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exit(1)
}
console.log(`terraform module agrees with ${examples.refusals.length} refusals and ${examples.accepted.length} accepted examples`)

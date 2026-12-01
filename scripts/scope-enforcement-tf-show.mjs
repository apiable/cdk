// Writes the Terraform channel of the scope-enforcement parity run, as `terraform show -json` would.
//
// A fresh plan does not know the policy store's ARN, so it cannot show the grants that name it. The planned
// values are therefore those of `terraform test` applying the module against a mocked provider; the variables
// and configuration references are those of a real plan.
//
// Usage: node scripts/scope-enforcement-tf-show.mjs <out.json>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ACCOUNT, REGION, must, workspace } from './scope-enforcement-tf-lib.mjs'

const out = process.argv[2]
if (out === undefined) {
  console.error('usage: scope-enforcement-tf-show.mjs <out.json>')
  process.exit(2)
}
const inputs = readFileSync(new URL('../test/fixtures/parity-gate/scope-enforcement-oidc-inputs.json', import.meta.url), 'utf8')

const STORE_ARN = `arn:aws:verifiedpermissions:${REGION}:${ACCOUNT}:policy-store/PSexample`
const MOCKS = `mock_provider "aws" {
  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "${ACCOUNT}" }
  }
  override_data {
    target = data.aws_region.current
    values = { name = "${REGION}" }
  }
  override_resource {
    target = aws_verifiedpermissions_policy_store.this
    values = { id = "PSexample", policy_store_id = "PSexample", arn = "${STORE_ARN}" }
  }
  override_resource {
    target = aws_api_gateway_authorizer.authorizer
    values = { id = "authorizer-id" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::${ACCOUNT}:role/authorizer" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:${REGION}:${ACCOUNT}:function:authorizer" }
  }
}
run "applied" {
  command = apply
}
`

const tf = await workspace()
try {
  writeFileSync(join(tf.dir, 'terraform.tfvars.json'), inputs)
  await must(tf.dir, ['plan', '-input=false', '-refresh=false', '-no-color', '-out=tfplan.bin'])
  const plan = JSON.parse((await must(tf.dir, ['show', '-json', 'tfplan.bin'])).stdout)
  mkdirSync(join(tf.dir, 'tests'))
  writeFileSync(join(tf.dir, 'tests', 'applied.tftest.hcl'), MOCKS)
  await must(tf.dir, ['init', '-backend=false', '-input=false', '-no-color'])
  const events = (await must(tf.dir, ['test', '-json', '-verbose'])).stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const state = events.find((event) => event.type === 'test_state').test_state
  const resources = state.root_module.resources.map(({ address, mode, type, name, values }) => ({
    address,
    mode,
    type,
    name,
    // The archive path and hashes vary by machine and are not compared.
    values: type === 'aws_lambda_function' ? { ...values, filename: undefined, source_code_hash: undefined } : values,
  }))
  const show = {
    format_version: plan.format_version,
    variables: plan.variables,
    planned_values: { root_module: { resources: resources.filter((resource) => resource.mode === 'managed') } },
    configuration: { root_module: plan.configuration.root_module },
  }
  writeFileSync(resolve(out), `${JSON.stringify(show, null, 2)}\n`)
} finally {
  tf.close()
}

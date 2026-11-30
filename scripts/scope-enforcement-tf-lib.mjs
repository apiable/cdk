// Runs the scope-enforcement Terraform module with the real engine and no AWS account: the provider talks to
// a local stand-in that only answers who the caller is.
import { spawnSync, spawn } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const ACCOUNT = '111111111111'
export const REGION = 'eu-central-1'

const MODULE = new URL('../terraform/apiable-scope-enforcement-oidc', import.meta.url).pathname
const terraform = process.env.TERRAFORM ?? 'terraform'

const IDENTITY = `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/ci</Arn><UserId>ci</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>ci</RequestId></ResponseMetadata></GetCallerIdentityResponse>`

/** Run terraform without blocking the event loop, which the stand-in answers on. */
const run = (cwd, args) =>
  new Promise((resolve) => {
    const child = spawn(terraform, args, {
      cwd,
      env: { ...process.env, AWS_ACCESS_KEY_ID: 'testing', AWS_SECRET_ACCESS_KEY: 'testing', AWS_SESSION_TOKEN: '', AWS_PROFILE: '' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })

export const must = async (cwd, args) => {
  const result = await run(cwd, args)
  if (result.status !== 0) throw new Error(`terraform ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`)
  return result
}

/** A scratch copy of the module, initialised, with its provider pointed at the stand-in. */
export const workspace = async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/xml' })
    response.end(IDENTITY)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'scope-enforcement-tf-'))
  cpSync(MODULE, dir, { recursive: true, filter: (source) => !/\.terraform|\.build/.test(source.slice(MODULE.length)) })
  writeFileSync(
    join(dir, 'ci_provider.tf'),
    `provider "aws" {
  region                      = "${REGION}"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
  endpoints {
    sts = "http://127.0.0.1:${server.address().port}"
  }
}
`,
  )
  await must(dir, ['init', '-backend=false', '-input=false', '-no-color'])
  return { dir, run: (args) => run(dir, args), close: () => server.close() }
}

export const isInstalled = () => spawnSync(terraform, ['version']).status === 0

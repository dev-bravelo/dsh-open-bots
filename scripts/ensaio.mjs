// Trial run with the real Harness, without touching the everyday profile: installs this package in the
// web profile of a test folder (separate DSH_HOME) and starts dsh web in it. The command keeps
// running until stopped; the address with the token appears in the output.
//
// Uso:
//   node scripts/ensaio.mjs [--home <folder>] [--cli <path to the dsh CLI>]
//
// Defaults: the test folder is dev/ensaio in this repository (outside Git). The CLI comes from DSH_CLI
// or from the place where the app installs the CLI on Windows and Mac.
//
// Model: the .env in the root (template in .env.example, outside Git) gives the route, its models and
// the key. The trial run writes the route into the test profile with apiKeyEnv, and the key reaches the
// test Harness only through the environment variable: either ENSAIO_API_KEY, or ENSAIO_API_KEY_REF, the
// name of a key in the everyday Harness vault, read here and never written or printed. Without
// ENSAIO_MODEL_ID, the test profile stays as it is.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSync, start } from './run.mjs'
import { vaultKey } from './vault.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function defaultCli() {
  if (process.env.DSH_CLI) return process.env.DSH_CLI
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  }
  // Expected location on Mac; not yet checked on a Mac machine. DSH_CLI or --cli solve it.
  return '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
}

const envFile = path.join(root, '.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

const home = path.resolve(option('--home') ?? path.join(root, 'dev', 'ensaio'))
const cli = option('--cli') ?? defaultCli()
if (!existsSync(cli)) throw new Error(`Harness CLI not found at ${cli}; use --cli or DSH_CLI`)

// Never the real Harness folder: not ~/.dsh, not the caller's DSH_HOME (the Harness shell
// defines it), not a folder that already has the app profile (profiles/desktop).
const sameFolder = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
const realHomes = [path.join(os.homedir(), '.dsh'), process.env.DSH_HOME?.trim()].filter(Boolean).map((dir) => path.resolve(dir))
if (realHomes.some((dir) => sameFolder(dir, home)) || existsSync(path.join(home, 'profiles', 'desktop'))) {
  throw new Error(`the trial run does not use the real Harness folder: ${home}`)
}
mkdirSync(home, { recursive: true })

// The Harness shell inherits the real profile through these variables; the trial run must not inherit them.
const env = { ...process.env, DSH_HOME: home }
delete env.DSH_PROFILE
delete env.DSH_PROFILE_DIR

const profileManifest = path.join(home, 'profiles', 'web', 'package.json')
const installed = existsSync(profileManifest) && JSON.stringify(JSON.parse(readFileSync(profileManifest, 'utf8')).dependencies ?? {}).includes('"dsh-open-bots"')
// file: copies the package; to pick up the current code, remove it and add it again.
if (installed) runSync(cli, ['plugin', '--profile', 'web', 'remove', 'dsh-open-bots'], { env })
const added = runSync(cli, ['plugin', '--profile', 'web', 'add', `file:${root}`], { env })
if (added.status !== 0) throw new Error('could not install the package in the test profile')

const q = JSON.stringify

/**
 * An OpenAI route from pi-ai with its models; the key arrives through the keyEnv variable. A route
 * named like a provider in the pi-ai catalog (nvidia, for one) also takes the catalog's memory and
 * reply limits for each model; a value written here wins over the catalog.
 */
function routeLines(id, { baseURL, models, hasKey }, keyEnv) {
  return [
    `      ${id}:`,
    '        api: openai-completions',
    `        baseURL: ${q(baseURL)}`,
    // The pi-ai OpenAI route requires a credential; a local server without a key gets a placeholder.
    ...(hasKey ? [`        apiKeyEnv: ${keyEnv}`] : ['        headers:', '          Authorization: "Bearer local"']),
    '        models:',
    ...models.flatMap((model) => [
      `          - id: ${q(model.id)}`,
      ...(model.images ? ['            input: [ text, image ]'] : []),
      ...(model.contextWindow ? [`            contextWindow: ${model.contextWindow}`] : []),
      ...(model.maxTokens ? [`            maxTokens: ${model.maxTokens}`] : []),
    ]),
  ]
}

/** One model from "id" plus options after ";": image, ctx=<tokens> (memory), max=<tokens> (reply). */
function parseModel(spec, images = false) {
  const [id, ...options] = spec.split(';').map((part) => part.trim())
  if (!id) throw new Error(`the model ${spec} has no id before its options`)
  const model = { id, images }
  for (const option of options.filter(Boolean)) {
    const [name, value = ''] = option.split('=').map((part) => part.trim())
    if (name === 'image' && !value) model.images = true
    else if ((name === 'ctx' || name === 'max') && /^\d+$/.test(value)) model[name === 'ctx' ? 'contextWindow' : 'maxTokens'] = Number(value)
    else throw new Error(`unknown option "${option}" in the model ${spec} (use image, ctx=<tokens> or max=<tokens>)`)
  }
  return model
}

/**
 * Route and default model of the test profile, from the .env, and, with ENSAIO_CEREBRO_*, a second
 * route for the bots' brain (docs/brain.md), with its model in the plugin configuration. The
 * test profile's patch file is rewritten whole on every trial run. JSON strings are also valid YAML.
 */
function modelPatch(main, brain) {
  return [
    '# Generated by scripts/ensaio.mjs from the .env; rewritten on every trial run.',
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    ...routeLines(main.provider, main, 'ENSAIO_API_KEY'),
    ...(brain ? routeLines(brain.provider, brain, 'ENSAIO_CEREBRO_API_KEY') : []),
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${main.provider}`,
    `    model: ${q(main.model)}`,
    // With ENSAIO_CEREBRO_PADRAO=nao, the route stays in the catalog without becoming everyone's brain:
    // the brain uses the bot's model (decision 17), and switching through conversation (bot_model,
    // "cerebro" layer) can be tested.
    ...(brain?.asDefault ? ['- id: open-bots', '  name: dsh-open-bots', '  config:', '    cerebro:', '      provider: cerebro', `      model: ${q(brain.model)}`] : []),
    ...searchLines(),
    '',
  ].join('\n')
}

/**
 * With ENSAIO_BUSCA=brave, the test profile's web_search is answered by dsh-web-search-brave, which
 * must be installed in it (dsh plugin --profile web add, with the test DSH_HOME) and receives the
 * key through the BRAVE_API_KEY variable. The `web` line is replaced whole, so fetch goes along.
 */
function searchLines() {
  if (process.env.ENSAIO_BUSCA?.trim().toLowerCase() !== 'brave') return []
  // Without the plugin in the test profile, the line would point to a provider nobody registered.
  const dependencies = JSON.parse(readFileSync(profileManifest, 'utf8')).dependencies ?? {}
  if (!('@deads-inc/dsh-web-search-brave' in dependencies)) {
    throw new Error('ENSAIO_BUSCA=brave needs dsh-web-search-brave in the test profile: install it with "dsh plugin --profile web add file:<plugin folder>" and the trial run DSH_HOME')
  }
  return ['- id: web', '  config:', '    searchProvider: brave-search', '    fetchProvider: http']
}

/**
 * Route from the .env with the given prefix, or null without a model. <prefix>_MODEL_ID is the default
 * model; <prefix>_MODELS adds more to the same route, separated by commas. The key, from
 * <prefix>_API_KEY or from the vault by the name in <prefix>_API_KEY_REF, goes into the test Harness's
 * environment only.
 */
function routeFromEnv(prefix, provider) {
  const model = process.env[`${prefix}_MODEL_ID`]?.trim()
  if (!model) return null
  const baseURL = process.env[`${prefix}_BASE_URL`]?.trim()
  if (!baseURL) throw new Error(`${prefix}_MODEL_ID needs ${prefix}_BASE_URL in the .env (see .env.example)`)
  const first = parseModel(model, /^(1|true|sim|yes)$/i.test(process.env[`${prefix}_MODEL_IMAGES`]?.trim() ?? ''))
  const more = (process.env[`${prefix}_MODELS`] ?? '').split(',').map((spec) => spec.trim()).filter(Boolean).map((spec) => parseModel(spec))
  const ref = process.env[`${prefix}_API_KEY_REF`]?.trim()
  if (!process.env[`${prefix}_API_KEY`]?.trim() && ref) env[`${prefix}_API_KEY`] = vaultKey(ref)
  const name = process.env[`${prefix}_PROVIDER`]?.trim() || provider
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`${prefix}_PROVIDER takes letters, digits, - and _: ${name}`)
  return {
    provider: name,
    model: first.id,
    models: [first, ...more.filter((one) => one.id !== first.id)],
    baseURL,
    hasKey: Boolean(env[`${prefix}_API_KEY`]?.trim()),
    asDefault: !/^(0|false|nao|não|no)$/i.test(process.env[`${prefix}_PADRAO`]?.trim() ?? ''),
  }
}

const main = routeFromEnv('ENSAIO', 'ensaio')
const brain = routeFromEnv('ENSAIO_CEREBRO', 'cerebro')
if (brain && !main) throw new Error('ENSAIO_CEREBRO_MODEL_ID also needs ENSAIO_MODEL_ID in the .env')
if (brain && brain.provider === main.provider) throw new Error(`the brain route needs its own name, not ${main.provider}`)
if (main) {
  writeFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), modelPatch(main, brain))
  const describe = (route) =>
    `route ${route.provider} at ${route.baseURL} (key ${route.hasKey ? 'set' : 'missing'}), default ${route.model}; models: ${route.models.map((one) => `${one.id}${one.images ? ' (images)' : ''}`).join(', ')}`
  console.log(`Trial run model: ${describe(main)}`)
  if (brain) console.log(`${brain.asDefault ? 'Brain model' : 'Extra route in the catalog (the brain uses the bot model)'}: ${describe(brain)}`)
} else {
  console.log('No ENSAIO_MODEL_ID in the .env: the test Harness starts without a model.')
}

console.log(`\nTest folder: ${home}\nStarting dsh web; stop with Ctrl+C.\n`)
const web = start(cli, ['web', '--no-open', '--port', '0'], { env })
web.on('exit', (code) => process.exit(code ?? 0))

// Stopping the trial run also stops the server. On Windows, dsh web runs under cmd.exe, and killing
// only cmd would leave the server up: taskkill /T takes the whole tree.
function stopServer() {
  if (web.exitCode !== null) return
  if (process.platform === 'win32') runSync('taskkill', ['/pid', String(web.pid), '/T', '/F'], { stdio: 'ignore' })
  else web.kill('SIGTERM')
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    stopServer()
    process.exit(130)
  })
}
process.on('exit', stopServer)

// Used with node --import: the @deepseek-ai/* packages imported by the plugin and the tests
// come from a separately installed Harness, as a Harness profile would provide them. The folder
// comes from DSH_HARNESS; without it, from the minimum engines.dsh version installed by
// scripts/harness.mjs.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// A test never touches everyday data: each test process gets a temporary DSH_HOME, even if the
// environment brings another. On 2026-11-02, the load test mounted the plugin without a folder and
// the 0.0.20 migration ran in a real <DSH_HOME>/open-bots folder (nothing was lost, but it must
// not happen).
const testHome = mkdtempSync(path.join(os.tmpdir(), 'dsh-open-bots-teste-'))
process.env.DSH_HOME = testHome
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }))

const plugin = fileURLToPath(new URL('..', import.meta.url))

function defaultHarness() {
  const range = JSON.parse(readFileSync(path.join(plugin, 'package.json'), 'utf8')).engines.dsh
  return path.join(plugin, 'dev', 'harness', /^>=(\S+)/.exec(range)[1])
}

const harness = path.resolve(process.env.DSH_HARNESS || defaultHarness())
if (!existsSync(path.join(harness, 'node_modules', '@deepseek-ai', 'cordis'))) {
  throw new Error(`Harness not installed at ${harness}. Run first: node scripts/harness.mjs`)
}

register('./harness-hooks.mjs', import.meta.url, {
  data: {
    plugin: pathToFileURL(plugin).href,
    harness: pathToFileURL(harness + path.sep).href,
    anchor: pathToFileURL(path.join(harness, 'package.json')).href,
  },
})

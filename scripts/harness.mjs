// Tests the plugin against the Harness published on npm, installed in a separate folder
// (dev/harness/<version>, outside Git).
//
// Usage:
//   node scripts/harness.mjs                  the minimum version of engines.dsh and the newest
//                                             published within the range
//   node scripts/harness.mjs 0.2.1-rc.5 ...   the requested versions
//   DSH_HARNESS=<folder> node scripts/harness.mjs --local
//                                             a Harness already installed in that folder
//
// npm installs without running install scripts (--ignore-scripts): the tests only read the
// Harness's JavaScript packages.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { npm, runSync } from './run.mjs'
import { compare, inRange } from './semver.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const range = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).engines.dsh
const minimum = /^>=(\S+)/.exec(range)[1]

function published() {
  const result = runSync(npm, ['view', '@deepseek-ai/dsh', 'versions', '--json'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error('npm view @deepseek-ai/dsh failed')
  return JSON.parse(result.stdout).filter((version) => inRange(version, range)).sort(compare)
}

function install(version) {
  const dir = path.join(root, 'dev', 'harness', version)
  if (existsSync(path.join(dir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'))) return dir
  mkdirSync(dir, { recursive: true })
  const manifest = {
    name: 'dsh-open-bots-harness',
    private: true,
    description: 'npm Harness used only by the dsh-open-bots tests. Created by scripts/harness.mjs.',
    dependencies: { '@deepseek-ai/dsh': version },
  }
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`installing @deepseek-ai/dsh@${version} in ${dir}`)
  const result = runSync(npm, ['install', '--prefix', dir, '--ignore-scripts', '--no-package-lock', '--no-fund', '--no-audit'])
  if (result.status !== 0) throw new Error(`npm install failed for ${version}`)
  return dir
}

function runTests(dir, label) {
  console.log(`\n== tests against Harness ${label}`)
  const result = runSync(process.execPath, ['--import', './test/harness-loader.mjs', '--test', 'test/unit/*.test.mjs', 'test/runtime/*.test.mjs'], {
    cwd: root,
    env: { ...process.env, DSH_HARNESS: dir },
  })
  return result.status === 0
}

const args = process.argv.slice(2)
const results = []
if (args.includes('--local')) {
  const dir = process.env.DSH_HARNESS
  if (!dir) throw new Error('--local needs DSH_HARNESS with the Harness folder')
  results.push([`local (${dir})`, runTests(dir, `local (${dir})`)])
} else {
  let versions = args
  if (!versions.length) {
    const inside = published()
    versions = [...new Set([minimum, inside.at(-1)].filter(Boolean))]
  }
  for (const version of versions) {
    if (!inRange(version, range)) throw new Error(`${version} is outside the range ${range}`)
    results.push([version, runTests(install(version), version)])
  }
}

console.log('\n== summary')
for (const [label, ok] of results) console.log(`${ok ? 'ok   ' : 'FAIL '} ${label}`)
process.exit(results.every(([, ok]) => ok) ? 0 : 1)

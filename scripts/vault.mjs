// Reads one key from the everyday Harness vault (<Harness home>/.credentials.yaml), by name, for the
// trial-run scripts. Read-only: the value is returned to the caller and never written or printed.
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The value of the key `name` in the vault of the Harness home (DSH_HOME, else ~/.dsh). */
export function vaultKey(name, home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')) {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`invalid key name: ${name}`)
  const vault = path.join(home, '.credentials.yaml')
  if (!existsSync(vault)) throw new Error(`no Harness vault at ${vault}`)
  let value = readFileSync(vault, 'utf8').match(new RegExp(`^[ \\t]+${name}[ \\t]*:[ \\t]*(.*)$`, 'm'))?.[1]?.trim() ?? ''
  if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
  if (!value) throw new Error(`the key ${name} is not in the Harness vault (${vault})`)
  return value
}

// Plugin data folders. The Harness has no official data folder for plugins: the root is
// DSH_HOME, or ~/.dsh when the variable is not set, as the Harness itself does.
import os from 'node:os'
import path from 'node:path'

/** Harness folder: DSH_HOME if set, otherwise ~/.dsh. */
export function dshHome(env = process.env) {
  const value = env.DSH_HOME?.trim()
  return value ? path.resolve(value) : path.join(os.homedir(), '.dsh')
}

/** Plugin data root: <DSH_HOME>/open-bots, or the folder given in the configuration. */
export function dataRoot(config = {}, env = process.env) {
  const home = typeof config.home === 'string' ? config.home.trim() : ''
  return home ? path.resolve(home) : path.join(dshHome(env), 'open-bots')
}

/** Files of a bot and of the user inside the data root. */
export function botPaths(root, botId) {
  const dir = path.join(root, 'bots', botId)
  return {
    dir,
    profile: path.join(dir, 'perfil.md'),
    persona: path.join(dir, 'persona.md'),
    history: path.join(dir, 'historico.jsonl'),
    registry: path.join(dir, 'registro'),
    skills: path.join(dir, 'skills'),
    work: path.join(dir, 'trabalho'),
  }
}

export const userProfilePath = (root) => path.join(root, 'usuario', 'perfil.md')
export const userPersonaPath = (root) => path.join(root, 'usuario', 'persona.md')
export const userRegistryPath = (root) => path.join(root, 'usuario', 'registro')

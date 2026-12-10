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
    tmp: path.join(dir, 'trabalho', 'tmp'),
  }
}

const comparable = (value) => {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
/** The same folder, whatever the slashes, the trailing separator or (on Windows) the case. */
export const samePath = (a, b) => Boolean(a) && Boolean(b) && comparable(a) === comparable(b)
/** `child` is `parent` or sits inside it. */
export function isInside(child, parent) {
  const relative = path.relative(comparable(parent), comparable(child))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export const userProfilePath = (root) => path.join(root, 'usuario', 'perfil.md')
export const userPersonaPath = (root) => path.join(root, 'usuario', 'persona.md')
export const userRegistryPath = (root) => path.join(root, 'usuario', 'registro')
/** Requests from one bot to another, format 1 (up to 0.5.9): read on the first run of format 2, then only its last number follows. */
export const requestsPath = (root) => path.join(root, 'pedidos.json')
/** The requests ledger (ledger.js): running and ended requests between bots, changed under the file's lock. */
export const requestsV2Path = (root) => path.join(root, 'pedidos.v2.json')
/** The records of what happened outside each bot's own conversation, owed to it or already delivered (outside.js). */
export const outsidePath = (root) => path.join(root, 'registros.json')
/** Rooms of bots (rooms.js): one file per room, with its members, its thread and each member's reading point. */
export const roomsDir = (root) => path.join(root, 'salas')
export const roomPath = (root, roomId) => path.join(root, 'salas', `${roomId}.json`)
/** Initial system prompt pinned per conversation (prompt.js), so edits mid-conversation never rewrite node 0. */
export const promptPinsPath = (root) => path.join(root, 'prompt-base.json')

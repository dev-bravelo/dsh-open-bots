// The requests ledger: one record per request between bots (messages.js), in pedidos.v2.json.
// - Every change is a read, a change and a write under the file's lock (files.update), so two
//   processes on the same data folder (the Desktop and `dsh web`) never overwrite each other and
//   never repeat a number. Before 2026-12-02 the whole file was rewritten from one process's memory.
// - A request is recorded before its work conversation is born ("criado"), then "iniciado", then
//   it ends once and moves to the ended list. A second ending of the same number changes nothing.
// - Each running record names its owner (an instance of this module, in a process). Another
//   instance takes a record only when its owner is gone: an instance of the same process that was
//   replaced, or a process that ended or has not been heard from for a while.
// - The old file (pedidos.json, format 1) is read on the first run. From then on it only follows
//   the last number, with no running requests, so an older version put back neither repeats a
//   number nor announces as lost what this version already answered. A copy of it is kept first.
// - An unreadable file is kept aside and the numbering goes on from the highest number found.
import { randomUUID } from 'node:crypto'

export const LEDGER_VERSION = 2
/** An owner not heard from for this long is taken as gone. */
export const OWNER_STALE_MS = 120_000
/** Ended requests kept, and for how long. */
export const DONE_LIMIT = 150
export const DONE_DAYS = 14
/** Notices kept for one bot until it reads them; past this, the oldest leave. */
export const NOTICE_KEEP = 20

/** Is the process running? A signal that is refused (EPERM) still means it exists. */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Files kept in memory, with the interface of files.js: for a ledger with no data folder, and for the tests. */
export function memoryFiles(initial = {}) {
  const key = (file) => file.replaceAll('\\', '/')
  const store = new Map(Object.entries(initial).map(([file, text]) => [key(file), text]))
  return {
    read: (file) => store.get(key(file)) ?? '',
    write: async (file, text) => void store.set(key(file), text),
    async update(file, transform) {
      const before = store.get(key(file)) ?? ''
      const result = transform(before)
      if (result.text !== before) store.set(key(file), result.text)
      return result
    },
  }
}

const parse = (text) => {
  try {
    // A byte order mark (a hand edit saved by some editors) is not part of the JSON.
    const data = JSON.parse(text.replace(/^\uFEFF/, ''))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : undefined
  } catch {
    return undefined
  }
}
const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [])
const highest = (items) => items.reduce((max, item) => Math.max(max, Number(item.numero) || 0), 0)
/** The highest number still legible in a file that no longer parses. */
function numberIn(raw) {
  let max = 0
  for (const match of raw.matchAll(/"(?:ultimo|numero)"\s*:\s*(\d+)/g)) max = Math.max(max, Number(match[1]))
  return max
}
const serialize = (data) => `${JSON.stringify(data, null, 1)}\n`
const copy = (value) => JSON.parse(JSON.stringify(value))

export function createLedger({ file, legacyFile, files, now = () => Date.now(), instance = randomUUID(), pid = process.pid, alive = pidAlive, doneLimit = DONE_LIMIT, doneDays = DONE_DAYS, noticeKeep = NOTICE_KEEP, warn = () => {} }) {
  if (!file || !files) throw new Error('ledger: file and files are required')

  const legacyText = () => (legacyFile ? files.read(legacyFile) : '')

  /** The ledger as an object, from the files' text: format 2, or the old file on the first run, or empty. */
  function load(text, oldText = legacyText()) {
    const old = parse(oldText)
    const floor = Number(old?.ultimo) || 0
    if (!text.trim()) {
      // The old file's running requests had already started; its ended ones are shown as they were.
      const pendentes = list(old?.pendentes).map((item) => ({ estado: 'iniciado', ...item }))
      const feitos = list(old?.feitos)
      return { versao: LEDGER_VERSION, ultimo: Math.max(floor, highest(pendentes), highest(feitos)), pendentes, feitos, avisos: [], donos: {} }
    }
    const data = parse(text)
    if (!data) return { versao: LEDGER_VERSION, ultimo: Math.max(floor, numberIn(text)), pendentes: [], feitos: [], avisos: [], donos: {} }
    data.versao = LEDGER_VERSION
    data.pendentes = list(data.pendentes)
    data.feitos = list(data.feitos)
    data.avisos = list(data.avisos)
    data.donos = data.donos && typeof data.donos === 'object' ? data.donos : {}
    // An older version put back for a while left its running requests in the old file: they join
    // this one, with no owner, so the next instance gives each its outcome. The old file lists
    // nothing as running after every write here, so what it lists is new.
    const known = new Set([...data.pendentes, ...data.feitos].map((item) => item.numero))
    for (const item of list(old?.pendentes)) if (!known.has(item.numero)) data.pendentes.push({ estado: 'iniciado', ...item })
    data.ultimo = Math.max(Number(data.ultimo) || 0, floor, highest(data.pendentes), highest(data.feitos), highest(data.avisos))
    return data
  }

  /**
   * Is another owner still there? One in another process: its process runs and it was heard from
   * lately. One in this process is an instance of this module that was replaced (a process has one
   * live instance at a time), so it is gone: what it ran is taken at once, with nothing handed over
   * in memory, which a reload of the whole plugin would lose.
   */
  const ownerAlive = (owner) => Boolean(owner) && owner.pid !== pid && alive(owner.pid) && now() - Date.parse(owner.visto) < OWNER_STALE_MS

  /** This instance is listed while it owns a running request; owners that are gone and own nothing leave. */
  function stamp(data) {
    if (data.pendentes.some((item) => item.dono === instance)) data.donos[instance] = { pid, visto: new Date(now()).toISOString() }
    else delete data.donos[instance]
    for (const id of Object.keys(data.donos)) {
      if (id !== instance && !ownerAlive(data.donos[id]) && !data.pendentes.some((item) => item.dono === id)) delete data.donos[id]
    }
  }

  /** Before the first write: a copy of the old file, and of a file that no longer parses. Nothing is deleted. */
  async function keepAside() {
    const raw = files.read(file)
    if (raw.trim() && !parse(raw)) {
      await files.write(`${file}.ilegivel-${now()}`, raw)
      warn('o registro de pedidos entre bots estava ilegível: foi guardado ao lado e a numeração continua')
    }
    const old = legacyText()
    if (!raw.trim() && old.trim() && !files.read(`${legacyFile}.antes-da-v2`)) await files.write(`${legacyFile}.antes-da-v2`, old)
  }

  /** The old file follows the last number and lists nothing as running: this file answers for those now. */
  async function mirror(ultimo) {
    if (!legacyFile) return
    // Missing (the plugin started on this version) or unreadable: written with the last number, or an
    // older version put back would start over from #1 (review, 2026-12-02). The unreadable one is kept aside.
    const raw = legacyText()
    if (raw.trim() && !parse(raw)) await files.write(`${legacyFile}.ilegivel-${now()}`, raw)
    await files.update(legacyFile, (before) => {
      const old = parse(before)
      if (!old) return { text: serialize({ ultimo, pendentes: [], feitos: [] }) }
      if ((Number(old.ultimo) || 0) >= ultimo && !list(old.pendentes).length) return { text: before }
      return { text: serialize({ ...old, ultimo: Math.max(Number(old.ultimo) || 0, ultimo), pendentes: [] }) }
    })
  }

  /** One change, under the file's lock. `change` edits the ledger in place and returns the value to give back. */
  async function mutate(change) {
    await keepAside()
    let value
    let ultimo = 0
    await files.update(file, (before) => {
      const data = load(before)
      value = change(data)
      stamp(data)
      ultimo = data.ultimo
      return { text: serialize(data) }
    })
    await mirror(ultimo).catch((error) => warn(`o arquivo antigo de pedidos entre bots não acompanhou o novo: ${error?.message ?? error}`))
    return value
  }

  /** The last reading, kept while neither file changes: the screen and each model step read it. */
  let seen

  return {
    instance,

    /** What is in the files now: the last number, the running requests and the ended ones. Read only; writes nothing. */
    read() {
      const text = files.read(file)
      const oldText = legacyText()
      if (!seen || seen.text !== text || seen.oldText !== oldText) {
        const { ultimo, pendentes, feitos, avisos } = load(text, oldText)
        seen = { text, oldText, value: { ultimo, pendentes, feitos, avisos } }
      }
      return seen.value
    },

    /** A new request, recorded before its work conversation is born. Returns it with its number. */
    create: (fields) =>
      mutate((data) => {
        const item = { ...fields, numero: data.ultimo + 1, estado: 'criado', dono: instance }
        data.ultimo = item.numero
        data.pendentes.push(item)
        return copy(item)
      }),

    /** Changes a running request; undefined when it is not running. */
    patch: (numero, fields) =>
      mutate((data) => {
        const item = data.pendentes.find((candidate) => candidate.numero === numero)
        if (!item) return undefined
        Object.assign(item, fields)
        return copy(item)
      }),

    /**
     * A running request ends: it leaves the running list and joins the ended one, without its owner.
     * Undefined when it is not running (already ended, here or in another process): one outcome, never two.
     */
    finish: (numero, fields) =>
      mutate((data) => {
        const index = data.pendentes.findIndex((candidate) => candidate.numero === numero)
        if (index < 0) return undefined
        const { dono: _owner, ...item } = { ...data.pendentes[index], ...fields }
        data.pendentes.splice(index, 1)
        const horizon = now() - doneDays * 86_400_000
        data.feitos = [...data.feitos.filter((done) => done.numero !== numero), item].filter((done) => Date.parse(done.fim) >= horizon).slice(-doneLimit)
        return copy(item)
      }),

    /**
     * The running requests this instance takes over, each once: those whose owner is gone (a
     * replaced instance of this process, a process that ended or went silent, or none, as the ones
     * read from the old file). An owner alive in another process keeps its own.
     */
    adopt: () =>
      mutate((data) => {
        const taken = data.pendentes.filter((item) => item.dono !== instance && !ownerAlive(data.donos[item.dono]))
        for (const item of taken) item.dono = instance
        return copy(taken)
      }),

    /**
     * A notice from one bot to another (`de`, `para`, `texto`, `em`): information that opens no work
     * and waits for no answer, kept until its target read it. It takes a number of the same sequence
     * as the requests. Past the limit of notices kept for one target, its oldest leave.
     */
    notice: (fields) =>
      mutate((data) => {
        const item = { ...fields, numero: data.ultimo + 1 }
        data.ultimo = item.numero
        data.avisos.push(item)
        const mine = data.avisos.filter((other) => other.para === item.para)
        const dropped = new Set(mine.slice(0, Math.max(0, mine.length - noticeKeep)).map((other) => other.numero))
        if (dropped.size) data.avisos = data.avisos.filter((other) => !dropped.has(other.numero))
        return copy(item)
      }),

    /** Notices leave: the ones read (`numeros`), or every one to or from a bot that was deleted (`bot`). */
    clearNotices: ({ numeros = [], bot } = {}) =>
      mutate((data) => {
        const read = new Set(numeros)
        data.avisos = data.avisos.filter((item) => !read.has(item.numero) && (!bot || (item.para !== bot && item.de !== bot)))
      }),

    /** Says this instance is still here (while it owns a running request). */
    beat: () => mutate(() => undefined),
  }
}

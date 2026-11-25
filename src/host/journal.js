// The brain's journal (docs/brain.md#the-journal): what each piece of the brain's work did, kept as
// JSON lines in bots/<id>/cerebro.jsonl so the person can read it on the "Cérebro" tab. It is a
// record for the person's eyes: nothing here is ever read back into a prompt, so it costs no token
// and changes no behaviour.
import { randomUUID } from 'node:crypto'
import { botPaths } from '../shared/paths.js'
import { parseHistory } from './files.js'

/** Entries kept per bot; the oldest leave. */
export const KEEP = 400
/** Each text of an entry is kept up to this many characters. */
export const TEXT_CHARS = 600
/** Entries per page of a read, and the most one read gives. */
export const PAGE = 40
export const MAX_PAGE = 100

const clip = (value, limit = TEXT_CHARS) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * How an applied item ended, read from the result its own check wrote (brain.js, `applyReview` and
 * `applyConsolidation`): `refused`, with the reason; `kept`, when the memory already had it; or `done`.
 */
export function outcomeOf(result) {
  const text = String(result ?? '')
  const refused = /^recusado:\s*(.*)$/s.exec(text)
  if (refused) return { outcome: 'refused', why: clip(refused[1], 200) }
  if (text === 'sem prova') return { outcome: 'refused', why: 'veio sem a prova' }
  if (text === 'o bot não disse isso') return { outcome: 'refused', why: 'o bot não disse isso' }
  if (/^(já está|igual)/.test(text)) return { outcome: 'kept' }
  return { outcome: 'done' }
}

/** Drops the empty fields, so a line of the file holds only what it says. */
const compact = (item) => Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)))

/** One applied item as the journal keeps it; `textOf(id)` gives the text of a fact by its id, when known. */
function itemOf({ kind, args = {}, result }, textOf) {
  const end = outcomeOf(result)
  const known = (id) => clip(textOf?.(id) ?? '')
  if (kind === 'gravar') return compact({ action: 'save', ...end, text: clip(args.texto), topic: clip(args.tema, 60), subject: clip(args.assunto, 60) })
  if (kind === 'superar') return compact({ action: 'supersede', ...end, id: String(args.id ?? ''), text: known(args.id) })
  if (kind === 'corrigir') return compact({ action: 'correct', ...end, subject: clip(args.assunto, 80), wrong: clip(args.errado), right: clip(args.certo), proof: clip(args.fonte) })
  if (kind === 'conduzir') return compact({ action: 'guide', ...end, subject: clip(args.assunto, 80), when: clip(args.quando), how: clip(args.como) })
  if (kind === 'juntar') return compact({ action: 'merge', ...end, text: clip(args.texto), topic: clip(args.tema, 60), from: (args.de ?? []).map((id) => compact({ id: String(id), text: known(id) })) })
  return compact({ action: String(kind), ...end })
}

/**
 * A review of a conversation's exchanges: how many it read and what was done with each thing it found.
 * `insteadOf`: the model chosen for the brain, when it failed and the bot's own did the work.
 */
export const reviewEntry = ({ sessionId, model, insteadOf, ms, read, done = [], textOf }) => compact({ kind: 'review', sessionId, model, insteadOf, ms, read, items: done.map((item) => itemOf(item, textOf)) })

/** A consolidation of one topic of the memory: the topic, its size before and after, and each item. */
export const consolidationEntry = ({ model, insteadOf, ms, topic, before, after, done = [], textOf }) => ({ ...compact({ kind: 'consolidation', model, insteadOf, ms, topic: clip(topic, 60), items: done.map((item) => itemOf(item, textOf)) }), before, after })

/** How a task ended, in the journal's own words: the task's result schema says it in the model's language. */
const TASK_STATES = { pronto: 'ready', parcial: 'partial', falhou: 'failed', precisa_autorizacao: 'needs-authorization', timeout: 'timeout', failed: 'failed', canceled: 'canceled' }

/** A requested task that ended: what was asked, for whom (`tell` the person, or for the bot to `use`), how it ended and what it brought. */
export const taskEntry = ({ sessionId, task, para, state, summary, reason, ms }) =>
  // A state the schema does not name is not taken for a success: the task `ended`, and the summary says how.
  compact({ kind: 'task', sessionId, task: clip(task, 300), for: para === 'usar' ? 'use' : 'tell', state: TASK_STATES[String(state ?? '').trim()] ?? 'ended', summary: clip(summary), reason: clip(reason, 300), ms })

/** A piece of work that failed, and until when that part of the brain rests because of it. */
export const failureEntry = ({ sessionId, what, reason, model, restUntil }) => compact({ kind: 'failure', sessionId, what, reason: clip(reason, 300), model, restUntil: restUntil || undefined })

/** The person turned the bot's brain `on` or `off`. */
export const switchEntry = ({ to }) => ({ kind: 'switch', to: to === 'off' ? 'off' : 'on' })

/**
 * The journal of every bot under the data root. `record` never throws for a reason of the entry
 * itself: the caller decides what to do with a disk failure. `read` gives a page, newest first.
 */
export function createJournal({ root, files, now = Date.now, onChange = () => {} }) {
  const file = (botId) => botPaths(root, botId).journal
  /** When each bot's journal last grew, for the interface to know there is something new. */
  const last = new Map()
  const entriesOf = (botId) => parseHistory(files.read(file(botId))).filter((entry) => entry && typeof entry.id === 'string' && typeof entry.kind === 'string' && Number.isFinite(entry.at))

  async function record(botId, entry) {
    const stored = { v: 1, id: `j-${randomUUID().slice(0, 12)}`, at: now(), ...entry }
    await files.update(file(botId), (text) => {
      const lines = text.split('\n').filter((line) => line.trim())
      lines.push(JSON.stringify(stored))
      return { text: `${lines.slice(-KEEP).join('\n')}\n` }
    })
    last.set(botId, stored.at)
    onChange()
    return stored
  }

  /** A page of the bot's journal, newest first: the entries before the one with id `before`, or the latest. */
  function read(botId, { before = '', limit = PAGE } = {}) {
    const all = entriesOf(botId)
    const at = before ? all.findIndex((entry) => entry.id === before) : -1
    const older = at >= 0 ? all.slice(0, at) : all
    const size = Math.min(Math.max(1, Math.floor(Number(limit)) || PAGE), MAX_PAGE)
    return { entries: older.slice(-size).reverse(), more: older.length > size, since: all[0]?.at ?? null }
  }

  /** When the bot's journal last grew (0 with none): read from the file once, then kept. */
  function lastAt(botId) {
    if (!last.has(botId)) last.set(botId, entriesOf(botId).at(-1)?.at ?? 0)
    return last.get(botId)
  }

  return { record, read, lastAt }
}

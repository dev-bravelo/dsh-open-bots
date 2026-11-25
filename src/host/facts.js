// Memory facts: one line per fact, with date, id and the fields judgment needs (origin, subject
// and status), which the user reads and corrects by hand and which bot_memory_forget finds by
// id. This holds the pure rules: format, secret filter, topic name valid on Windows and Mac,
// and word search, with simple variation and only what is active.
//
// Size never refuses a fact (decision of 2026-11-24): a text longer than a line is kept whole as
// the fact's body, in its own file, and the line holds a short summary marked "corpo".
import { randomUUID } from 'node:crypto'

/** The size of a fact's line. A longer text is not refused: it becomes the fact's body (factLine). */
export const FACT_LIMIT = 400
/**
 * The size of a topic's active facts from which the topic is due for the brain's consolidation. It
 * does not refuse a write: until 2026-11-24 it did, and the bot was told to forget facts to make room.
 */
export const TOPIC_FILE_LIMIT = 30000
/** How much of a long text goes on the fact's line, before the cut at a sentence or word. */
const SUMMARY_CHARS = 240
const SUMMARY_MIN = 80
/** A fact line from before 0.0.20, without the new fields, is read this way. */
export const ORIGEM_MIGRADA = 'migrado'

const FACT_LINE = /^- \[(\d{4}-\d{2}-\d{2})\] (.*) \((f-[a-z0-9]+)(?:; ([^)]*))?\)\s*$/
const CARRIED = /^\s*(origem|assunto)\s+(.+?)\s*$/

/**
 * "- [2026-10-31] Prefers short answers. (f-3k9q2a; origem c-1a2b3c4d; assunto estilo; ativo)"
 * `corpo`: the line is the summary of a longer text, kept whole in the fact's body file.
 */
export function formatFact(text, id, { date = new Date().toISOString().slice(0, 10), origem = ORIGEM_MIGRADA, assunto = '', situacao = 'ativo', corpo = false } = {}) {
  // The fields go inside the parentheses, separated by semicolons: both characters are removed from the value.
  const clean = (value) => String(value ?? '').replace(/[;)]/g, ' ').replace(/\s+/g, ' ').trim()
  const carried = [clean(origem) && `origem ${clean(origem)}`, clean(assunto) && `assunto ${clean(assunto)}`, corpo && 'corpo', situacao === 'superado' ? 'superado' : 'ativo']
  return `- [${date}] ${text} (${id}; ${carried.filter(Boolean).join('; ')})`
}

/**
 * The line of a fact for a text of any size: the text itself when it fits in FACT_LIMIT, otherwise its
 * beginning, cut at the end of a sentence (or at a word) and closed with "…". `long` says the text
 * needs a body. The text arrives with its whitespace already collapsed.
 */
export function factLine(text) {
  if (text.length <= FACT_LIMIT) return { line: text, long: false }
  const head = text.slice(0, SUMMARY_CHARS)
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))
  const word = head.lastIndexOf(' ')
  let cut = sentence >= SUMMARY_MIN ? sentence + 1 : word >= SUMMARY_MIN ? word : SUMMARY_CHARS
  // Never half of a character written in two units (an emoji), which a text with no space could leave.
  if (/[\uD800-\uDBFF]/.test(head[cut - 1] ?? '')) cut--
  return { line: `${head.slice(0, cut).trimEnd()} …`, long: true }
}

export const newFactId = () => `f-${randomUUID().replace(/-/g, '').slice(0, 8)}`

function carriedOf(raw = '') {
  const carried = { origem: '', assunto: '', situacao: 'ativo', corpo: false }
  for (const part of raw.split(';')) {
    const pair = CARRIED.exec(part)
    if (pair) carried[pair[1]] = pair[2]
    else if (/^\s*superado\s*$/.test(part)) carried.situacao = 'superado'
    else if (/^\s*corpo\s*$/.test(part)) carried.corpo = true
  }
  return carried
}

/** The facts in a file; a line from before 0.0.20 has no fields and is read as active and migrated. */
export function parseFacts(text) {
  const facts = []
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const match = FACT_LINE.exec(line)
    if (!match) continue
    const [, date, factText, id, raw] = match
    const carried = carriedOf(raw)
    facts.push({
      date,
      text: factText,
      id,
      origem: carried.origem || ORIGEM_MIGRADA,
      assunto: carried.assunto,
      situacao: carried.situacao,
      corpo: carried.corpo,
    })
  }
  return facts
}

/**
 * Marks the fact with this id as superseded, keeping the line: it leaves every context and search,
 * and whoever reads the file by hand can bring it back by writing "ativo". Returns the new text and
 * whether it was found.
 */
export const supersedeFact = (text, id) => withStatus(text, id, 'superado')

/** Marks a superseded fact as active again (the undo of supersedeFact); returns the new text and whether it was found. */
export const reviveFact = (text, id) => withStatus(text, id, 'ativo')

function withStatus(text, id, situacao) {
  let found = false
  const lines = text.replace(/\r\n/g, '\n').split('\n').map((line) => {
    const match = FACT_LINE.exec(line)
    if (match?.[3] !== id) return line
    found = true
    const carried = carriedOf(match[4])
    return formatFact(match[2], id, { date: match[1], origem: carried.origem, assunto: carried.assunto, situacao, corpo: carried.corpo })
  })
  return { text: lines.join('\n'), found }
}

/** A topic's text split into what stays (every line but the superseded facts) and the superseded fact lines. */
export function splitSuperseded(text) {
  const kept = []
  const superseded = []
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const match = FACT_LINE.exec(line)
    ;(match && carriedOf(match[4]).situacao === 'superado' ? superseded : kept).push(line)
  }
  return { kept: kept.join('\n'), superseded }
}

/**
 * The size that counts toward a topic's limit: every line but the superseded facts, which stay in the
 * file only to be brought back. On 2026-11-12 a topic in use was at 29,372 of 30,000 characters; a
 * consolidation that supersedes its repeats must free that room.
 */
export const activeLength = (text) => splitSuperseded(text).kept.length

/** Removes the line of the fact with this id; returns the new text and whether it was found. */
export function removeFact(text, id) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const kept = lines.filter((line) => FACT_LINE.exec(line)?.[3] !== id)
  return { text: kept.join('\n'), found: kept.length !== lines.length }
}

const SECRET_PATTERNS = [
  /\b(senha|password|passwd|pwd|token|api[ _-]?key|chave( de)? api|secret|segredo)\b\s*[:=]/i,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/,
  /\bnvapi-[A-Za-z0-9_-]{16,}/,
  /\bhf_[A-Za-z0-9]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

function luhn(digits) {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i])
    if (i % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2
    sum += digit
  }
  return sum % 10 === 0
}

/** The reason, if the text looks like a password, key, token or card; otherwise undefined. */
export function secretReason(text) {
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) return 'tem cara de senha, chave ou token'
  // Links are left out; a long key mixes upper case, lower case and digits, unlike commit hashes
  // and UUIDs, which have only lower case and digits.
  const withoutLinks = text.replace(/\bhttps?:\/\/\S+/gi, ' ')
  for (const token of withoutLinks.match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []) {
    if (/[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token)) return 'tem um trecho longo com cara de chave'
  }
  // Cards have 15 to 19 digits; a phone number with the Brazilian country code has 13 and is left out.
  for (const candidate of withoutLinks.match(/\b\d(?:[ -]?\d){14,18}\b/g) ?? []) {
    const digits = candidate.replace(/\D/g, '')
    if (digits.length >= 15 && digits.length <= 19 && luhn(digits)) return 'tem cara de número de cartão'
  }
  return undefined
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** Topic name that is valid as a file on Windows and Mac; empty becomes "geral". */
export function topicName(raw) {
  const clean = String(raw ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[. -]+$/g, '')
    .slice(0, 60)
    .replace(/[. -]+$/g, '')
  if (!clean || RESERVED.test(clean)) return clean ? `${clean}-tema` : 'geral'
  return clean
}

const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const words = (text) => fold(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1)

/** Comparison stem: from 5 letters on, the prefix, so "viagem" finds "viagens". */
const stem = (word) => (word.length >= 5 ? word.slice(0, 5) : word)

/**
 * Words that do not say the subject (already accent-free). The automatic search uses the whole user
 * message: without removing these, "como você está?" matched "festa" and "estava" and brought up loose facts.
 */
const STOPWORDS = new Set(
  'a o os as um uma uns umas de do da dos das em no na nos nas por para pra pro com sem que se e ou mas como quando onde qual quais quem eu voce vc ele ela eles elas me te lhe meu minha meus minhas seu sua seus suas teu tua isso isto esse essa este esta aquele aquela aquilo ja nao sim muito mais menos bem tem ter tenho tinha foi era ser sou estou estava ta to fazer faz fez vai vou aqui ai la entao tambem so ate sobre oi ola tudo todo toda coisa gente agora hoje alguma algum algo ne pode quer'.split(' '),
)

/** Similar: at least two subject words in common and most of the words of the smaller fact. */
const SIMILAR_MIN_COMMON = 2
const SIMILAR_OVERLAP = 0.6
/**
 * And, for similarFact, a share of the larger text too: a fact of three words ("O usuário se chama X") had
 * most of its words in any long text that named the person and used one common verb, and the save was
 * held back by a warning about an unrelated fact (seen twice on 2026-11-25).
 */
const SIMILAR_LARGER = 0.2
const meaning = (text) => new Set(words(text).filter((word) => word.length >= 4 && !STOPWORDS.has(word)).map(stem))

/** How much meaning two texts share: 0 with nothing in common, 1 when the smaller one is entirely in the other. */
function overlap(a, b) {
  const left = meaning(a)
  const right = meaning(b)
  if (!left.size || !right.size) return 0
  let common = 0
  for (const word of left) if (right.has(word)) common++
  return common >= SIMILAR_MIN_COMMON ? common / Math.min(left.size, right.size) : 0
}

/** The two texts say almost the same thing (note subject, fact): the criterion of similarFact. */
export const sameMeaning = (a, b) => overlap(a, b) >= SIMILAR_OVERLAP

/** How many subject words (by stem) two texts share. */
export function sharedWords(a, b) {
  const right = meaning(b)
  let common = 0
  for (const word of meaning(a)) if (right.has(word)) common++
  return common
}

/**
 * The numbers in a text that none of the sources has (amounts, dates, times, versions), compared without
 * thousands separators. The subject words leave out anything under four characters, and a changed
 * amount or date is the worst thing a rewrite can bring.
 */
export function newNumbers(text, sources) {
  const numbers = (value) => (fold(value).match(/\d+(?:[.,]\d+)*/g) ?? []).map((number) => number.replace(/[.,](?=\d{3}\b)/g, ''))
  const known = new Set(sources.flatMap(numbers))
  return [...new Set(numbers(text))].filter((number) => !known.has(number))
}

/**
 * How much of a text's meaning comes from the sources: the share of its subject words (by stem) that
 * appear in any of them, from 0 to 1; 1 for a text with no subject word. A consolidation rewrites and
 * never adds: what the model writes must come from the facts it replaces.
 */
export function covered(text, sources) {
  const own = meaning(text)
  if (!own.size) return 1
  const from = new Set(sources.flatMap((source) => [...meaning(source)]))
  let found = 0
  for (const word of own) if (from.has(word)) found++
  return found / own.size
}

/**
 * The active fact that says almost the same as the new text: the same subject, or mostly the
 * same meaningful words (by stem). In brain stage A2, a conversation saved "the user is
 * vegetarian" four times in different words, and refusing identical text caught none of them.
 * Returns the fact, or nothing.
 */
export function similarFact(entries, text, assunto = '') {
  const axis = fold(String(assunto ?? '')).trim()
  let best
  let bestScore = 0
  for (const entry of entries) {
    if (entry.situacao === 'superado') continue
    if (axis && fold(String(entry.assunto ?? '')).trim() === axis) return entry
    const score = overlap(text, entry.text)
    if (score >= SIMILAR_OVERLAP && score > bestScore && sharedWords(text, entry.text) / Math.max(meaning(text).size, meaning(entry.text).size) >= SIMILAR_LARGER) {
      best = entry
      bestScore = score
    }
  }
  return best
}

/**
 * Word search, without accents or case, with simple variation by stem and only what is
 * active. Common words in the query are dropped; each fact gets two points per query word
 * that appears whole and one when only the stem matches ("viagem" and "viagens"). A fact with a
 * body is searched in the whole text, not only in its line. Returns the best ones, newest first on a tie.
 */
export function searchFacts(entries, query, limit = 20) {
  const wanted = [...new Set(words(query))].filter((word) => !STOPWORDS.has(word))
  if (!wanted.length) return []
  return entries
    .filter((entry) => entry.situacao !== 'superado')
    .map((entry) => {
      const hayWords = new Set(words(`${entry.assunto ?? ''} ${entry.topic ?? ''} ${entry.body || entry.text}`))
      let score = 0
      for (const word of wanted) {
        if (hayWords.has(word)) score += 2
        else if ([...hayWords].some((hay) => hay.startsWith(stem(word)))) score += 1
      }
      return { ...entry, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.date.localeCompare(a.date))
    .slice(0, limit)
}

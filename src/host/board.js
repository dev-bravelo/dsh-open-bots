// The brain's board (docs/brain.md, slice 1): what the brain gathers for the bot's conversation, one
// note per subject. The board belongs to the current conversation: it resets when the bot starts
// another. Notes have fields, not free text: in stage A2, free text let the brain write orders about
// the conversation ("we have already asked for the story 5 times"); the format only has room for
// each note's role (decision 16).
// Three kinds: the fact, which the bot may tell; the conduct, a technique of the bot's craft (when
// to use it and how to apply it, in intention and principle, 0.0.25), which the bot applies and never
// tells (leak fix, 0.0.24); and the correction, an error in the bot's last answer, which the bot fixes
// on its next line and which then leaves the board (direction of 2026-11-11, docs/brain.md).
import { sameMeaning } from './facts.js'

/** Decision 14: each block of the board holds up to about 1,500 characters. */
export const BOARD_LIMIT = 1500
export const NOTE_LIMIT = 600
export const KINDS = ['fato', 'conducao', 'correcao']
/**
 * Techniques the board keeps; the oldest drops out on its own (shared layer for bots that lead the
 * person, 0.0.26). In a therapy test session, the brain hit the limit 2 to 4 times before blindly
 * erasing a note; in a session that moves fast, the old technique no longer serves.
 */
export const CONDUCT_KEEP = 3

/** Quoted passages: double, curly, angular or single (single only outside a word, as in "d'água"). */
const QUOTES = /["“«]([^"”»]*)["”»]|‘([^’]*)’|(?:^|(?<=[\s(:]))'([^']+)'(?=[\s.,;:!?)]|$)/gu

/**
 * Canned line in a conduct note: "Ex.:", "exemplo de fala" (sample line) or a quoted line of four
 * words or more. A single quoted word (like "nada") and the person's own words, which the brain
 * quotes to say what to react to (`heard`, the text of the exchanges), pass. In a test session
 * (2026-11-03), the bot repeated the note's sample line word for word and the session turned into a script.
 */
export function scripted(text, heard = '') {
  const said = fold(heard)
  if (/(^|[\s(])ex\.?\s*:|exemplo de fala/iu.test(text)) return true
  return [...String(text).matchAll(QUOTES)]
    .map((quote) => (quote[1] ?? quote[2] ?? quote[3]).trim())
    .some((quote) => quote.split(/\s+/).length >= 4 && !said.includes(fold(quote).replace(/[.!?…]+$/u, '')))
}

const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()
const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const source = (note) => (note.fonte ? ` (${note.fonte})` : '')

/** How many lines ago the note was written, when the current line is known. */
function age(note, now) {
  if (!Number.isInteger(now) || !Number.isInteger(note.troca)) return ''
  const ago = Math.max(now - note.troca, 0)
  return ` (escrita há ${ago} ${ago === 1 ? 'fala' : 'falas'})`
}

const RENDER = {
  fato: (note) => `- ${note.assunto}: ${note.fato}${source(note)}`,
  conducao: (note, now) => `- ${note.assunto}${age(note, now)}. Quando: ${note.quando}. Como: ${note.como}${source(note)}`,
  correcao: (note) => `- ${note.reavisada ? '(ainda não corrigido) ' : ''}${note.assunto}. Estava errado: ${note.errado}. O certo: ${note.certo}${source(note)}`,
}

/**
 * A correction is for the bot's next line only, counted from when the bot first sees it (`visto`,
 * set by `seen`): it stays while the bot answers that line and is gone once that exchange closes.
 * Counting from the writing lost a correction written while the bot was already answering.
 */
const current = (note, now) => note.tipo !== 'correcao' || !Number.isInteger(now) || !Number.isInteger(note.visto) || note.visto >= now
/** The numbers and the longer words of a text, folded, to see whether a reply took up a correction. */
const marks = (text) => [...new Set(fold(text).match(/\d+(?:[.,:]\d+)*|\p{L}{5,}/gu) ?? [])]
const digits = (text) => String(text).replace(/[.,:]/g, '')

/**
 * Whether the reply took up the right answer of a correction: one of its numbers, or, without
 * numbers, two of its longer words. A rough check, on purpose: it only decides whether the bot gets
 * the correction once more, never blocks anything.
 */
export function tookUp(reply, certo) {
  const said = fold(reply)
  const wanted = marks(certo)
  const numbers = wanted.filter((mark) => /\d/.test(mark))
  if (numbers.length) return numbers.some((number) => digits(said).includes(digits(number)))
  const words = wanted.filter((mark) => !/\d/.test(mark))
  return words.filter((word) => said.includes(word)).length >= Math.min(2, words.length)
}

/** A correction the bot saw on a line before `now`: it has been answered. */
const expired = (note, now) => note.tipo === 'correcao' && Number.isInteger(now) && Number.isInteger(note.visto) && note.visto < now

/** The notes of one kind, one per line (fact, if no kind is given); with `now`, the technique says how many lines ago it was written and a past correction is left out. */
export const renderNotes = (notes, tipo = 'fato', { now } = {}) =>
  notes
    .filter((note) => (note.tipo ?? 'fato') === tipo && current(note, now))
    .map((note) => RENDER[tipo](note, now))
    .join('\n')

/** What the fact board already has, so the brain can choose what to erase when it fills up. */
const inventory = (notes) =>
  notes
    .filter((note) => (note.tipo ?? 'fato') === 'fato')
    .map((note) => `"${note.assunto}" (${RENDER.fato(note).length} caracteres)`)
    .join('; ')

/** All bots' boards, each tied to the conversation it was born in. */
export function createBoards() {
  const boards = new Map()

  /** The bot's board in the given conversation; in a new conversation, an empty board. */
  function of(botId, sessionId) {
    let board = boards.get(botId)
    if (!board || board.sessionId !== sessionId) {
      board = { sessionId, notes: [] }
      boards.set(botId, board)
    }
    return board
  }

  // A subject written in other words ("previsão Curitiba" and "previsão de sábado em Curitiba")
  // lands on the same note, for writing and for erasing; when writing, only among notes of the same kind.
  const find = (notes, assunto, tipo) => {
    const wanted = fold(assunto)
    const same = (note) => !tipo || (note.tipo ?? 'fato') === tipo
    const exact = notes.findIndex((note) => same(note) && fold(note.assunto) === wanted)
    return exact >= 0 ? exact : notes.findIndex((note) => same(note) && sameMeaning(note.assunto, assunto))
  }

  /** Builds the note of the kind, or explains what is missing. */
  function shape(tipo, args, heard) {
    const assunto = clean(args.assunto)
    const fonte = clean(args.fonte)
    if (tipo === 'conducao') {
      const quando = clean(args.quando)
      const como = clean(args.como)
      if (!assunto || !quando || !como) throw new Error('Diga a técnica (assunto), quando usar e como aplicar.')
      if (quando.length + como.length > NOTE_LIMIT) throw new Error(`A nota passa de ${NOTE_LIMIT} caracteres; resuma quando usar e como aplicar.`)
      if (scripted(como, heard)) throw new Error('Escreva em "como" a intenção e o princípio, sem fala pronta: nada de "Ex.:" nem frase entre aspas. O bot fala com as palavras dele.')
      return { tipo, assunto, quando, como, fonte }
    }
    if (tipo === 'correcao') {
      const errado = clean(args.errado)
      const certo = clean(args.certo)
      if (!assunto || !errado || !certo) throw new Error('Diga o assunto, o que o bot disse de errado e o certo.')
      if (errado.length + certo.length > NOTE_LIMIT) throw new Error(`A correção passa de ${NOTE_LIMIT} caracteres; resuma o errado e o certo.`)
      return { tipo, assunto, errado, certo, fonte }
    }
    const fato = clean(args.fato)
    if (!assunto || !fato) throw new Error('Diga o assunto e o fato da nota.')
    if (fato.length > NOTE_LIMIT) throw new Error(`A nota passa de ${NOTE_LIMIT} caracteres; resuma o fato.`)
    return { tipo, assunto, fato, fonte }
  }

  return {
    of,
    notes: (botId, sessionId) => of(botId, sessionId).notes,
    /**
     * Writes or replaces the subject's note, in the given kind; `heard` is the exchanges, which the
     * conduct note may quote, and `troca` is the line it was written at. The technique goes to the end,
     * as the most recent; with the block full, the oldest drops out. Returns the text for the brain.
     */
    write(botId, sessionId, args, tipo = 'fato', { heard = '', troca } = {}) {
      if (!KINDS.includes(tipo)) throw new Error(`O tipo da nota é ${KINDS.join(' ou ')}.`)
      const note = { ...shape(tipo, args, heard), ...(Number.isInteger(troca) ? { troca } : {}) }
      const board = of(botId, sessionId)
      const next = [...board.notes]
      const at = find(next, note.assunto, tipo)
      if (tipo === 'conducao') {
        if (at >= 0) next.splice(at, 1)
        next.push(note)
        const dropped = []
        const conduct = () => next.filter((item) => item.tipo === 'conducao')
        while (conduct().length > 1 && (conduct().length > CONDUCT_KEEP || renderNotes(next, tipo).length > BOARD_LIMIT)) {
          const oldest = next.indexOf(conduct()[0])
          dropped.push(next[oldest].assunto)
          next.splice(oldest, 1)
        }
        board.notes = next
        // Check in the test Harness (2026-11-03): with an earlier message saying "if it still serves, write
        // it again", a task that wanted to leave 5 techniques rewrote the ones that dropped out, 12 writes
        // back and forth. The message now states the limit.
        const saiu = dropped.length ? ` Saiu a mais antiga: ${dropped.map((name) => `"${name}"`).join(', ')}. O quadro guarda as ${CONDUCT_KEEP} técnicas mais recentes: deixe só as que servem à conversa de agora, e o resto vai no resumo.` : ''
        return `${at >= 0 ? `Nota de "${note.assunto}" atualizada.` : `Nota "${note.assunto}" no quadro.`}${saiu}`
      }
      if (tipo === 'correcao') {
        // A correction the bot already saw on an earlier line is done; one it has not seen yet stays.
        const kept = next.filter((item) => !expired(item, note.troca))
        const same = find(kept, note.assunto, tipo)
        board.notes = [...kept.filter((_item, index) => index !== same), note]
        return same >= 0 ? `Correção de "${note.assunto}" atualizada.` : `Correção "${note.assunto}" no quadro: o bot corrige na próxima fala.`
      }
      if (at >= 0) next[at] = note
      else next.push(note)
      if (renderNotes(next, tipo).length > BOARD_LIMIT) {
        throw new Error(`O quadro de fatos passaria de ${BOARD_LIMIT} caracteres. Ele tem: ${inventory(board.notes)}. Apague com nota_apagar a de um assunto que saiu da conversa, ou resuma esta.`)
      }
      board.notes = next
      return at >= 0 ? `Nota de "${board.notes[at].assunto}" atualizada.` : `Nota "${note.assunto}" no quadro.`
    },
    /**
     * Erases the subject's fact and conduct notes; returns whether there was any. A correction is not
     * erased here: it leaves on its own after the bot's next line, and erasing an old fact of the same
     * subject must not take the pending correction with it.
     */
    erase(botId, sessionId, assunto) {
      const board = of(botId, sessionId)
      const gone = new Set(['fato', 'conducao'].map((tipo) => find(board.notes, assunto, tipo)).filter((at) => at >= 0))
      if (!gone.size) return false
      board.notes = board.notes.filter((_note, index) => !gone.has(index))
      return true
    },
    /**
     * The exchange on line `now` closed with `reply`: a correction the bot saw on that line and did not
     * take up (`tookUp`) comes back once on the next line, marked "ainda não corrigido". Trial on
     * dynamic conversations (2026-11-11): a bot answered the next line without touching the wrong flight
     * time, and the correction left the board unused. Taken up, it leaves as usual.
     */
    answered(botId, sessionId, reply, now) {
      if (!Number.isInteger(now)) return
      for (const note of of(botId, sessionId).notes) {
        if (note.tipo !== 'correcao' || note.visto !== now || note.reavisada || tookUp(reply, note.certo)) continue
        note.visto = undefined
        note.reavisada = true
      }
    },
    /**
     * The bot is about to see the board on line `now`: a correction it sees for the first time is
     * marked with that line, and one it saw on an earlier line, already answered, leaves the board.
     */
    seen(botId, sessionId, now) {
      if (!Number.isInteger(now)) return
      const board = of(botId, sessionId)
      board.notes = board.notes.filter((note) => !expired(note, now))
      for (const note of board.notes) if (note.tipo === 'correcao' && !Number.isInteger(note.visto)) note.visto = now
    },
    forget: (botId) => boards.delete(botId),
    clear: () => boards.clear(),
  }
}

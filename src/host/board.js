// The brain's board (docs/brain.md, slice 1): what the brain gathers for the bot's conversation, one
// note per subject. The board belongs to the current conversation: it resets when the bot starts
// another. Notes have fields, not free text: in stage A2, free text let the brain write orders about
// the conversation ("we have already asked for the story 5 times"); the format only has room for
// each note's role (decision 16).
// Two kinds (leak fix, 0.0.24): the fact, which the bot may tell, and the conduct, a technique of
// the bot's craft (when to use it and how to apply it, in intention and principle, 0.0.25), which
// the bot applies and never tells.
import { sameMeaning } from './facts.js'

/** Decision 14: each block of the board holds up to about 1,500 characters. */
export const BOARD_LIMIT = 1500
export const NOTE_LIMIT = 600
export const KINDS = ['fato', 'conducao']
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
}

/** The notes of one kind, one per line (fact, if no kind is given); with `now`, the technique says how many lines ago it was written. */
export const renderNotes = (notes, tipo = 'fato', { now } = {}) =>
  notes
    .filter((note) => (note.tipo ?? 'fato') === tipo)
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
      if (at >= 0) next[at] = note
      else next.push(note)
      if (renderNotes(next, tipo).length > BOARD_LIMIT) {
        throw new Error(`O quadro de fatos passaria de ${BOARD_LIMIT} caracteres. Ele tem: ${inventory(board.notes)}. Apague com nota_apagar a de um assunto que saiu da conversa, ou resuma esta.`)
      }
      board.notes = next
      return at >= 0 ? `Nota de "${board.notes[at].assunto}" atualizada.` : `Nota "${note.assunto}" no quadro.`
    },
    /** Erases the subject's notes, the fact one and the conduct one; returns whether there was any. */
    erase(botId, sessionId, assunto) {
      const board = of(botId, sessionId)
      const gone = new Set(KINDS.map((tipo) => find(board.notes, assunto, tipo)).filter((at) => at >= 0))
      if (!gone.size) return false
      board.notes = board.notes.filter((_note, index) => !gone.has(index))
      return true
    },
    forget: (botId) => boards.delete(botId),
    clear: () => boards.clear(),
  }
}

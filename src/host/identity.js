// Dynamic identity: the bot changes its own name, title, description, role and profile through
// conversation, and each change goes into its history (bots/<id>/historico.jsonl), from where it can
// be undone. The profile is text the user can also correct by hand.
import { randomUUID } from 'node:crypto'
import { botPaths } from '../shared/paths.js'
import { parseHistory } from './files.js'
import { FREE_PART, PERSONA_PARTS, formatPersona, hasPartTitle, parsePersona, personaOverLimit, personaPart } from './persona.js'

const count = (text, piece) => text.split(piece).length - 1
const lf = (text) => text.replace(/\r\n/g, '\n')

export function createIdentity({ root, files, shared }) {
  const roster = () => {
    if (!shared.roster) throw new Error('O cadastro de bots está indisponível agora. Tente de novo em instantes.')
    return shared.roster
  }

  const requireBot = (botId) => {
    const bot = roster().get(botId)
    if (!bot) throw new Error('Bot não encontrado.')
    return bot
  }

  async function record(botId, entry) {
    const line = JSON.stringify({ id: `h${randomUUID().slice(0, 8)}`, at: new Date().toISOString(), ...entry })
    await files.update(botPaths(root, botId).history, (text) => ({
      text: `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`,
    }))
  }

  return {
    history: (botId) => parseHistory(files.read(botPaths(root, botId).history)),
    /** Records in the bot's history something that cannot be undone, such as a sent message. */
    record,

    /** Changes only the given fields; records the before and the after. */
    async updateIdentity(botId, patch, reason = '') {
      const { before, after, bot } = await roster().updateIdentity(botId, patch)
      const changed = Object.keys(after).filter((field) => after[field] !== before[field])
      if (changed.length) await record(botId, { kind: 'identity', before, after, reason })
      return { bot, changed }
    },

    /** Changes shape, color, emoji or photo; records the before and the after, for undo. */
    async updateAppearance(botId, appearance, reason = '') {
      requireBot(botId)
      const { before, after, bot } = await roster().updateAppearance(botId, appearance)
      const changed = Object.keys(after).filter((field) => after[field] !== before[field])
      if (changed.length) await record(botId, { kind: 'appearance', before, after, reason })
      return { bot, changed }
    },

    /** Changes the voice or the speed; records the before and the after, for undo. */
    async updateVoice(botId, voice, reason = '') {
      requireBot(botId)
      const { before, after, bot } = await roster().setVoice(botId, voice)
      const changed = JSON.stringify(before) !== JSON.stringify(after)
      if (changed) await record(botId, { kind: 'voice', before, after, reason })
      return { bot, changed }
    },

    /**
     * Changes the permission mode of the bot and of its conversation. It stays in the history but
     * cannot be undone with undo: going back to a more open mode would override the user's "yes".
     */
    async updatePermission(botId, mode, reason = '') {
      const { before, after, bot } = await roster().setPermission(botId, mode)
      if (before !== after) await record(botId, { kind: 'permission', before, after, reason })
      return { bot, before, after }
    },

    /**
     * Replaces a passage of the profile with another, or appends at the end when there is no
     * passage. The passage must appear exactly once, so the wrong place is not replaced.
     */
    async updateProfile(botId, { trecho = '', novo = '', motivo = '' }) {
      requireBot(botId)
      const result = await files.update(botPaths(root, botId).persona, (original) => {
        // A profile edited by hand on Windows comes with CRLF; the model's passage comes with LF.
        const before = lf(original)
        trecho = lf(trecho)
        let after
        if (trecho) {
          const times = count(before, trecho)
          if (times === 0) throw new Error('O trecho não está na persona. Copie o texto exatamente como está.')
          if (times > 1) throw new Error('O trecho aparece mais de uma vez na persona. Mande um trecho maior, que seja único.')
          after = before.replace(trecho, () => novo)
        } else {
          if (!novo.trim()) throw new Error('Diga o que acrescentar à persona.')
          after = before.trim() ? `${before.trimEnd()}\n${novo.trim()}\n` : `${novo.trim()}\n`
        }
        // Each part has its own room (persona.js). The free text keeps the old room and says where
        // new text can go: until 2026-11-25 a full persona only said "summarize".
        const over = personaOverLimit(after)
        if (over) {
          throw new Error(
            over.id === FREE_PART.id
              ? `A persona passaria de ${over.limit} caracteres. Resuma antes de acrescentar, ou ponha o texto novo numa parte: comece-o com uma linha "## Meu trabalho" (procedimentos) ou "## O que eu faço em cada situação".`
              : `A parte "${over.title}" da persona passaria de ${over.limit} caracteres. Resuma antes de acrescentar.`,
          )
        }
        return { text: after === before ? original : after, before, after }
      })
      if (result.before !== result.after) await record(botId, { kind: 'profile', before: result.before, after: result.after, reason: motivo })
      return { changed: result.before !== result.after }
    },

    /** The persona as the settings card shows it: one entry for each part, and the free text. */
    persona(botId) {
      requireBot(botId)
      const parts = parsePersona(files.read(botPaths(root, botId).persona))
      return {
        parts: PERSONA_PARTS.map((part) => ({ ...part, text: parts[part.id] })),
        livre: { ...FREE_PART, text: parts[FREE_PART.id] },
      }
    },

    /**
     * Replaces the whole text of one part of the persona (the settings card). The other parts are
     * kept as they are, and the change goes into the history like any other change of the profile.
     */
    async setPersonaPart(botId, { parte, texto = '', motivo = '' }) {
      requireBot(botId)
      const part = personaPart(parte)
      if (!part) throw new Error(`Não existe a parte "${parte}" na persona.`)
      const clean = lf(String(texto)).trim()
      if (clean.length > part.limit) throw new Error(`"${part.title}" passa de ${part.limit} caracteres (tem ${clean.length}). Resuma.`)
      // A title of a part inside the text would move what follows to that part on the next read.
      if (hasPartTitle(clean)) throw new Error('O texto de uma parte não leva o título de outra parte (uma linha que começa com "## " e o nome dela).')
      const result = await files.update(botPaths(root, botId).persona, (original) => {
        const before = lf(original)
        const parts = parsePersona(before)
        if (parts[part.id] === clean) return { text: original, before, after: before }
        parts[part.id] = clean
        const body = formatPersona(parts)
        const after = body ? `${body}\n` : ''
        return { text: after, before, after }
      })
      if (result.before !== result.after) await record(botId, { kind: 'profile', before: result.before, after: result.after, reason: motivo })
      return { changed: result.before !== result.after, persona: this.persona(botId) }
    },

    /** Undoes the latest change not yet undone: identity, profile, appearance or voice. */
    async undo(botId) {
      requireBot(botId)
      const entries = parseHistory(files.read(botPaths(root, botId).history))
      const undone = new Set(entries.filter((entry) => entry.kind === 'undo').map((entry) => entry.of))
      const last = entries.findLast((entry) => ['identity', 'profile', 'appearance', 'voice'].includes(entry.kind) && !undone.has(entry.id))
      if (!last) throw new Error('Não há mudança para desfazer.')
      if (last.kind === 'profile') {
        await files.update(botPaths(root, botId).persona, (current) => {
          if (lf(current) !== last.after) throw new Error('A persona mudou depois dessa mudança (talvez à mão); desfazer apagaria essa edição.')
          return { text: last.before }
        })
      } else if (last.kind === 'appearance') {
        // The previous photo is still in bots/<id>/fotos/: going back just points to it again.
        await roster().updateAppearance(botId, last.before)
      } else if (last.kind === 'voice') {
        await roster().setVoice(botId, last.before)
      } else {
        await roster().updateIdentity(botId, last.before)
      }
      await record(botId, { kind: 'undo', of: last.id })
      return last
    },
  }
}

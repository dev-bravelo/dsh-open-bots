// Rooms of bots, as data (plan MT-80, 2026-12-01): a room is a meeting. The person and up to six bots
// share one thread; each bot thinks with its own memory. This module keeps, per room, its name, its
// members, the thread (who said what, replying to which message, when) and each member's reading
// point, so each bot gets only what is new and knows which messages are its own. Nothing here runs a
// bot: turns, brakes and the screen come in later slices.
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { roomPath, roomsDir } from '../shared/paths.js'

/** Bots in one room (decision by default, 2026-12-01). */
export const MAX_MEMBERS = 6
/** The longest message kept in the thread, as for a message between bots. */
export const TEXT_LIMIT = 64_000
/**
 * Messages kept per room: each bot keeps its own conversation; the thread serves what is new and the
 * screen. Every message and every reading point rewrites the room's file whole, so it stays small.
 */
export const THREAD_LIMIT = 500
/** A bot added later reads this many recent messages on its first turn, not the whole thread. */
export const JOIN_BACKLOG = 20
const NAME_LIMIT = 80
/** Who the person is in the thread. */
export const USER = 'usuario'

const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)

/** The room record as a plain copy, so a caller never changes the stored one. */
const copy = (room) => JSON.parse(JSON.stringify(room))

/** A group name on one line: line breaks and runs of spaces become one space. */
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()

/** A room file's text, or an empty room shape when it is unreadable (the caller decides what that means). */
function parse(text) {
  try {
    const room = JSON.parse(text || 'null')
    // A file with the wrong shape is no group: it never takes the bots list down with it.
    const ok =
      room &&
      typeof room === 'object' &&
      isId(room.id) &&
      typeof room.nome === 'string' &&
      Array.isArray(room.membros) &&
      Array.isArray(room.fio) &&
      room.fio.every((message) => message && Number.isInteger(message.seq) && typeof message.texto === 'string') &&
      room.lidoAte &&
      typeof room.lidoAte === 'object'
    if (!ok) return undefined
    if (!room.conversas || typeof room.conversas !== 'object') room.conversas = {}
    // A name saved before names were kept on one line reads as one line.
    room.nome = oneLine(room.nome)
    // Who read up to which message and passed (plan item 7): older files have none.
    if (!room.passaram || typeof room.passaram !== 'object') room.passaram = {}
    return room
  } catch {
    return undefined
  }
}

const serialize = (room) => `${JSON.stringify(room, null, 1)}\n`

/**
 * The rooms store. `exists(botId)` says whether a bot can be a member (the roster's call); `now` and
 * `newId` are seams for the tests.
 */
export function createRooms({ root, files, exists = () => true, now = Date.now, newId = () => randomUUID(), threadLimit = THREAD_LIMIT, joinBacklog = JOIN_BACKLOG }) {
  if (!root || !files) throw new Error('rooms: root and files are required')

  /** The members after the rules: unique, existing bots, one to MAX_MEMBERS. */
  function checkedMembers(members) {
    if (!Array.isArray(members) || !members.length) throw new Error('Um grupo precisa de pelo menos um bot.')
    const unique = [...new Set(members)]
    if (unique.length !== members.length) throw new Error('O mesmo bot aparece duas vezes no grupo.')
    if (unique.length > MAX_MEMBERS) throw new Error(`Um grupo tem no máximo ${MAX_MEMBERS} bots.`)
    for (const id of unique) if (!isId(id) || !exists(id)) throw new Error(`Não há bot com o id ${id}.`)
    return unique
  }

  const lastSeq = (room) => room.fio.at(-1)?.seq ?? 0

  function read(roomId) {
    if (!isId(roomId)) return undefined
    return parse(files.read(roomPath(root, roomId)))
  }

  /** Change one room under the file's lock; `edit` changes the room in place and returns the value to give back. */
  async function change(roomId, edit) {
    if (!isId(roomId)) throw new Error('Não há esse grupo.')
    let value
    await files.update(roomPath(root, roomId), (before) => {
      const room = parse(before)
      if (!room) throw new Error('Não há esse grupo.')
      value = edit(room)
      return { text: serialize(room) }
    })
    return value
  }

  const store = {
    /** The rooms, newest activity first: id, name, members, when created and when the last message came. */
    list() {
      let names = []
      try {
        names = readdirSync(roomsDir(root)).filter((name) => name.endsWith('.json'))
      } catch {
        return []
      }
      return names
        .map((name) => read(name.slice(0, -5)))
        .filter(Boolean)
        .map((room) => {
          const last = room.fio.at(-1)
          return { id: room.id, nome: room.nome, membros: [...room.membros], criadaEm: room.criadaEm, ultima: last?.em ?? room.criadaEm, previa: last ? { de: last.de, texto: last.texto.slice(0, 140) } : null }
        })
        .sort((a, b) => (a.ultima < b.ultima ? 1 : -1))
    },

    /** One room, whole, as a copy; undefined when there is none. */
    get(roomId) {
      const room = read(roomId)
      return room ? copy(room) : undefined
    },

    /** A new room. Its name, when not given, is the members' names the caller passes (`nomes`). */
    async create({ nome, membros, nomes = [] }) {
      const members = checkedMembers(membros)
      // One line: the name goes into the bots' prompts, where a line break could pass for a message.
      const name = oneLine(nome).slice(0, NAME_LIMIT) || nomes.join(', ').slice(0, NAME_LIMIT) || 'Grupo'
      const room = { id: newId(), nome: name, membros: members, criadaEm: new Date(now()).toISOString(), fio: [], lidoAte: Object.fromEntries(members.map((id) => [id, 0])), conversas: {}, passaram: {} }
      await files.write(roomPath(root, room.id), serialize(room))
      return copy(room)
    },

    async rename(roomId, nome) {
      const name = oneLine(nome).slice(0, NAME_LIMIT)
      if (!name) throw new Error('Diga o nome do grupo.')
      return change(roomId, (room) => {
        room.nome = name
        return copy(room)
      })
    },

    /** New members read only the recent messages on their first turn; members who leave lose their reading point. */
    async setMembers(roomId, membros) {
      const members = checkedMembers(membros)
      return change(roomId, (room) => {
        const start = Math.max(0, lastSeq(room) - joinBacklog)
        room.lidoAte = Object.fromEntries(members.map((id) => [id, room.lidoAte[id] ?? start]))
        room.conversas = Object.fromEntries(Object.entries(room.conversas ?? {}).filter(([id]) => members.includes(id)))
        room.passaram = Object.fromEntries(Object.entries(room.passaram).filter(([id]) => members.includes(id)))
        room.membros = members
        return copy(room)
      })
    },

    /**
     * A message in the thread, from the person (USER) or from a member, optionally replying to an earlier
     * message (its seq). Numbers never repeat in a room, even after old messages leave the thread.
     * When `markReadIfNext` is passed for a member, `lidoAte[de]` advances in the same atomic write:
     * to `message.seq` if nobody else spoke meanwhile (`seq === markReadIfNext + 1`), or to at least
     * `Math.min(markReadIfNext, message.seq - 1)` otherwise so an earlier transient `markRead` failure
     * never re-delivers messages this turn already answered without skipping concurrent replies.
     */
    async post(roomId, { de, texto, respondeA, markReadIfNext }) {
      const text = String(texto ?? '').trim()
      if (!text) throw new Error('A mensagem está vazia.')
      if (text.length > TEXT_LIMIT) throw new Error(`A mensagem passa de ${TEXT_LIMIT} caracteres.`)
      return change(roomId, (room) => {
        if (de !== USER && !room.membros.includes(de)) throw new Error('Só o usuário e os bots do grupo falam nele.')
        const replyTo = respondeA ?? undefined
        if (replyTo !== undefined && !room.fio.some((message) => message.seq === replyTo)) throw new Error('A mensagem respondida não está no grupo.')
        const message = { seq: lastSeq(room) + 1, de, texto: text, em: new Date(now()).toISOString(), ...(replyTo !== undefined ? { respondeA: replyTo } : {}) }
        room.fio.push(message)
        if (room.fio.length > threadLimit) room.fio.splice(0, room.fio.length - threadLimit)
        // A member who speaks no longer "read and passed".
        if (de !== USER) delete room.passaram[de]
        // Advance lidoAte atomically in the same write: past own message when nobody spoke meanwhile,
        // or at least up to markReadIfNext so messages already answered are never re-delivered.
        if (de !== USER && Number.isInteger(markReadIfNext) && markReadIfNext >= 0) {
          const floor = message.seq === markReadIfNext + 1 ? message.seq : Math.min(markReadIfNext, message.seq - 1)
          room.lidoAte[de] = Math.max(room.lidoAte[de] ?? 0, floor)
        }
        return { ...message }
      })
    },

    /** What is new for one member since its reading point, each message saying whether it is the member's own. */
    newFor(roomId, botId) {
      const room = read(roomId)
      if (!room || !room.membros.includes(botId)) return []
      const since = room.lidoAte[botId] ?? 0
      return room.fio.filter((message) => message.seq > since).map((message) => ({ ...message, proprio: message.de === botId }))
    },

    /** The member has read up to `seq` (never backwards, never past the last message). */
    async markRead(roomId, botId, seq) {
      return change(roomId, (room) => {
        if (!room.membros.includes(botId)) throw new Error('Esse bot não está no grupo.')
        const target = Math.min(Number(seq) || 0, lastSeq(room))
        room.lidoAte[botId] = Math.max(room.lidoAte[botId] ?? 0, target)
        return room.lidoAte[botId]
      })
    },

    /**
     * The member read up to `seq` and passed (plan item 7): the screen shows it under the person's last
     * message. Cleared when the member speaks.
     */
    async markPassed(roomId, botId, seq) {
      return change(roomId, (room) => {
        if (!room.membros.includes(botId)) return undefined
        // Only a real message number: anything else (null, '', false, negative, fractional) never lowers a good mark.
        const n = Number(seq)
        if (!Number.isInteger(n) || n < 1) return room.passaram[botId]
        const marked = Math.min(n, lastSeq(room))
        room.passaram[botId] = marked
        // Having read up to `marked` and passed also guarantees the reading point is at least `marked`.
        room.lidoAte[botId] = Math.max(room.lidoAte[botId] ?? 0, marked)
        return room.passaram[botId]
      })
    },

    /** Each member's own conversation in the room (meeting.js), kept so it continues after a restart. */
    async setConversation(roomId, botId, sessionId) {
      return change(roomId, (room) => {
        if (!room.membros.includes(botId)) throw new Error('Esse bot não está no grupo.')
        room.conversas = { ...(room.conversas ?? {}), [botId]: sessionId }
        return sessionId
      })
    },

    async remove(roomId) {
      if (!isId(roomId) || !read(roomId)) return false
      // Emptied under the file's lock first: a message written at the same moment either came before
      // (and goes with the group) or finds no group, never bringing it back.
      const file = roomPath(root, roomId)
      await files.update(file, () => ({ text: '' }))
      return files.removeIfEmpty(file)
    },

    /** A deleted bot leaves every room it was in; a room left with no bot is kept, for its thread. */
    async forgetBot(botId) {
      for (const { id, membros } of store.list()) {
        if (!membros.includes(botId)) continue
        // A room removed meanwhile is skipped; the others still lose the bot.
        await change(id, (room) => {
          room.membros = room.membros.filter((member) => member !== botId)
          delete room.lidoAte[botId]
          delete room.passaram[botId]
          if (room.conversas) delete room.conversas[botId]
        }).catch(() => {})
      }
    },
  }
  return store
}

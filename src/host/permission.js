// Permission per bot: what the bot may do on the computer. By default the bot follows the mode
// the user chose for new conversations (for example, full access without questions), and the
// plugin touches nothing. The user can leave a bot more limited: the mode goes in the roster
// and also applies to its new conversations. The switch uses the official modes service
// (permissionPresets.set), the same one as the /permission selector, and the conversation keeps
// the mode in its own record, so it still applies when it reopens.
//
// Through the bot, tightening takes effect at once. Loosening asks for a "yes" on the official
// approval screen, only when the conversation is in a mode that asks: in a mode without
// questions, the user has already chosen not to be asked (decision of 2026-10-31).
import { liveAgent } from './live.js'

export const name = 'permission'
export const inject = ['agents', 'sessionController', 'permissionPresets', 'approval']

/** Word that returns the bot to the user's default. */
export const DEFAULT_MODE = 'padrao'
/** Names the service reserves: the derived mode ("custom") and the auto-review one. */
const RESERVED = new Set(['custom', 'auto'])
const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }

export const PERMISSION_OFF = 'A troca de permissão está indisponível agora: o serviço de modos do Harness não está ativo.'

export function createPermission(ctx) {
  const presets = ctx.permissionPresets
  const choices = () => presets.names.filter((mode) => !RESERVED.has(mode))
  /** How much the mode allows: the sandbox weighs more than asking or not. */
  const rank = (mode) => {
    const spec = presets.resolve(mode)
    return (SANDBOX_RANK[spec.sandbox] ?? 0) * 2 + (spec.approval === 'never' ? 1 : 0)
  }
  const policyOf = (session) => ctx.approval.overrideOf(session) ?? ctx.approval.config?.policy ?? 'ask'
  /**
   * The session's sandbox: the last `sandbox/mode` record in its log (the Harness writes each switch as
   * that one event), else the sandbox of its named mode; undefined when neither says (then tightening
   * is the safe side).
   */
  const sandboxOf = (session) => {
    const events = session?.snapshotEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'sandbox/mode' && SANDBOX_RANK[events[i].data?.mode] !== undefined) return events[i].data.mode
    }
    const name = presets.current(session)
    return choices().includes(name) ? presets.resolve(name).sandbox : undefined
  }
  const target = (mode) => mode ?? presets.defaultPreset

  const service = {
    choices,
    /** The validated mode; empty or "padrao" becomes null, the user's default. */
    check(mode) {
      const value = typeof mode === 'string' ? mode.trim() : mode
      if (value === undefined || value === null || value === '' || value === DEFAULT_MODE) return null
      if (!choices().includes(value)) throw new Error(`Modo desconhecido: ${value}. Os modos são: ${[...choices(), DEFAULT_MODE].join(', ')}.`)
      return value
    },
    current: (agent) => presets.current(agent.session),
    /**
     * Needs the user's "yes": loosening the limit the user put on the bot (applies to new
     * conversations), or loosening a conversation that asks. In a conversation without questions,
     * only the stored limit counts.
     */
    needsYes(agent, mode, stored = null) {
      const wanted = rank(target(mode))
      // A stored mode that left the profile no longer counts as a limit.
      if (stored && choices().includes(stored) && wanted > rank(stored)) return true
      if (policyOf(agent.session) === 'never') return false
      const now = presets.current(agent.session)
      // Mode outside the table: only going to the tightest one skips the "yes".
      if (RESERVED.has(now)) return wanted > Math.min(...choices().map(rank))
      return wanted > rank(now)
    },
    /**
     * Opens the request on the official approval screen, within the tool's turn. In a conversation
     * without questions the Harness would refuse on its own, so it does not even open: returns "never".
     */
    ask(agent, { callId, reason, signal }) {
      if (policyOf(agent.session) === 'never') return Promise.resolve('never')
      return ctx.approval.request({ agent, toolName: 'bot_permission', callId, reason, signal })
    },
    live: (bot) => Boolean(bot.sessionId && ctx.agents.get(bot.sessionId)),
    /**
     * A work conversation inherits the sandbox of the conversation that asked, and the Harness fixes
     * its approval at "never" (a delegated child asks no one). A bot the user left more limited never
     * works there with a wider sandbox than its own mode's (plan R5, 2026-12-01): only the sandbox is
     * tightened, never loosened, and the approval is left as the Harness set it. The inherited state
     * often matches no named mode ("custom"), so the sandbox is read from the session's own record.
     */
    narrowWork(agent, bot) {
      if (!bot?.permission || !choices().includes(bot.permission)) return false
      const wanted = presets.resolve(bot.permission).sandbox
      const now = sandboxOf(agent.session)
      if (now !== undefined && (SANDBOX_RANK[wanted] ?? 0) >= (SANDBOX_RANK[now] ?? 0)) return false
      // The Harness's own write path for a session's sandbox (setSandboxMode in dsh-sandbox-policy) is
      // exactly this one event, through the public session append. Importing that package to call it
      // would load its whole dependency tree with the plugin (on 2026-12-01 it did not even load in the
      // minimum supported Harness of the tests), and a failed import takes every module down.
      agent.session.append('sandbox/mode', { mode: wanted })
      return true
    },
    /** Puts the bot's mode (with no mode, the user's default) on its conversation; a stopped one is reopened. */
    async applyToBot(bot) {
      if (!bot.sessionId) return
      const agent = await liveAgent(ctx, bot)
      presets.set(agent.session, target(bot.permission))
    },
  }
  return service
}

export function apply(ctx, _config, shared) {
  const service = createPermission(ctx)
  shared.permission = service
  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        if (!shared.roster?.isWork?.(agent.id)) return undefined
        const bot = shared.roster.bySession(agent.id)
        try {
          service.narrowWork(agent, bot)
        } catch (error) {
          shared.warn?.(`não foi possível limitar a conversa de trabalho de ${bot?.name ?? 'um bot'} ao modo dele: ${error?.message ?? error}`)
        }
        return undefined
      }),
    'dsh-open-bots: modo das conversas de trabalho',
  )
  ctx.effect(
    () => () => {
      if (shared.permission === service) shared.permission = undefined
    },
    'dsh-open-bots: permissão por bot',
  )
}

// Persona and prompt: in each bot conversation, the persona goes in the official
// deployment:persona-prefix slot (order 0) and a dynamic context carries the memory updates.
// Both are registered in the scope of the bot's conversation, through the scope registry, and never
// globally. User text goes in without interpolation: a "{{" in the profile must not break the prompt.
import { botPaths, dataRoot, samePath, userPersonaPath, userProfilePath } from '../shared/paths.js'
import { createFiles } from './files.js'
import { buildPersona } from './persona.js'

export const name = 'prompt'
export const inject = ['agents', 'systemPrompt']

export const PERSONA_SECTION = 'deployment:persona-prefix'
export const MEMORY_CONTEXT = 'open-bots:memoria'
/** After the Harness's own contexts (100 to 210). */
export const MEMORY_CONTEXT_ORDER = 300
/** The work a bot did for other bots, in its own conversations (messages.js workContextFor). */
export const WORK_CONTEXT = 'open-bots:trabalho-com-bots'
export const WORK_CONTEXT_ORDER = 310
/** What went on in the bot's groups, in its own conversations (meeting.js groupContextFor). */
export const GROUP_CONTEXT = 'open-bots:grupos'
export const GROUP_CONTEXT_ORDER = 320

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  const files = shared.files ?? createFiles()
  const order = ctx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0

  // While the 0.0.20 migration has not separated the persona (it runs when the conversation opens, in
  // the background), the whole old profile applies, as before: the first turn is not left without identity.
  const personaOf = (persona, legacy) => files.read(persona) || files.read(legacy)
  const persona = (agent) => {
    const bot = shared.roster?.bySession(agent.id)
    if (!bot) return ''
    const paths = botPaths(root, bot.id)
    // A conversation born outside the bot's own folder (the person chose a project, or it came from
    // the Harness's own screens): the bot is told which project is in focus and where its own folder is.
    const cwd = agent.session?.header?.cwd
    const project = typeof cwd === 'string' && cwd && !samePath(cwd, paths.work) ? { folder: cwd, own: paths.work } : undefined
    // A work or group conversation: the bot changes itself there only when a request asks (persona.js WORK_RULE).
    const work = Boolean(shared.roster?.isWork?.(agent.id))
    return buildPersona({ bot, botProfile: personaOf(paths.persona, paths.profile), userProfile: personaOf(userPersonaPath(root), userProfilePath(root)), project, work })
  }

  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        const undoSection = agent.ctx.systemPrompt.section({ name: PERSONA_SECTION, order, interpolate: false, text: () => persona(agent) })
        const undoContext = agent.ctx.systemPrompt.context({
          name: MEMORY_CONTEXT,
          order: MEMORY_CONTEXT_ORDER,
          interpolate: false,
          text: () => shared.memory?.contextFor?.(agent.id) ?? '',
        })
        // In the bot's own conversations (not in a work conversation): what it did for other bots.
        const undoWork = agent.ctx.systemPrompt.context({
          name: WORK_CONTEXT,
          order: WORK_CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            if (shared.roster?.isWork?.(agent.id)) return ''
            const bot = shared.roster?.bySession(agent.id)
            return bot ? (shared.messages?.workContextFor?.(bot.id) ?? '') : ''
          },
        })
        // In the bot's own conversations: what went on in its groups (its group conversations are separate).
        const undoGroups = agent.ctx.systemPrompt.context({
          name: GROUP_CONTEXT,
          order: GROUP_CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            if (shared.roster?.isWork?.(agent.id)) return ''
            const bot = shared.roster?.bySession(agent.id)
            try {
              return bot ? (shared.meeting?.groupContextFor?.(bot.id) ?? '') : ''
            } catch {
              // A group file that cannot be read now never blocks the bot's turn.
              return ''
            }
          },
        })
        return () => {
          undoSection()
          undoContext()
          undoWork()
          undoGroups()
        }
      }),
    'dsh-open-bots: persona',
  )
}

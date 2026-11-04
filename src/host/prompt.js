// Persona and prompt: in each bot conversation, the persona goes in the official
// deployment:persona-prefix slot (order 0) and a dynamic context carries the memory updates.
// Both are registered in the scope of the bot's conversation, through the scope registry, and never
// globally. User text goes in without interpolation: a "{{" in the profile must not break the prompt.
import { botPaths, dataRoot, userPersonaPath, userProfilePath } from '../shared/paths.js'
import { createFiles } from './files.js'
import { buildPersona } from './persona.js'

export const name = 'prompt'
export const inject = ['agents', 'systemPrompt']

export const PERSONA_SECTION = 'deployment:persona-prefix'
export const MEMORY_CONTEXT = 'open-bots:memoria'
/** After the Harness's own contexts (100 to 210). */
export const MEMORY_CONTEXT_ORDER = 300

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  const files = shared.files ?? createFiles()
  const order = ctx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0

  // While the 0.0.20 migration has not separated the persona (it runs when the conversation opens, in
  // the background), the whole old profile applies, as before: the first turn is not left without identity.
  const personaOf = (persona, legacy) => files.read(persona) || files.read(legacy)
  const persona = (agentId) => {
    const bot = shared.roster?.bySession(agentId)
    if (!bot) return ''
    const paths = botPaths(root, bot.id)
    return buildPersona({ bot, botProfile: personaOf(paths.persona, paths.profile), userProfile: personaOf(userPersonaPath(root), userProfilePath(root)) })
  }

  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        const undoSection = agent.ctx.systemPrompt.section({ name: PERSONA_SECTION, order, interpolate: false, text: () => persona(agent.id) })
        const undoContext = agent.ctx.systemPrompt.context({
          name: MEMORY_CONTEXT,
          order: MEMORY_CONTEXT_ORDER,
          interpolate: false,
          text: () => shared.memory?.contextFor?.(agent.id) ?? '',
        })
        return () => {
          undoSection()
          undoContext()
        }
      }),
    'dsh-open-bots: persona',
  )
}

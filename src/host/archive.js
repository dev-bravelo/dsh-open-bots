// Archive the conversations of a deleted bot, through the official route
// (ctx.workspaceRegistry.archiveSession). The Harness does not delete conversations (session
// removal does not exist in 0.2.1-rc.3): archiving takes the conversation off the list and stops
// whatever still runs in it (turn, background jobs, subagents and reminders). It lives in a
// separate module so the roster does not depend on the workspace registry.
export const name = 'archive'
export const inject = ['workspaceRegistry']

/**
 * Archives the given conversations, one at a time, stopping what runs in them. Returns the ones
 * that were not archived (a conversation that no longer exists, for example), without
 * interrupting the others.
 */
export function createArchive(registry, warn = () => {}) {
  return {
    async sessions(ids) {
      const missed = []
      for (const id of ids) {
        try {
          await registry.archiveSession(id, { stopActivity: true })
        } catch (error) {
          missed.push(id)
          warn(`a conversa ${id} não foi arquivada: ${error?.message ?? error}`)
        }
      }
      return missed
    },
  }
}

export function apply(ctx, _config, shared) {
  const archive = createArchive(ctx.workspaceRegistry, shared.warn)
  shared.archive = archive
  ctx.effect(
    () => () => {
      if (shared.archive === archive) shared.archive = undefined
    },
    'dsh-open-bots: arquivar conversas de bot apagado',
  )
}

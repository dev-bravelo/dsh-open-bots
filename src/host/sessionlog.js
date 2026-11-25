// The stored log of a conversation that is not loaded, through the official route
// (ctx.sessionQuery.readSession). After the app starts, a conversation shown on screen has no agent
// until its next turn, so its folder and its history are only in the log. It lives in a separate
// module so the roster does not depend on the session query service.
export const name = 'sessionLog'
export const inject = ['sessionQuery']

export function apply(ctx, _config, shared) {
  const sessionLog = {
    /** The stored conversation (`session`, its header, and `events`), or undefined when it cannot be read. */
    read: (sessionId) =>
      Promise.resolve()
        .then(() => ctx.sessionQuery.readSession(sessionId))
        .catch(() => undefined),
  }
  shared.sessionLog = sessionLog
  ctx.effect(
    () => () => {
      if (shared.sessionLog === sessionLog) shared.sessionLog = undefined
    },
    'dsh-open-bots: ler a conversa guardada',
  )
}

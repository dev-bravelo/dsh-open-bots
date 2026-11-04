// Scopes of the bot conversations. The roster says when it recognizes a bot's conversation
// (attach) and when it leaves (detach); the other modules say what to install in each conversation
// (use), such as tools and the persona. Each install returns how to undo it, and the registry
// undoes it when the conversation closes, when the bot is deleted or when the module that
// installed it is unmounted. An install that fails does not stop the others.

export function createScopes(warn = () => {}) {
  const handlers = new Set()
  const attached = new Map()

  function install(entry, handler) {
    if (entry.installs.has(handler)) return
    try {
      const undo = handler(entry.agent)
      entry.installs.set(handler, typeof undo === 'function' ? undo : () => {})
    } catch (error) {
      warn(`não foi possível preparar a conversa ${entry.agent.id}: ${error?.message ?? error}`)
    }
  }

  function uninstall(entry, handler) {
    const undo = entry.installs.get(handler)
    entry.installs.delete(handler)
    try {
      undo?.()
    } catch {
      // The conversation may have already closed and taken the registration with it.
    }
  }

  return {
    /** Installs handler(agent) in every bot conversation, present and future. Returns how to stop. */
    use(handler) {
      handlers.add(handler)
      for (const entry of attached.values()) install(entry, handler)
      return () => {
        handlers.delete(handler)
        for (const entry of attached.values()) uninstall(entry, handler)
      }
    },
    attach(agent) {
      let entry = attached.get(agent.id)
      // The same reopened conversation arrives as another object: what was installed on the old one no longer counts.
      if (entry && entry.agent !== agent) this.detach(agent.id)
      entry = attached.get(agent.id)
      if (!entry) attached.set(agent.id, (entry = { agent, installs: new Map() }))
      for (const handler of handlers) install(entry, handler)
    },
    detach(agentId) {
      const entry = attached.get(agentId)
      if (!entry) return
      attached.delete(agentId)
      for (const handler of [...entry.installs.keys()]) uninstall(entry, handler)
    },
    detachAll() {
      for (const agentId of [...attached.keys()]) this.detach(agentId)
    },
    has: (agentId) => attached.has(agentId),
  }
}

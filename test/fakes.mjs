// Fake Harness pieces for tests without a server: domain storage, conversations (agents),
// conversation controller and a sub-plugin's ctx. They follow the contract seen in the
// 0.2.1-rc.3 code: agent/created and agent/disposed events with { agent }, tables with get,
// entries, size, put and delete, and global with get and set.
import { createScopes } from '../src/host/scopes.js'
import { createStatus } from '../src/host/status.js'

/** Storage that survives "restarts": pass the same one to two harness() calls. */
export function fakeStorage() {
  const data = { tables: new Map(), global: null }
  const storageDomain = {
    async open(spec) {
      for (const [name, { valueSchema }] of Object.entries(spec.tables)) {
        if (!data.tables.has(name)) data.tables.set(name, new Map())
        for (const value of data.tables.get(name).values()) valueSchema.parse(value)
      }
      return {
        table(name) {
          const records = data.tables.get(name)
          return {
            get: (key) => records.get(key),
            entries: () => [...records.entries()][Symbol.iterator](),
            keys: () => [...records.keys()][Symbol.iterator](),
            get size() {
              return records.size
            },
            // Like the real domain: stores and returns the same object, without copying.
            put: async (key, value) => void records.set(key, value),
            delete: async (key) => void records.delete(key),
          }
        },
        global: {
          get: () => data.global ?? spec.global.initial,
          set: async (value) => void (data.global = structuredClone(value)),
        },
        close: async () => {},
      }
    },
  }
  return { storageDomain, data }
}

export function fakeAgent(id) {
  // The session is an object of its own for each conversation, as in the Harness.
  const agent = { id, tools: [], session: { id } }
  const listeners = new Map()
  /** Delivers an event to whoever listens in the agent's scope. */
  agent.emit = (name, ...args) => (listeners.get(name) ?? new Set()).forEach((listener) => listener(...args))
  /** Delivers a new conversation record to whoever listens to session/event in the agent's scope. */
  agent.emitSession = (event, session = agent.session) => agent.emit('session/event', session, event)
  agent.contexts = []
  agent.ctx = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name).delete(listener)
    },
    systemPrompt: {
      context(spec) {
        agent.contexts.push(spec)
        return () => agent.contexts.splice(agent.contexts.indexOf(spec), 1)
      },
    },
    tools: {
      register(tool) {
        agent.tools.push(tool.name)
        return () => agent.tools.splice(agent.tools.indexOf(tool.name), 1)
      },
    },
  }
  return agent
}

/** Test model catalog: one text-only provider and another with an image model. */
export const CATALOG = {
  deepseek: [{ id: 'chat', name: 'Chat', inputModalities: ['text'] }],
  nvidia: [
    { id: 'vl', name: 'VL', inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
    { id: 'lite', name: 'Lite' },
  ],
}

/**
 * The profile's default model as the Harness does it: saves in a queue, in call order, and the value
 * only changes when the save finishes.
 */
export function fakeDefaultModel(initial = { provider: 'deepseek', model: 'chat' }) {
  let current = { ...initial }
  let saves = Promise.resolve()
  const history = []
  return {
    history,
    settled: () => saves,
    currentSelection: () => ({ ...current }),
    saveSelection(next) {
      const saved = saves.then(async () => {
        await new Promise((resolve) => setImmediate(resolve))
        current = { ...next }
        history.push(`${next.provider}/${next.model}`)
      })
      saves = saved.catch(() => {})
      return saved
    },
  }
}

/** Sub-plugin ctx with the services the roster, the model and the tools use. */
export function harness({ storage = fakeStorage(), catalog = CATALOG, defaults = fakeDefaultModel() } = {}) {
  const listeners = new Map()
  const cleanups = []
  const agents = new Map()
  const models = new Map()
  const calls = { create: [], rename: [], prompt: [], select: [] }
  const warnings = []
  const ctx = {
    storageDomain: storage.storageDomain,
    agentDefaultModel: defaults,
    llm: {
      listProviders: () => Object.keys(catalog).map((id) => ({ id })),
      listModels: async (provider) => (catalog[provider] ?? []).map((entry) => ({ provider, ...entry })),
    },
    logger: { warn: (message) => warnings.push(message) },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
    },
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    effect(execute) {
      cleanups.push(execute())
    },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    sessionController: {
      // Like the Harness controller: checks the catalog, puts the model on the conversation and saves
      // the profile default in the background, without waiting.
      async selectModel({ sessionId, provider, model, reasoningEffort }) {
        calls.select.push(`${sessionId}=${provider}/${model}`)
        if (!(catalog[provider] ?? []).some((entry) => entry.id === model)) throw new Error(`model unavailable: ${provider}/${model}`)
        const selected = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
        models.set(sessionId, selected)
        defaults.saveSelection(selected)
        return { selected }
      },
      async create({ sessionId, cwd }) {
        calls.create.push({ sessionId, cwd })
        models.set(sessionId, defaults.currentSelection())
        const agent = fakeAgent(sessionId)
        // The folder a conversation is born in stays in its header, as in the Harness.
        agent.session.header = { cwd }
        agents.set(sessionId, agent)
        ctx.emit('agent/created', { agent, source: 'create' })
        return { sessionId }
      },
      async rename(request) {
        calls.rename.push(request)
        return { title: request.title }
      },
      async prompt(request) {
        calls.prompt.push(request)
        return {}
      },
    },
  }
  return {
    ctx,
    calls,
    agents,
    models,
    defaults,
    warnings,
    storage,
    dispose: () => cleanups.splice(0).forEach((cleanup) => typeof cleanup === 'function' && cleanup()),
  }
}

export function sharedFor() {
  return { status: createStatus({ get: () => undefined }), scopes: createScopes(), roster: undefined }
}

/** Lets finish what the roster does in the background (opening, creating the leader). */
export async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
}

// State of each module of the Host part. A module is "esperando" while some Harness service it
// injects is missing, "ativo" once mounted and "inativo" once unmounted. The UI uses this to say
// what is unavailable, instead of failing silently.

export function createStatus(ctx) {
  const modules = new Map()
  const has = (service) => {
    try {
      return ctx.get(service) !== undefined
    } catch {
      return false
    }
  }
  return {
    declare(name, inject) {
      modules.set(name, { state: 'esperando', inject: [...inject] })
    },
    mark(name, state) {
      const entry = modules.get(name)
      if (entry) entry.state = state
    },
    list() {
      return [...modules].map(([name, { state, inject }]) => ({
        name,
        state,
        missing: state === 'ativo' ? [] : inject.filter((service) => !has(service)),
      }))
    },
  }
}

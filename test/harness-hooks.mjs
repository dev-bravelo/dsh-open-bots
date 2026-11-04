// Resolution hook registered by harness-loader.mjs. It only redirects the @deepseek-ai/*
// imports made by plugin files; the Harness's own follow the normal path.
let plugin
let harness
let anchor

export function initialize(data) {
  ;({ plugin, harness, anchor } = data)
}

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL
  if (specifier.startsWith('@deepseek-ai/') && parent?.startsWith(plugin) && !parent.startsWith(harness)) {
    return nextResolve(specifier, { ...context, parentURL: anchor })
  }
  return nextResolve(specifier, context)
}

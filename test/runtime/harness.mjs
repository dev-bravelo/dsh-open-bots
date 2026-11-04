// Loads an official Harness plugin installed separately (DSH_HARNESS), by package name.
export async function harnessPlugin(name) {
  const module = await import(`@deepseek-ai/${name}`)
  return module.default ?? module
}

// Direct calls to the model APIs, shared by the brain trial runs (docs/brain.md, stages A and A2):
// the root .env, the streaming call with measured timings, and the cost computation.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('..', import.meta.url))

/** Reads the root .env without overwriting what is already in the environment. */
export function loadEnv() {
  try {
    for (const line of readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
      const pair = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
      if (pair && !(pair[1] in process.env)) process.env[pair[1]] = pair[2]
    }
  } catch {}
}

export const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

export const median = (list) => {
  const sorted = list.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (!sorted.length) return null
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

const asTool = (tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })

// Rate limit, transient provider error and network drop (NVIDIA fails now and then): two
// retries.
const RETRY_DELAYS = [5_000, 15_000]

async function post(url, key, body) {
  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (error) {
      if (attempt >= RETRY_DELAYS.length) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS[attempt]))
      continue
    }
    const passing = response.status === 429 || response.status >= 500
    if (response.ok || !passing || attempt >= RETRY_DELAYS.length) return response
    await response.body?.cancel()
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS[attempt]))
  }
}

/**
 * A streaming call to the route ({ baseURL, chave, sufixo }), with the timings measured from the send:
 * first visible output and end. The variant carries the model, the price per million tokens and extra options.
 */
export async function stream(route, variant, messages, toolList, maxTokens) {
  const key = process.env[route.chave]?.trim()
  const body = { model: variant.modelo + (route.sufixo ?? ''), messages, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true }, ...variant.extra }
  if (toolList.length) body.tools = toolList.map(asTool)
  const started = performance.now()
  const response = await post(`${route.baseURL}/chat/completions`, key, body)
  if (!response.ok) throw new Error(`the route answered ${response.status}: ${(await response.text()).slice(0, 200)}`)
  let content = ''
  let reasoning = ''
  let usage = null
  let firstToken = null
  let firstVisible = null
  const calls = []
  const take = (line) => {
    const data = line.startsWith('data:') ? line.slice(5).trim() : ''
    if (!data || data === '[DONE]') return
    const event = JSON.parse(data)
    if (event.usage) usage = event.usage
    const delta = event.choices?.[0]?.delta ?? {}
    const thought = delta.reasoning_content ?? delta.reasoning ?? ''
    const now = performance.now() - started
    if ((thought || delta.content || delta.tool_calls) && firstToken === null) firstToken = now
    reasoning += thought
    if (delta.content) {
      content += delta.content
      if (firstVisible === null && delta.content.trim()) firstVisible = now
    }
    for (const part of delta.tool_calls ?? []) {
      if (firstVisible === null) firstVisible = now
      const call = (calls[part.index ?? 0] ??= { id: '', name: '', args: '' })
      call.id ||= part.id ?? ''
      call.name += part.function?.name ?? ''
      call.args += part.function?.arguments ?? ''
    }
  }
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()
    lines.forEach(take)
  }
  take(buffer)
  const ended = performance.now() - started
  const out = usage?.completion_tokens ?? 0
  // In short answers the chunks arrive together and the math gives hundreds of tokens per second;
  // it only counts with 50 tokens or more.
  const speed = out >= 50 && firstToken !== null && ended > firstToken ? out / ((ended - firstToken) / 1000) : null
  const cost = ((usage?.prompt_tokens ?? 0) * variant.preco[0] + out * variant.preco[1]) / 1e6
  return { content, reasoning, calls: calls.filter(Boolean), usage, firstVisible, ended, speed, cost }
}

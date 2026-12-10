// Provider errors sent in the middle of a reply. Real case (2026-11-11): a provider sent its own
// error event inside the stream, after the 200 and after the model had started answering ("The
// model server stopped this reply early. Try again."). The OpenAI SDK raises it without an HTTP
// status, and the official pi-ai adapter, which classifies by known wording (401/403, quota, 429,
// 400/413, 5xx, timeout, connection), falls back to PI_AI_ERROR. The Harness's default retry
// policy repeats EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT and TRANSPORT, so the turn ended at
// once, with retries left. In every such cut the provider had not reported token usage yet.
//
// Rule, for every conversation (bot or not), on the terminal `finish` of each model stream:
// - STREAM_CLOSED (the adapter stream ended without a terminal event) becomes TRANSPORT;
// - a MALFORMED_RESPONSE that is pi-ai's "Tool call "<name>": …" becomes SERVER: the model wrote
//   a tool call whose arguments are not valid JSON (real case, 2026-12-09: one stray comma in the
//   third of three parallel reads, `"offset": 1,, "limit": 38`, ended a long turn). The request
//   was fine and the slip is the model's, so asking again is the fix. The adapter raises it only
//   for a finished call (an output cut by the token limit is not raised), and every other
//   MALFORMED_RESPONSE (a provider's broken stream or response shape) stays;
// - a PI_AI_ERROR with an HTTP status at the start, or a 4xx anywhere, stays: the request itself
//   was refused (402 balance, 404/410 model gone);
// - pi-ai's explicit transient wording becomes retryable: "Provider finish_reason: network_error"
//   becomes TRANSPORT; "Provider finish_reason: error", Mistral's "Provider stopped with: error
//   (server error)", an "overloaded" error and Bedrock's transient exceptions become SERVER (a
//   ThrottlingException becomes RATE_LIMIT);
// - pi-ai's wording for a deliberate end or a local setup failure stays: refusals, content filters,
//   "Provider stopped with: …", "Response incomplete …", Bedrock exceptions, "No API key …",
//   "Provider is not configured …", the adapter's own states ("pi-ai …");
// - any other PI_AI_ERROR becomes SERVER only when the model had already sent output and the
//   provider had reported no token usage: the reply was cut by the provider. Otherwise it stays.
// When unsure, the code stays, which is the Harness's behavior without this module. The message
// is never changed. Then the Harness's own retry policy decides (up to 5 retries per step).
// Mechanism: the official llm/stream waterfall ("around every streaming model call: retry,
// replay, routing"); the request is never read or rewritten.

export const name = 'streamErrors'
export const inject = ['llm']

/** A message that starts with an HTTP status ("402 …", "404: …") came from an HTTP response. */
const HTTP_STATUS_PREFIX = /^\d{3}\b/
/** A 4xx anywhere ("…"code":402…", "status 404") also means the request itself was refused. */
const HTTP_CLIENT_STATUS = /\b4\d\d\b/

/** pi-ai's own wording for a transient failure, and the code that fits it. */
const TRANSIENT_WORDING = [
  [/^Provider finish_reason:\s*network_error\b/i, 'TRANSPORT'],
  [/^Provider finish_reason:\s*error\s*$/i, 'SERVER'],
  [/^Provider stopped with:\s*error \(server error\)/i, 'SERVER'],
  [/\boverloaded/i, 'SERVER'],
  // Bedrock's transient exceptions; its other exceptions (access, validation, not found) are final.
  [/^ThrottlingException:/, 'RATE_LIMIT'],
  [/^(InternalServer|ServiceUnavailable|ModelNotReady|ModelStreamError)Exception:/, 'SERVER'],
]

/** pi-ai's own wording for a deliberate end or a local setup failure: repeating cannot help. */
const FINAL_WORDING = [
  /^pi-ai\b/i,
  /^Provider finish_reason:/i,
  /^Provider stopped with:/i,
  /^Provider returned an error stop reason\b/i,
  /^Response incomplete\b/i,
  /^incomplete:/i,
  /^Unhandled stop reason\b/i,
  /^The model refused\b/i,
  /^Validation error\b/i,
  /^[A-Za-z]+Exception:/,
  /^(No API key|Provider is not configured|Unknown provider|OAuth refresh failed)\b/i,
]

/**
 * pi-ai's wording for a finished tool call whose arguments are not valid JSON (dsh-llm-pi-ai
 * toStreamChunks, 0.2.2-rc.1): `Tool call "<name>": <the parser's error>`.
 */
const BROKEN_TOOL_ARGUMENTS = /^Tool call "[^"]*": /

/** What the stream showed before its end: model output, and token usage from the provider. */
const NOTHING_SEEN = Object.freeze({ output: false, usage: false })

/**
 * The code a failure should carry, or undefined to keep it.
 * @param {{ code?: unknown, message?: unknown } | undefined} failure the finish chunk failure
 * @param {{ output: boolean, usage: boolean }} seen what the stream showed before the finish
 * @returns {'SERVER' | 'TRANSPORT' | 'RATE_LIMIT' | undefined}
 */
export function reclassifiedCode(failure, seen = NOTHING_SEEN) {
  if (failure === null || typeof failure !== 'object') return undefined
  if (failure.code === 'STREAM_CLOSED') return 'TRANSPORT'
  const message = typeof failure.message === 'string' ? failure.message.trim() : ''
  // Whatever the stream showed: the model had answered and the provider had counted its tokens.
  if (failure.code === 'MALFORMED_RESPONSE') return BROKEN_TOOL_ARGUMENTS.test(message) ? 'SERVER' : undefined
  if (failure.code !== 'PI_AI_ERROR') return undefined
  if (!message || HTTP_STATUS_PREFIX.test(message) || HTTP_CLIENT_STATUS.test(message)) return undefined
  for (const [pattern, code] of TRANSIENT_WORDING) if (pattern.test(message)) return code
  if (FINAL_WORDING.some((pattern) => pattern.test(message))) return undefined
  return seen.output && !seen.usage ? 'SERVER' : undefined
}

/** The chunk to forward: a plain copy with the new failure code, or the same chunk. */
export function reclassifyChunk(chunk, seen = NOTHING_SEEN) {
  if (chunk === null || typeof chunk !== 'object' || chunk.type !== 'finish') return chunk
  const reason = chunk.reason
  if (reason === null || typeof reason !== 'object' || reason.kind !== 'error') return chunk
  const code = reclassifiedCode(reason.failure, seen)
  if (code === undefined) return chunk
  return { ...chunk, reason: { ...reason, failure: { ...reason.failure, code } } }
}

const reportsUsage = (usage) =>
  usage !== null && typeof usage === 'object' && ['inputTokens', 'outputTokens', 'totalTokens'].some((key) => Number(usage[key]) > 0)

/**
 * Re-yields a model stream, fixing the code of its terminal failure. Every chunk other than
 * `usage` and `finish` counts as model output. Closing this generator early closes the source too
 * (for-await calls return() on it when the loop exits abruptly).
 */
export async function* reclassifyStream(source) {
  const seen = { output: false, usage: false }
  for await (const chunk of source) {
    const type = chunk?.type
    if (type === 'usage') seen.usage ||= reportsUsage(chunk.usage)
    else if (type !== 'finish') seen.output = true
    yield type === 'finish' ? reclassifyChunk(chunk, seen) : chunk
  }
}

export function apply(ctx) {
  ctx.on('llm/stream', (_options, next) => reclassifyStream(next()))
}

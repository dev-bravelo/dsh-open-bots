// Provider errors that cut a reply become retryable codes; errors with an HTTP status, deliberate
// ends, local setup failures and every other code stay as they are. Messages are the real wording
// of the providers and of pi-ai (2026-11-11).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, inject, name, reclassifiedCode, reclassifyChunk, reclassifyStream } from '../../src/host/stream-errors.js'

const CUT = 'The model server stopped this reply early. Try again.'
/** What the stream showed before the end, in the real cut: reasoning, then a usage chunk of zeros. */
const CUT_SEEN = { output: true, usage: false }
const AFTER_USAGE = { output: true, usage: true }
const BEFORE_OUTPUT = { output: false, usage: false }
const pi = (message) => ({ code: 'PI_AI_ERROR', message })
const finish = (code, message, extra = {}) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code, ...extra } } })
const zeroUsage = { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }

async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

async function* streamOf(...chunks) {
  for (const chunk of chunks) yield chunk
}

test('module identity: waits for the llm service', () => {
  assert.equal(name, 'streamErrors')
  assert.deepEqual(inject, ['llm'])
})

test('a provider error after the model started answering, with no usage reported, becomes SERVER', () => {
  assert.equal(reclassifiedCode(pi(CUT), CUT_SEEN), 'SERVER')
})

test('the same text stays when nothing was streamed yet or the provider had reported usage', () => {
  assert.equal(reclassifiedCode(pi(CUT), BEFORE_OUTPUT), undefined)
  assert.equal(reclassifiedCode(pi(CUT)), undefined)
  // A refusal with the provider's own explanation, after usage: a deliberate end.
  assert.equal(reclassifiedCode(pi('I cannot help with that request.'), AFTER_USAGE), undefined)
})

test('errors that carry an HTTP status stay, wherever the status is', () => {
  for (const message of [
    '402 "Insufficient USD or Diem balance to complete request. Visit https://venice.ai/settings/api to add credits."',
    '404 model not found',
    '410: {"error":"gone"}',
    '  422 unprocessable',
    '{"error":{"code":402,"message":"Payment required"}}',
    'Request failed with status 404',
  ]) assert.equal(reclassifiedCode(pi(message), CUT_SEEN), undefined, message)
  // Numbers glued to letters are not statuses.
  assert.equal(reclassifiedCode(pi('stream from llama-3.1-405b stopped'), CUT_SEEN), 'SERVER')
})

test("an error event whose status was lost (status-less SDK error) still needs output first", () => {
  // formatProviderError keeps only the message when there is no status: the body's 402 is gone.
  assert.equal(reclassifiedCode(pi('Payment required'), BEFORE_OUTPUT), undefined)
})

test("pi-ai's transient wording is retried, whatever the stream showed", () => {
  assert.equal(reclassifiedCode(pi('Provider finish_reason: network_error'), AFTER_USAGE), 'TRANSPORT')
  assert.equal(reclassifiedCode(pi('Provider finish_reason: error'), AFTER_USAGE), 'SERVER')
  assert.equal(reclassifiedCode(pi('Provider stopped with: error (server error)'), AFTER_USAGE), 'SERVER')
  assert.equal(reclassifiedCode(pi('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), BEFORE_OUTPUT), 'SERVER')
  assert.equal(reclassifiedCode(pi('ThrottlingException: Rate exceeded'), BEFORE_OUTPUT), 'RATE_LIMIT')
  assert.equal(reclassifiedCode(pi('ServiceUnavailableException: try later'), BEFORE_OUTPUT), 'SERVER')
  assert.equal(reclassifiedCode(pi('ModelStreamErrorException: stream failed'), CUT_SEEN), 'SERVER')
})

test("pi-ai's wording for deliberate ends and setup failures stays, even mid-reply with no usage", () => {
  for (const message of [
    'pi-ai stream for model "x" ended pending',
    'pi-ai deferred response for model "x" is not supported',
    'Provider finish_reason: content_filter',
    'Provider finish_reason: weird',
    'Provider stopped with: sensitive',
    'Provider stopped with: guardrail_intervened',
    'Provider returned an error stop reason',
    'Response incomplete: content_filter',
    'incomplete: max_tool_calls',
    'Unhandled stop reason: something_new',
    'The model refused to complete the request',
    'Validation error: messages must alternate',
    'AccessDeniedException: not authorized',
    'ResourceNotFoundException: model not found',
    'No API key for provider: silkcompute',
    'Provider is not configured: silkcompute',
    'Unknown provider: nope',
    'OAuth refresh failed for anthropic',
  ]) assert.equal(reclassifiedCode(pi(message), CUT_SEEN), undefined, message)
})

test('STREAM_CLOSED becomes TRANSPORT before any wording check; every other code is untouched', () => {
  // Real wording: the pi-ai adapter starts with "pi-ai", which alone would mean "keep".
  assert.equal(reclassifiedCode({ code: 'STREAM_CLOSED', message: 'pi-ai event stream ended without done/error' }), 'TRANSPORT')
  assert.equal(reclassifiedCode({ code: 'STREAM_CLOSED', message: 'DeepSeek Messages stream ended before message_stop' }), 'TRANSPORT')
  for (const code of ['SERVER', 'TRANSPORT', 'TIMEOUT', 'RATE_LIMIT', 'EMPTY_RESPONSE', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA',
    'INVALID_CREDENTIAL', 'INVALID_REQUEST', 'CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED', 'MALFORMED_RESPONSE', 'ABORTED', 'UNKNOWN']) {
    assert.equal(reclassifiedCode({ code, message: CUT }, CUT_SEEN), undefined, code)
  }
})

/**
 * The real failure (2026-12-09, Claude on the pi-ai adapter): one stray comma in a read's arguments.
 * Only the file's folder is another one here, and with it the position the parser reports.
 */
const BROKEN_CALL =
  'Tool call "read": Expected double-quoted property name in JSON at position 67 (line 1 column 68)\n\nReceived arguments:\n{"file_path": "C:\\\\repo\\\\test\\\\unit\\\\client.test.mjs", "offset": 1,, "limit": 38}'
const malformed = (message) => ({ code: 'MALFORMED_RESPONSE', message })

test('a tool call with arguments that are not valid JSON becomes SERVER, whatever the stream showed', () => {
  for (const seen of [AFTER_USAGE, CUT_SEEN, BEFORE_OUTPUT, undefined]) {
    assert.equal(reclassifiedCode(malformed(BROKEN_CALL), seen), 'SERVER')
  }
  // The tool's name is whatever the model wrote, even nothing; the "4" of a position is not a status here.
  assert.equal(reclassifiedCode(malformed('Tool call "": Unexpected end of JSON input'), AFTER_USAGE), 'SERVER')
  assert.equal(reclassifiedCode(malformed('  Tool call "mcp__hf__hf_fs": Unexpected token } in JSON at position 404'), AFTER_USAGE), 'SERVER')
})

test('every other malformed response stays: the provider, not the model, broke the stream', () => {
  for (const message of [
    'DeepSeek Messages SSE contains invalid JSON',
    'DeepSeek Messages SSE event type mismatch',
    'DeepSeek Messages stream: tool call arguments are not an object',
    'Provider said: Tool call "read": bad',
    'Tool call read: no quotes around the name',
    '',
  ]) assert.equal(reclassifiedCode(malformed(message), AFTER_USAGE), undefined, message)
  assert.equal(reclassifiedCode({ code: 'MALFORMED_RESPONSE' }, AFTER_USAGE), undefined)
  // The wording alone, under another code, changes nothing.
  assert.equal(reclassifiedCode({ code: 'INVALID_REQUEST', message: BROKEN_CALL }, AFTER_USAGE), undefined)
  assert.equal(reclassifiedCode(pi(BROKEN_CALL), AFTER_USAGE), undefined)
})

test('the stream wrapper sees the real broken call: two good reads, the broken one, real usage, then the error', async () => {
  const counted = { type: 'usage', usage: { inputTokens: 2, outputTokens: 731, totalTokens: 528917 } }
  const good = { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'toolu_1', name: 'read', arguments: '{"file_path":"a","offset":826,"limit":35}' } }
  const delta = { type: 'tool-call-delta', index: 3, id: 'toolu_3', name: 'read', argumentsDelta: '", "offset": 1' }
  const out = await collect(reclassifyStream(streamOf(good, { type: 'block-start', index: 3, blockType: 'tool-call' }, delta, counted, finish('MALFORMED_RESPONSE', BROKEN_CALL))))
  assert.equal(out.length, 5)
  assert.equal(out[0], good)
  assert.equal(out[3], counted)
  assert.deepEqual(out[4], finish('SERVER', BROKEN_CALL), 'only the code changes; the message is the same')
})

test('malformed failures are ignored', () => {
  for (const failure of [undefined, null, { code: 'PI_AI_ERROR' }, pi('   '), pi(42)]) {
    assert.equal(reclassifiedCode(failure, CUT_SEEN), undefined)
  }
})

test('reclassifyChunk copies only the finish it changes, keeps every other field, mutates nothing', () => {
  const original = Object.freeze(finish('PI_AI_ERROR', CUT, { providerRetryAfterMs: 1200 }))
  const fixed = reclassifyChunk(original, CUT_SEEN)
  assert.notEqual(fixed, original)
  assert.deepEqual(fixed, finish('SERVER', CUT, { providerRetryAfterMs: 1200 }))
  assert.equal(original.reason.failure.code, 'PI_AI_ERROR')

  assert.equal(reclassifyChunk(original), original, 'nothing seen: kept')
  const aborted = { type: 'finish', reason: { kind: 'aborted', failure: { message: CUT, code: 'PI_AI_ERROR' } } }
  assert.equal(reclassifyChunk(aborted, CUT_SEEN), aborted)
  const stop = { type: 'finish', reason: { kind: 'stop' } }
  assert.equal(reclassifyChunk(stop, CUT_SEEN), stop)
  const text = { type: 'text-delta', index: 0, delta: 'oi' }
  assert.equal(reclassifyChunk(text, CUT_SEEN), text)
  assert.equal(reclassifyChunk(null), null)
})

test('the stream wrapper sees the real cut: output, a usage of zeros, then the error', async () => {
  const reasoning = { type: 'reasoning-delta', index: 0, delta: 'Vou responder' }
  const out = await collect(reclassifyStream(streamOf({ type: 'block-start', index: 0, blockType: 'reasoning' }, reasoning, zeroUsage, finish('PI_AI_ERROR', CUT))))
  assert.equal(out.length, 4)
  assert.equal(out[1], reasoning, 'other chunks pass as the same objects')
  assert.equal(out[2], zeroUsage)
  assert.equal(out[3].reason.failure.code, 'SERVER')
})

test('the stream wrapper keeps the error when it came before any output or after real usage', async () => {
  const early = await collect(reclassifyStream(streamOf(zeroUsage, finish('PI_AI_ERROR', CUT))))
  assert.equal(early[1].reason.failure.code, 'PI_AI_ERROR')
  const counted = { type: 'usage', usage: { inputTokens: 9000, outputTokens: 12, totalTokens: 9012 } }
  const refused = await collect(reclassifyStream(streamOf({ type: 'text-delta', index: 0, delta: 'x' }, counted, finish('PI_AI_ERROR', 'I cannot do that.'))))
  assert.equal(refused[2].reason.failure.code, 'PI_AI_ERROR')
})

test('closing the wrapper early closes the source stream', async () => {
  let closed = false
  async function* source() {
    try {
      yield { type: 'text-delta', index: 0, delta: 'a' }
      yield { type: 'text-delta', index: 0, delta: 'b' }
    } finally {
      closed = true
    }
  }
  for await (const chunk of reclassifyStream(source())) {
    assert.equal(chunk.delta, 'a')
    break
  }
  assert.equal(closed, true)
})

test('source errors propagate as the same object', async () => {
  const failure = new Error('middleware failure')
  async function* source() {
    yield { type: 'text-delta', index: 0, delta: 'a' }
    throw failure
  }
  await assert.rejects(collect(reclassifyStream(source())), (error) => error === failure)
})

test('apply joins llm/stream, passes the request untouched and wraps next()', async () => {
  const listeners = new Map()
  apply({ on: (event, listener) => { listeners.set(event, listener); return () => listeners.delete(event) } })
  assert.deepEqual([...listeners.keys()], ['llm/stream'])
  const request = Object.freeze({ provider: 'silkcompute', model: 'kimi-k3.1-pro-uncensored' })
  let calls = 0
  const downstream = () => {
    calls += 1
    return streamOf({ type: 'reasoning-delta', index: 0, delta: 'x' }, zeroUsage, finish('PI_AI_ERROR', CUT))
  }
  const out = await collect(listeners.get('llm/stream')(request, downstream))
  assert.equal(calls, 1)
  assert.equal(out.at(-1).reason.failure.code, 'SERVER')
})

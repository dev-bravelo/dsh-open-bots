// Fake OpenAI Chat Completions provider (streaming) that reproduces a provider cutting a reply with its own error event (real case 2026-11-11).
// Usage: node test/ensaio/fake-stream-provider.mjs <port> <failures> [error-event | no-finish | http402 | early-error]
// The first <failures> agent requests (the ones that carry tools; the session-title request passes) fail:
//   error-event  some reasoning, then the provider's own error event, without finish_reason (the real case);
//   no-finish    some reasoning, then the stream just ends (TRANSPORT, retried by the Harness already);
//   http402      HTTP 402 balance error, which must NOT be retried;
//   early-error  the same error event before any output, which must NOT be retried either.
// Later requests answer "PRONTO" (or FAKE_REPLY) with finish_reason "stop".
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.argv[2] || 18555);
const failures = Number(process.argv[3] || 0);
const kind = process.argv[4] || 'error-event';
let count = 0;
let agentCount = 0;

const chunk = (delta, finish = null) => `data: ${JSON.stringify({
  id: `chatcmpl-fake-${count}`, object: 'chat.completion.chunk', created: 0, model: 'fake-kimi',
  choices: [{ index: 0, delta, finish_reason: finish }],
})}\n\n`;

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-kimi', object: 'model' }] }));
    return;
  }
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    count += 1;
    const n = count;
    const agentRequest = body.includes('"tools"');
    if (agentRequest) agentCount += 1;
    const fail = agentRequest && agentCount <= failures;
    console.log(`request ${n} ${req.method} ${req.url} ${fail ? 'FAIL' : 'OK'} (${body.length} bytes)`);
    // FAKE_DUMP_DIR: keeps each agent request, to check what reached the model (bots-only trial).
    if (agentRequest && process.env.FAKE_DUMP_DIR) writeFileSync(path.join(process.env.FAKE_DUMP_DIR, `request-${n}.json`), body);
    if (fail && kind === 'http402') {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Insufficient USD or Diem balance to complete request.' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (fail && kind === 'early-error') {
      res.end(`data: ${JSON.stringify({ error: { message: 'The model server stopped this reply early. Try again.' } })}\n\n`);
      return;
    }
    res.write(chunk({ role: 'assistant', reasoning_content: 'Vou responder ' }));
    res.write(chunk({ reasoning_content: 'com a palavra pedida.' }));
    if (fail) {
      if (kind === 'error-event') {
        res.write(`data: ${JSON.stringify({ error: { message: 'The model server stopped this reply early. Try again.' } })}\n\n`);
      }
      res.end();
      return;
    }
    // FAKE_REPLY: the text of the answer (default "PRONTO"), e.g. a file path for the media strip trial.
    res.write(chunk({ content: process.env.FAKE_REPLY || 'PRONTO' }));
    res.write(chunk({}, 'stop'));
    res.write(`data: ${JSON.stringify({ id: `chatcmpl-fake-${n}`, object: 'chat.completion.chunk', created: 0, model: 'fake-kimi', choices: [], usage: { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
}).listen(port, '127.0.0.1', () => console.log(`fake provider on 127.0.0.1:${port}, ${failures} failure(s) of kind ${kind}`));

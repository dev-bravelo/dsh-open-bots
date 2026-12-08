// Delivery direction: each format's capability and the short direction built from it (2026-12-07, from the
// ElevenLabs v4 guide), with no list of marks in the text.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DELIVERY, deliveryFor, deliveryLines } from '../../src/host/delivery.js'
import { FORMATS } from '../../src/host/voice-providers.js'

const TAGS = DELIVERY['audio-tags']

test('capability follows the format and the model: only voices that understand markup get the direction', () => {
  assert.equal(deliveryFor(FORMATS.elevenlabs, 'eleven_v4_turbo'), TAGS)
  assert.equal(deliveryFor(FORMATS.elevenlabs, 'eleven_v3_conversational'), TAGS)
  assert.equal(deliveryFor(FORMATS.elevenlabs, 'eleven_flash_v2_5'), null, 'Flash would read the brackets aloud')
  assert.equal(deliveryFor(FORMATS.openai, 'gpt-4o-mini-tts'), null)
  assert.equal(deliveryFor(undefined, undefined), null)
})

test('with no capability there is no direction line', () => {
  assert.deepEqual(deliveryLines({ capability: null }), [])
})

test('the direction is the short one approved on 2026-12-07, line by line, from the ElevenLabs v4 guide', () => {
  assert.deepEqual(deliveryLines({ capability: TAGS }), [
    '- Dirija a voz com marcações em inglês entre colchetes, logo antes do trecho que elas mudam, ou logo depois numa reação ("difícil assim. [sighs]").',
    '- Abra cada fala com a entrega em que ela começa. A marca vale até a próxima: marque de novo só onde a entrega muda.',
    '- A marca é a sua leitura da intenção e do estado da fala, não uma lista: descreva o som da voz com clareza, como [low, steady voice] ou [warm, a little amused]. Marca vaga pode virar efeito sonoro.',
    '- Só o que é voz: gesto ou cenário ([grinning], [standing]) não se fala.',
    '- Varie com o momento: a mesma marca em toda fala vira tique.',
    '- A pontuação também dirige: reticências pausam, MAIÚSCULA enfatiza.',
    '- Case a marca com o jeito da sua voz.',
  ])
})

test('what the documentation no longer says, and the long direction, are gone', () => {
  const text = deliveryLines({ capability: TAGS }).join('\n')
  assert.doesNotMatch(text, /5 palavras/, 'the reach of about 5 words is not in the v4 documentation of 2026-12-07')
  assert.doesNotMatch(text, /Exemplos|emoção:|sensualidade:|não verbal:/, 'no list of marks by family')
  assert.doesNotMatch(text, /\[softly\]|\[whispers\]|\[low\]/, 'naming the quiet voice put it in the model\'s mouth')
  assert.ok(text.length < 1000, `short: ${text.length} characters`)
})

test('the list is open: an invented mark is accepted, and the writing is never mapped to a mark', () => {
  assert.equal(TAGS.acceptsFreeform, true)
  const text = deliveryLines({ capability: TAGS }).join('\n')
  assert.match(text, /não uma lista/)
  assert.doesNotMatch(text, /→/, 'the arrow (intent → marks) only exists in the user\'s own line')
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u)
})

test('each capability brings its own line: no reaction after, no carrying forward, no sound effects, no punctuation, no voice match', () => {
  const bare = { acceptsFreeform: true }
  const text = deliveryLines({ capability: bare }).join('\n')
  assert.doesNotMatch(text, /logo depois numa reação/)
  assert.doesNotMatch(text, /Abra cada fala/)
  assert.doesNotMatch(text, /efeito sonoro/)
  assert.doesNotMatch(text, /pontuação/)
  assert.doesNotMatch(text, /Case a marca/)
  assert.match(text, /vira tique/, 'variety and voice-only marks are always said')
})

test('a family that takes no invented mark shows its marks as what the voice understands', () => {
  const closed = { carriesForward: true, categories: [{ name: 'riso', examples: ['[laughs]', '[chuckles]'] }] }
  const text = deliveryLines({ capability: closed }).join('\n')
  assert.doesNotMatch(text, /não uma lista/)
  assert.match(text, /Marcas que esta voz entende: riso: \[laughs\], \[chuckles\]\./)
})

test('only sparse or rich add a quantity rule; natural and an unknown value add none', () => {
  const plain = deliveryLines({ capability: TAGS })
  assert.match(deliveryLines({ capability: TAGS, intensity: 'sparse' }).join('\n'), /uma por resposta/)
  assert.match(deliveryLines({ capability: TAGS, intensity: 'rich' }).join('\n'), /cada oração que muda de tom/)
  assert.deepEqual(deliveryLines({ capability: TAGS, intensity: 'natural' }), plain)
  assert.deepEqual(deliveryLines({ capability: TAGS, intensity: 'turbo' }), plain)
  assert.deepEqual(deliveryLines({ capability: TAGS, intensity: 'toString' }), plain, 'a name from the prototype is not a rule')
})

test('extra with the wrong shape (text, number, null) does not break the direction', () => {
  for (const extra of ['timidez', 7, null, undefined]) {
    assert.deepEqual(deliveryLines({ capability: TAGS, extra }), deliveryLines({ capability: TAGS }))
  }
})
test('the user vocabulary goes in as is, and an empty intent does not appear', () => {
  const text = deliveryLines({ capability: TAGS, extra: { timidez: '[timid, hesitant]', '': '[x]' } }).join('\n')
  assert.match(text, /Do jeito desta pessoa: timidez → \[timid, hesitant\]\./)
  assert.doesNotMatch(text, /; →/)
})

test('each intent takes a text or a list; object, number and empty are left out, without dirtying the prompt', () => {
  const text = deliveryLines({ capability: TAGS, extra: { raiva: ['[angry]', ' [shouts] ', 3], calma: '', medo: { tag: '[scared]' }, sono: 5 } }).join('\n')
    assert.equal(text.split('\n').find((line) => line.includes('Do jeito desta pessoa')), '- Do jeito desta pessoa: raiva → [angry], [shouts].')
  assert.doesNotMatch(text, /object Object/)
  assert.doesNotMatch(deliveryLines({ capability: TAGS, extra: ['[angry]'] }).join('\n'), /Do jeito desta pessoa/, 'a bare list is not an intent')
})

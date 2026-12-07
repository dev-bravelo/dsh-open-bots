// Delivery direction (2026-11-02): each format's capability and the prompt assembled from the
// vocabulary, with no hand-written list in the text. Real case: in voice mode the model used one
// emotion mark, two at most per reply, and ignored breath, pause, anger and shyness.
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

test('the direction covers the turn, the combination, the mark reach and the families the old prompt vetoed', () => {
  const text = deliveryLines({ capability: TAGS }).join('\n')
  assert.match(text, /marque a virada, não cada frase/, 'the mark carries forward; the per-sentence cap is gone')
  assert.match(text, /\[low, sensual\]/, 'two fit in the same bracket')
  assert.match(text, /umas 5 palavras/)
  assert.match(text, /pausa e ritmo: .*\[pause\]/, 'pause is allowed again')
  assert.match(text, /não verbal: .*\[inhales deeply\]/, 'breath is allowed again')
  assert.match(text, /emoção: .*\[angry\]/, 'anger is in the vocabulary')
  assert.match(text, /emoção: .*\[shy\]/, 'shyness is in the vocabulary')
  assert.match(text, /sensualidade: .*\[low, intimate\]/, 'the erotic/sensual register has its own family')
})

test('the direction follows the v4 prompting guide: feel the sentence first, mark after the reaction and match the voice', () => {
  const text = deliveryLines({ capability: TAGS }).join('\n')
  assert.match(text, /Antes de responder, sinta o que a frase pede/, 'the guide says to analyze the line before choosing the tag')
  assert.match(text, /ou logo depois dele quando a reação vem/, 'the doc accepts the tag after the passage')
  assert.match(text, /Case a marca com o jeito da sua voz/, 'a serious voice does not laugh well')
  assert.match(text, /não são falados/, 'a gesture mark does not become sound')
  assert.match(text, /A mesma marca em toda resposta vira tique: varie, ou deixe a fala sem marca quando ela não pede./, 'test session: [pause] in 20 of 23 replies')
  assert.match(text, /O tom de base vem do momento, não do hábito\. Em conversa comum, de trabalho ou de cuidado, a base é a sua voz normal, e a voz baixa \(\[softly\], \[whispers\], \[low\]\) fica para um trecho delicado, sem abrir a fala; numa cena íntima, a voz baixa pode ser a base/, 'test session: [softly] on every line turned into a whisper')
})

test('the list is open: an invented mark is accepted', () => {
  assert.equal(TAGS.acceptsFreeform, true)
  assert.match(deliveryLines({ capability: TAGS }).join('\n'), /descreva a entrega em inglês/)
})

test('directive 2026-12-07: the marks are the model\'s reading of intent, state and turns, never a list or a rule table', () => {
  const text = deliveryLines({ capability: TAGS }).join('\n')
  assert.match(text, /o que quem fala quer com ela, em que estado ela começa, onde vira e como termina/, 'intent, state and turn')
  assert.match(text, /Não há lista a escolher/)
  assert.match(text, /Nenhuma palavra, pontuação ou símbolo da escrita aponta sozinho para uma marca/, 'writing is a clue, not a rule')
  assert.match(text, /Exemplos só para mostrar o formato, nunca uma lista a escolher/)
  assert.ok(text.indexOf('Não há lista a escolher') < text.indexOf('Exemplos só para mostrar'), 'the model reads that there is no list before it meets the examples')
  assert.doesNotMatch(text, /A lista não fecha|Exemplos, por família/, 'the old wording made the known marks the main vocabulary')
  // No default mapping: the arrow (intent → marks) only exists in the user's own line, and no emoji sits in the text.
  assert.doesNotMatch(text, /→/)
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u)
})

test('a family that takes no invented mark keeps its examples as what the voice understands', () => {
  const text = deliveryLines({ capability: { ...TAGS, acceptsFreeform: false } }).join('\n')
  assert.doesNotMatch(text, /Não há lista a escolher|nunca uma lista a escolher/)
  assert.match(text, /Marcas que esta voz entende: .*\[laughs\]/)
})

test('intensity changes the quantity rule; an unknown value falls back to natural', () => {
  assert.match(deliveryLines({ capability: TAGS, intensity: 'sparse' }).join('\n'), /uma por resposta/)
  assert.match(deliveryLines({ capability: TAGS, intensity: 'rich' }).join('\n'), /cada oração que muda de tom/)
  assert.match(deliveryLines({ capability: TAGS, intensity: 'turbo' }).join('\n'), /marque cada virada/)
})

test('extra with the wrong shape (text, number, null) does not break the direction', () => {
  for (const extra of ['timidez', 7, null, undefined]) {
    assert.match(deliveryLines({ capability: TAGS, extra }).join('\n'), /\[laughs\]/)
  }
  assert.doesNotMatch(deliveryLines({ capability: TAGS, extra: 'timidez' }).join('\n'), /Do jeito desta pessoa/)
})

test('the user vocabulary goes in as is, and an empty intent does not appear', () => {
  const text = deliveryLines({ capability: TAGS, extra: { timidez: '[timid, hesitant]', '': '[x]' } }).join('\n')
  assert.match(text, /Do jeito desta pessoa: timidez → \[timid, hesitant\]\./)
  assert.doesNotMatch(text, /; →/)
})

test('each intent takes a text or a list; object, number and empty are left out, without dirtying the prompt', () => {
  const text = deliveryLines({ capability: TAGS, extra: { raiva: ['[angry]', ' [shouts] ', 3], calma: '', medo: { tag: '[scared]' }, sono: 5 } }).join('\n')
  // Only the user line: the general text mentions "voz calma" (calm voice) for another reason.
  assert.equal(text.split('\n').find((line) => line.includes('Do jeito desta pessoa')), '- Do jeito desta pessoa: raiva → [angry], [shouts].')
  assert.doesNotMatch(text, /object Object/)
  assert.doesNotMatch(deliveryLines({ capability: TAGS, extra: ['[angry]'] }).join('\n'), /Do jeito desta pessoa/, 'a bare list is not an intent')
})

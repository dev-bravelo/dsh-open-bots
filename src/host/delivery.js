// Voice delivery direction: what the provider understands of markup, as data, and the short direction
// built from it. The prompt carries no list of marks to pick from: the user extends it through the
// configuration (voice.delivery.extra), without code.
//
// Source: ElevenLabs documentation, read on 2026-12-07 (the "Prompting Eleven v4" section of
// https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices, the model page
// https://elevenlabs.io/docs/overview/models and https://elevenlabs.io/blog/elevenlabs-audio-tags-list).
// eleven_v4_turbo is the real-time v4 and takes the same marks. What the direction keeps from it:
// - a mark is a short natural-language instruction in brackets, placed where the delivery changes, right
//   before the passage or right after it for a reaction;
// - the emotion carries forward until the next mark, so a mark opens the speech and comes again only
//   where the delivery shifts (the official examples open each passage with one);
// - v4 also makes sound effects, so a vague mark can come out as a sound: describe the voice clearly;
// - only what is voice: no gesture or scene ([grinning], [standing]), and variety across the
//   conversation (the official enhance prompt);
// - punctuation directs too (ellipses pause and weigh, capitals stress), and a mark should suit the voice.
// The "about 5 words per mark" of the 2026-11-02 reading is no longer in the documentation and left.
//
// Directive (2026-12-07): the marks are never a closed list and never a table of fixed rules. The model
// reads the intent, the state and the turns of what is said. Whoever builds a prompt that asks for marks
// assembles it from deliveryLines: no list of its own, and no emoji-to-mark or punctuation-to-mark mapping.
//
// A new family is an entry in DELIVERY and a line in the provider's format, in voice-providers.js. A family
// that understands only a fixed set lists it in `categories` (shown as what the voice understands).

/** How each markup family behaves. */
export const DELIVERY = {
  'audio-tags': {
    // A mark invented in natural language is accepted ("[out of breath after the stairs]").
    acceptsFreeform: true,
    // The mark goes before the passage; a reaction may come right after it ("... hard. [sighs]").
    after: true,
    // The mark applies from where it enters until the delivery changes.
    carriesForward: true,
    // The model also makes sound effects: a vague mark can come out as a sound.
    soundEffects: true,
    // Punctuation directs too: ellipses pause and weigh, capitals stress.
    punctuation: true,
    // The mark matches the voice's manner: a serious voice does not laugh well, a calm voice does not shout.
    voiceMatch: true,
  },
}

/** Only an intensity other than the default adds a quantity rule; the default is the direction itself. */
const INTENSITY_RULE = {
  sparse: 'Na dúvida, fique em uma por resposta.',
  rich: 'Marque cada oração que muda de tom; o excesso de marca atrapalha menos que a falta.',
}
/** The format's and model's capability, or null when it would read the brackets aloud. */
export function deliveryFor(format, ttsModel) {
  return format?.delivery?.(ttsModel) ?? null
}

/**
 * The delivery direction lines. capability is the capability (DELIVERY); extra is the user's marks
 * by intent, from the configuration; intensity adds a quantity rule only when it is sparse or rich.
 */
export function deliveryLines({ capability, extra = {}, intensity = 'natural' } = {}) {
  if (!capability) return []
  const lines = [
    `- Dirija a voz com marcações em inglês entre colchetes, logo antes do trecho que elas mudam${capability.after ? ', ou logo depois numa reação ("difícil assim. [sighs]")' : ''}.`,
  ]
  if (capability.carriesForward) {
    lines.push('- Abra cada fala com a entrega em que ela começa. A marca vale até a próxima: marque de novo só onde a entrega muda.')
  }
  if (capability.acceptsFreeform) {
    lines.push(`- A marca é a sua leitura da intenção e do estado da fala, não uma lista: descreva o som da voz com clareza, como [low, steady voice] ou [warm, a little amused].${capability.soundEffects ? ' Marca vaga pode virar efeito sonoro.' : ''}`)
  } else {
    const examples = (capability.categories ?? []).map((category) => `${category.name}: ${(category.examples ?? []).join(', ')}`)
    if (examples.length) lines.push(`- Marcas que esta voz entende: ${examples.join('; ')}.`)
  }
  lines.push('- Só o que é voz: gesto ou cenário ([grinning], [standing]) não se fala.')
  lines.push('- Varie com o momento: a mesma marca em toda fala vira tique.')
  if (capability.punctuation) lines.push('- A pontuação também dirige: reticências pausam, MAIÚSCULA enfatiza.')
  if (capability.voiceMatch) lines.push('- Case a marca com o jeito da sua voz.')
  if (Object.hasOwn(INTENSITY_RULE, intensity)) lines.push(`- ${INTENSITY_RULE[intensity]}`)
  // Each intent takes a text or a list of texts; the rest (object, number, empty) is left out, so a
  // badly written configuration does not turn into "[object Object]" in every turn's prompt.
  const marksOf = (marks) => (Array.isArray(marks) ? marks : [marks]).filter((mark) => typeof mark === 'string' && mark.trim()).map((mark) => mark.trim())
  const own = Object.entries(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {})
    .map(([intent, marks]) => [String(intent).trim(), marksOf(marks)])
    .filter(([intent, marks]) => intent && marks.length)
    .map(([intent, marks]) => `${intent} → ${marks.join(', ')}`)
  if (own.length) lines.push(`- Do jeito desta pessoa: ${own.join('; ')}.`)
  return lines
}


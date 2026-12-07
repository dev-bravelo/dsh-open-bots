// Voice delivery direction: what the provider understands of markup and the vocabulary of each
// family, as data. The prompt text carries no hand-written list: it is assembled from here, and the
// user extends the vocabulary through configuration (voice.delivery.extra), without code.
//
// Real case (2026-11-02): in voice mode the model used one mark, two at most per reply, and
// ignored breath, pause, anger and shyness. The cause was in the prompt, which said "at most one per
// sentence", forbade sound-effect marks and carried a closed list of ten marks. The provider is
// more capable than that: a mark carries forward until the delivery changes, more than one fits in
// the same bracket, and v4 accepts an invented mark in natural language — but v4 Turbo only
// recognizes about 5 words per mark and has no SSML, so a pause is [pause] or punctuation.
//
// Source: ElevenLabs documentation on audio tags (v3/v4 and v4 Turbo), read on 2026-11-02.
//
// Directive (2026-12-07): the marks are never a closed list and never a table of fixed rules. The
// model reads the intent, the state and the turns of what is said, and applies marks as it
// understands, in the live mode and in any other prompt that asks for them (the second pass over a
// written reply, for Listen). Whoever builds such a prompt assembles it from deliveryLines: no list
// of its own, and no emoji-to-mark or punctuation-to-mark mapping. The examples below show the
// format and nothing else. The user's own preferences (voice.delivery.extra) stay optional and are
// not a default.
//
// A new family is an entry in DELIVERY and a line in the provider's format, in voice-providers.js.

/** How each markup family behaves. */
export const DELIVERY = {
  'audio-tags': {
    // A mark invented in natural language is accepted ("[out of breath after the stairs]").
    acceptsFreeform: true,
    // The mark goes before the passage; the reaction may come right after it ("... hard. [sighs]").
    after: true,
    // The mark applies from where it enters until the delivery changes; it only repeats after another.
    carriesForward: true,
    // More than one fits in the same bracket, separated by commas: "[low, sensual]".
    combines: true,
    // Words a mark reaches in the live model; beyond that, another mark.
    approxWords: 5,
    // Worth feeling the sentence and choosing the mark before writing, as the v4 prompting guide says.
    rehearsal: true,
    // The mark matches the voice's manner: a serious voice does not laugh well, a calm voice does not shout (ElevenLabs guidance).
    voiceMatch: true,
    // Examples of the format, by family, for reference only: not a vocabulary to pick from. "pausa"
    // (pause) and "reação" (reaction) exist because they were exactly the ones the old prompt vetoed;
    // the v4 doc lists the non-verbal family, and v4 Turbo needs them.
    categories: [
      { name: 'emoção', examples: ['[excited]', '[curious]', '[proud]', '[sad]', '[angry]', '[shy]', '[tender]', '[thoughtful]'] },
      // Erotic/sensual register: the doc does not list it as a family, but v4 accepts an invented mark,
      // and these suit the channel (low volume, close voice). Added at a user's request (2026-11-02).
      { name: 'sensualidade', examples: ['[sensual]', '[sultry]', '[breathy]', '[low, intimate]', '[flirtatious]', '[soft moan]'] },
      { name: 'entrega', examples: ['[whispers]', '[softly]', '[low]', '[shouts]', '[drawn out]', '[rushed]'] },
      { name: 'pausa e ritmo', examples: ['[pause]', '[short pause]', '[long pause]', '[slowly]', '[quicker]'] },
      { name: 'não verbal', examples: ['[laughs]', '[giggles]', '[chuckles]', '[sighs]', '[exhales]', '[inhales deeply]', '[clears throat]', '[gasp]'] },
    ],
  },
}

/** The accepted intensities and the rule for how many marks each one calls for. */
const INTENSITY_RULE = {
  sparse: 'Na dúvida, fique em uma por resposta.',
  natural: 'Numa resposta curta, uma ou duas bastam; numa cena, piada ou notícia com emoção, marque cada virada.',
  rich: 'Marque cada oração que muda de tom; o excesso de marca atrapalha menos que a falta.',
}

/** The format's and model's capability, or null when it would read the brackets aloud. */
export function deliveryFor(format, ttsModel) {
  return format?.delivery?.(ttsModel) ?? null
}

/**
 * The delivery direction lines. capability is the capability (DELIVERY); extra is the user's marks
 * by intent, from the configuration; intensity picks the quantity rule.
 */
export function deliveryLines({ capability, extra = {}, intensity = 'natural' } = {}) {
  if (!capability) return []
  const lines = [
    `- Para dirigir a entrega, use marcações em inglês entre colchetes, logo antes do trecho que elas mudam${capability.after ? ', ou logo depois dele quando a reação vem do que acabou de ser dito ("difícil assim. [sighs]")' : ''}.`,
  ]
  if (capability.rehearsal) {
    lines.push('- Antes de responder, sinta o que a frase pede: o que quem fala quer com ela, em que estado ela começa, onde vira e como termina. Escreva já com a marca no ponto da virada, não depois de pronta.')
  }
  if (capability.acceptsFreeform) {
    lines.push('- Não há lista a escolher: a marca é a sua leitura da fala, então descreva a entrega em inglês, com a precisão que a frase pede ("[low, gravelly voice]" em vez de uma palavra vaga), como [out of breath after the stairs] ou [starting calm, then losing patience]. Nenhuma palavra, pontuação ou símbolo da escrita aponta sozinho para uma marca: são pistas, e o que decide é a intenção, o estado e a virada de cada fala.')
  }
  if (capability.carriesForward) {
    lines.push('- A marca vale do ponto onde entra até a entrega mudar, e não volta atrás: marque a virada, não cada frase, e não repita a mesma marca seguida.')
  }
  lines.push(`- ${INTENSITY_RULE[intensity] ?? INTENSITY_RULE.natural}`)
  if (capability.combines) lines.push('- Duas ou três cabem no mesmo colchete, separadas por vírgula: [low, sensual].')
  if (capability.approxWords) lines.push(`- Cada marca alcança umas ${capability.approxWords} palavras; numa pausa longa, prefira [pause] ou reticências a marcar o trecho todo.`)
  if (capability.voiceMatch) lines.push('- Case a marca com o jeito da sua voz: uma voz séria não ri bem, uma voz calma não grita.')
  const examples = (capability.categories ?? []).map((category) => `${category.name}: ${(category.examples ?? []).join(', ')}`)
  if (examples.length) {
    // A family that takes an invented mark gets the examples as format only; a closed one, as what it understands.
    lines.push(
      capability.acceptsFreeform
        ? `- Exemplos só para mostrar o formato, nunca uma lista a escolher: ${examples.join('; ')}.`
        : `- Marcas que esta voz entende: ${examples.join('; ')}.`,
    )
  }
  // Each intent takes a text or a list of texts; the rest (object, number, empty) is left out, so a
  // badly written configuration does not turn into "[object Object]" in every turn's prompt.
  const marksOf = (marks) => (Array.isArray(marks) ? marks : [marks]).filter((mark) => typeof mark === 'string' && mark.trim()).map((mark) => mark.trim())
  const own = Object.entries(extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {})
    .map(([intent, marks]) => [String(intent).trim(), marksOf(marks)])
    .filter(([intent, marks]) => intent && marks.length)
    .map(([intent, marks]) => `${intent} → ${marks.join(', ')}`)
  if (own.length) lines.push(`- Do jeito desta pessoa: ${own.join('; ')}.`)
  // In a voice test session (2026-11-03): a [softly] at the start of every line left the whole session
  // in a whisper, and the person complained twice.
  lines.push('- O tom de base vem do momento, não do hábito. Em conversa comum, de trabalho ou de cuidado, a base é a sua voz normal, e a voz baixa ([softly], [whispers], [low]) fica para um trecho delicado, sem abrir a fala; numa cena íntima, a voz baixa pode ser a base.')
  // Continuation of the same test session (2026-11-03): [pause] in 20 of 23 replies, always in the same place.
  lines.push('- A mesma marca em toda resposta vira tique: varie, ou deixe a fala sem marca quando ela não pede.')
  lines.push('- A marca descreve o som da voz, não gesto nem cenário: [standing] ou [grinning] não são falados.')
  lines.push('- As marcações não são faladas; escreva fora delas o texto normal.')
  return lines
}


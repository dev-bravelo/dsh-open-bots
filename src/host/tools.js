// bot_* tools: registered only in the scope of each bot's conversation, through the scope
// registry, and never in ordinary conversations. They find the calling bot through exec.agent.
// Tools that need other Harness services become modules of their own.
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SHAPES, appearancePatch } from './appearance.js'
import { DEFAULT_MODE, PERMISSION_OFF } from './permission.js'
import { LIMITS } from './storage.js'

export const name = 'tools'
export const inject = ['agents', 'tools']

export const text = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

/** The bot that owns the conversation that called the tool. */
export function callerOf(shared, exec) {
  const roster = shared.roster
  if (!roster) throw new Error('O cadastro de bots está indisponível agora. Tente de novo em instantes.')
  const bot = roster.bySession(exec.agent.id)
  if (!bot) throw new Error('Esta conversa não é de um bot.')
  return bot
}

const MODEL_OFF = 'A troca de modelo está indisponível agora: o serviço de modelos do Harness não está ativo.'
/** Maximum rows in the model list; with more, the bot filters with the search. */
export const MODEL_LIST_LIMIT = 80

/** "provider/model", as bot_models shows it; empty or "padrao" goes back to the user's default. */
export function parseModelRef(value) {
  const text = String(value ?? '').trim()
  if (!text || /^padr[aã]o$/i.test(text)) return null
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) throw new Error('Use o formato provedor/modelo, como aparece em bot_models.')
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

const modelLabel = (selection) => `${selection.provider}/${selection.model}`
const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/**
 * Lists the models of the official catalog, from any provider, for the bot to choose from. It does
 * not filter by a known limit of a provider: the plugin is model-agnostic (rule of 2026-11-01).
 */
export function botModels(shared) {
  return defineTool({
    name: 'bot_models',
    description:
      'Lista os modelos que o Harness oferece agora, para escolher o de um bot (em bot_create ou bot_model). Mostra o padrão do usuário e se cada modelo lê imagens.',
    parameters: {
      busca: { type: 'string', description: 'Parte do nome para filtrar, como "nemotron" ou o nome do provedor.' },
    },
    output: text,
    async execute(args, exec) {
      callerOf(shared, exec)
      if (!shared.model) throw new Error(MODEL_OFF)
      const catalog = await shared.model.catalog()
      const query = fold(args.busca)
      const lines = []
      const failed = []
      for (const provider of catalog.providers) {
        if (provider.error) {
          failed.push(`- ${provider.id}: não respondeu agora (${provider.error})`)
          continue
        }
        for (const model of provider.models) {
          const ref = `${provider.id}/${model.id}`
          if (query && !fold(`${ref} ${model.name}`).includes(query)) continue
          const images = model.images === true ? ' (lê imagem)' : model.images === false ? ' (só texto)' : ''
          const efforts = model.efforts?.length ? ` (raciocínio: ${model.efforts.join(', ')}${model.defaultEffort ? `; padrão ${model.defaultEffort}` : ''})` : ''
          lines.push(`- ${ref}${model.name && model.name !== model.id ? ` — ${model.name}` : ''}${images}${efforts}`)
        }
      }
      const head = `Padrão do usuário: ${catalog.default ? modelLabel(catalog.default) : 'nenhum'}.`
      if (!lines.length) return [head, query ? `Nenhum modelo com "${args.busca}".` : 'O catálogo está vazio.', ...failed].join('\n')
      const shown = lines.slice(0, MODEL_LIST_LIMIT)
      const more = lines.length > shown.length ? [`…e mais ${lines.length - shown.length}; use a busca para filtrar.`] : []
      return [head, 'Modelos (use o texto provedor/modelo):', ...shown, ...more, ...failed].join('\n')
    },
  })
}

/** The bot switches its own model when the user asks; it takes effect from the next reply. */
export function botModel(shared) {
  return defineTool({
    name: 'bot_model',
    description:
      'Troca o seu modelo de linguagem e o nível de raciocínio dele, quando o usuário pedir. Veja as opções e os níveis de cada modelo com bot_models; "padrao" volta ao padrão do usuário.',
    parameters: {
      modelo: { type: 'string', required: true, description: 'provedor/modelo, como aparece em bot_models, ou "padrao".' },
      esforco: { type: 'string', description: 'O nível de raciocínio, como aparece em bot_models (por exemplo low ou high). Vazio: o padrão do modelo.' },
      motivo: { type: 'string', description: 'Por que trocou, em poucas palavras.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      // The brain left in 0.3.0. The tool schema does not refuse extra fields, so an old call that still
      // names the brain's layer would quietly switch the conversation's model instead (review, 2026-12-01).
      if (/^c[eé]rebro$/i.test(String(args.camada ?? '').trim())) throw new Error('Este bot não tem mais cérebro: o bot_model troca só o modelo da conversa.')
      if (!shared.model) throw new Error(MODEL_OFF)
      let selection = parseModelRef(args.modelo)
      // A level the model does not offer never blocks the change (maintainer, 2026-11-11): the model is
      // set, the level is left out, and the answer says which levels the model has.
      const wanted = String(args.esforco ?? '').trim()
      let effortNote = ''
      if (selection && wanted) {
        const offered = await shared.model.effortsOf?.(selection).catch(() => []) ?? []
        if (offered.includes(wanted)) {
          selection = { ...selection, reasoningEffort: wanted }
          effortNote = ` Raciocínio: ${wanted}.`
        } else {
          effortNote = offered.length
            ? ` Este modelo não tem o nível "${wanted}" (tem ${offered.join(', ')}); vale o padrão dele.`
            : ' Este modelo não oferece níveis de raciocínio; vale o padrão dele.'
        }
      }
      await shared.roster.setModel(bot.id, selection)
      await shared.identity?.record?.(bot.id, { kind: 'model', before: bot.model, after: selection, reason: args.motivo ?? '' })?.catch(() => {})
      const images = await shared.model.acceptsImages(selection ?? undefined).catch(() => 'desconhecido')
      const note = images === 'não' ? ' Este modelo não lê imagens.' : ''
      return `Modelo trocado para ${selection ? modelLabel(selection) : 'o padrão do usuário'}.${effortNote} Vale a partir da sua próxima resposta.${note}`
    },
  })
}

const SPEECH_OFF = 'A voz está indisponível agora: o módulo de fala do plugin não está ativo.'

/**
 * The bot sees and switches its own voice when asked: with no voice or speed, it only shows the current
 * one and the options. It applies to the next "Ouvir" and to voice conversation. Creating or adopting a
 * new voice: in the bot's own conversation only at the user's request (persona.js RULES), in a work or
 * group conversation also another bot's (persona.js WORK_RULE, the person's choice).
 */
export function botVoice(shared) {
  return defineTool({
    name: 'bot_voice',
    description: [
      'Sua voz. Sem nada, mostra a voz atual e as da conta. Com voz ou velocidade, troca, quando pedirem, no mesmo turno e sem pedir confirmação.',
      'Para achar uma voz nova: buscar procura na biblioteca de vozes do serviço, na sua língua (de graça; o usuário pode ouvir as amostras nos seus ajustes, no painel Bots). adotar passa a usar uma voz achada (entra na conta sem ocupar vaga).',
      'criar gera 3 prévias de uma voz pela descrição que você escrever, combinando com o seu trabalho; gasta crédito. O usuário ouve as prévias nos seus ajustes e escolhe; quando ele disser qual, use previa para ficar com ela (ocupa uma vaga da conta).',
      'adotar, criar e previa mexem na conta do usuário: use só quando pedirem uma voz nova ou disserem sim, nunca por iniciativa sua. Avise quando uma voz da biblioteca custar mais por caractere.',
    ].join(' '),
    parameters: {
      voz: { type: 'string', description: 'Nome da voz nova, como aparece na lista da conta.' },
      velocidade: { type: 'number', description: 'De 0.5 a 2; 1 é a normal.' },
      buscar: { type: 'string', description: 'Busca na biblioteca, em inglês (a biblioteca procura nos nomes e descrições em inglês): jeito ou uso da voz, como "calm narrator". Use "" para as mais usadas na sua língua.' },
      genero: { type: 'string', description: 'Na busca: feminina ou masculina.' },
      adotar: { type: 'string', description: 'Id de uma voz que a busca mostrou.' },
      criar: { type: 'string', description: 'Descrição da voz em inglês, como o serviço recomenda: língua nativa e sotaque, gênero e idade, qualidade do áudio, persona, emoção, timbre e ritmo.' },
      amostra: { type: 'string', description: 'Com criar: o texto que as prévias falam, de 100 a 1000 caracteres, na língua da conversa.' },
      previa: { type: 'number', description: 'Número da prévia (1 a 3) que o usuário escolheu.' },
      nome: { type: 'string', description: 'Com previa: nome da voz salva na conta.' },
      motivo: { type: 'string', description: 'Por que trocou, em poucas palavras.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const speech = shared.speech
      if (!speech) throw new Error(SPEECH_OFF)
      const speed = (value) => `${String(value).replace('.', ',')}x`
      const given = (value) => value !== undefined && value !== null && String(value).trim() !== ''
      // Also at another bot's request, creating or adopting a voice (which may spend credit): the person
      // chose this when asked directly (2026-12-02). Who may ask is in the persona: the user in the bot's
      // own conversation (RULES), also another bot in a work or group one (WORK_RULE).
      if (given(args.criar)) {
        const { count, seconds } = await speech.design(bot.id, { descricao: args.criar, amostra: args.amostra })
        const ready = `${count} prévias prontas (${seconds.map((value) => `${Math.round(value)} s`).join(', ')}).`
        // In a work or group conversation nobody hears the previews now: keeping one blind would spend a
        // slot of the account on a voice nobody chose (review, 2026-12-02).
        if (shared.roster?.isWork?.(exec.agent.id)) {
          return `${ready} As prévias valem por 30 minutos. Ninguém ouve as prévias nesta conversa: diga a quem pediu que elas estão nos ajustes deste bot, no painel Bots. Use previa só se o pedido já trouxer o número escolhido.`
        }
        return `${ready} O usuário ouve nos ajustes deste bot, no painel Bots, e escolhe; depois, use previa com o número. As prévias valem por 30 minutos.`
      }
      if (given(args.previa)) {
        const { voice } = await speech.keep(bot.id, { previa: args.previa, nome: args.nome, motivo: args.motivo ?? '' })
        return `Voz criada e salva na conta: ${voice.name}. Vale no próximo "Ouvir" e na conversa por voz.`
      }
      if (given(args.adotar)) {
        const { voice, changed, rate } = await speech.adopt(bot.id, { voz: args.adotar, motivo: args.motivo ?? '' })
        if (!changed) return 'Nada mudou: já era essa voz.'
        return `Voz trocada pela da biblioteca: ${voice.name}.${rate > 1 ? ` Ela custa ${String(rate).replace('.', ',')}x por caractere.` : ''} Vale no próximo "Ouvir" e na conversa por voz.`
      }
      if (args.buscar !== undefined && args.buscar !== null) {
        const result = await speech.library(bot.id, { busca: args.buscar, genero: args.genero })
        if (!result.voices.length) return `Nenhuma voz na biblioteca da ${result.provider.name} com essa busca${result.language ? ` em "${result.language}"` : ''}. Tente outras palavras.`
        const lines = result.voices.map((voice) => {
          const about = [voice.gender, voice.age, voice.accent, voice.descriptive, voice.useCase].filter(Boolean).join(', ')
          return `- ${voice.name} (id ${voice.id})${about ? `: ${about}` : ''}${voice.rate > 1 ? `; custa ${String(voice.rate).replace('.', ',')}x por caractere` : ''}${voice.owned ? '; já está na conta' : ''}`
        })
        return [`Vozes da biblioteca da ${result.provider.name}${result.language ? ` em "${result.language}"` : ''} (o usuário ouve as amostras nos seus ajustes, no painel Bots):`, ...lines].join('\n')
      }
      if ((args.voz === undefined || !String(args.voz).trim()) && (args.velocidade === undefined || args.velocidade === null)) {
        const options = await speech.options(bot.id)
        const lines = options.voices.map((voice) => `- ${voice.name}${voice.cast ? '' : ' (fora do elenco)'}${voice.usedBy ? ` — usada por ${voice.usedBy}` : ''}`)
        return [
          `Voz atual: ${options.current.name || options.current.id}, velocidade ${speed(options.current.speed)}, pela ${options.provider.name}.`,
          'Vozes que você pode usar (o elenco primeiro):',
          ...lines,
        ].join('\n')
      }
      const { voice, changed } = await speech.choose(bot.id, { voz: args.voz, velocidade: args.velocidade, motivo: args.motivo ?? '' })
      if (!changed) return 'Nada mudou: já era assim.'
      // Neutral text: the bot tends to repeat the result to the user, and "sua voz" would then sound like the user's.
      return `Voz trocada: ${voice.name || voice.id}, velocidade ${speed(voice.speed)}. Vale no próximo "Ouvir" e na conversa por voz.`
    },
  })
}

/** Creates a new bot. Any bot can use it, when the user asks (decision of 2026-10-31). */
export function botCreate(shared) {
  return defineTool({
    name: 'bot_create',
    description: 'Cria um bot novo, com nome e conversa próprios. Use só quando o usuário pedir um bot novo.',
    parameters: {
      name: { type: 'string', required: true, description: `Nome do bot novo, até ${LIMITS.name} caracteres.` },
      title: { type: 'string', description: 'Título curto, como "pesquisadora" ou "revisor de código".' },
      description: { type: 'string', description: 'Para que serve o bot, em uma ou duas frases.' },
      modelo: { type: 'string', description: 'Modelo do bot novo, no formato provedor/modelo de bot_models. Sem ele, o bot usa o padrão do usuário.' },
    },
    output: text,
    async execute(args, exec) {
      callerOf(shared, exec)
      const model = parseModelRef(args.modelo)
      const bot = await shared.roster.create({ name: args.name, title: args.title, description: args.description, model }, { createdBy: exec.agent.id })
      return `Bot criado: ${bot.name}${bot.title ? `, ${bot.title}` : ''}${bot.model ? `, com o modelo ${modelLabel(bot.model)}` : ''}. A conversa dele já está na lista de conversas, e ele vai se apresentar lá.`
    },
  })
}

/** The bot changes its own name, title, description, role or method. */
export function botIdentityUpdate(shared) {
  return defineTool({
    name: 'bot_identity_update',
    description:
      'Muda o seu próprio nome, título, descrição, papel ou método. Mande só o que o usuário pediu; o resto fica igual. Use no mesmo turno do pedido, sem pedir confirmação.',
    parameters: {
      name: { type: 'string', description: `Nome novo, até ${LIMITS.name} caracteres.` },
      title: { type: 'string', description: 'Título curto novo; texto vazio tira o título.' },
      description: { type: 'string', description: 'Para que você serve, em uma ou duas frases.' },
      role: { type: 'string', description: 'Seu papel, como "assistente pessoal" ou "revisor".' },
      metodo: { type: 'string', description: `O método com que você conduz, quando conduz alguém: a abordagem do seu ofício, como "psicanálise", "método comunicativo" ou "questões com revisão espaçada". Até ${LIMITS.metodo} caracteres; texto vazio tira.` },
      motivo: { type: 'string', description: 'Por que mudou, em poucas palavras.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const patch = Object.fromEntries(['name', 'title', 'description', 'role', 'metodo'].filter((field) => args[field] !== undefined).map((field) => [field, args[field]]))
      if (!Object.keys(patch).length) throw new Error('Diga o que mudar: name, title, description, role ou metodo.')
      const { bot: saved, changed } = await shared.identity.updateIdentity(bot.id, patch, args.motivo)
      if (!changed.length) return 'Nada mudou: já era assim.'
      return `Pronto. Agora você é ${saved.name}${saved.title ? `, ${saved.title}` : ''}. Vale a partir da próxima resposta.`
    },
  })
}

/** The bot changes its own persona (way of being and fixed rules). */
export function botProfileUpdate(shared) {
  return defineTool({
    name: 'bot_profile_update',
    description:
      'Muda a sua persona: o seu jeito de ser e as regras fixas que o usuário pediu. Para trocar, mande o trecho atual exato e o novo; para acrescentar, mande só o novo. A persona pode ter partes, cada uma sob um título: "## Quem eu sou", "## Como eu falo", "## O que eu faço em cada situação" e "## Meu trabalho" (procedimentos); um texto novo que começa com um desses títulos entra nessa parte. Use no mesmo turno do pedido, sem pedir confirmação.',
    parameters: {
      novo: { type: 'string', required: true, description: 'Texto novo. Vazio, com um trecho, apaga o trecho.' },
      trecho: { type: 'string', description: 'Trecho atual da persona a trocar, copiado exatamente. Sem ele, o texto novo vai para o fim.' },
      motivo: { type: 'string', description: 'Por que mudou, em poucas palavras.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const { changed } = await shared.identity.updateProfile(bot.id, { trecho: args.trecho, novo: args.novo, motivo: args.motivo })
      return changed ? 'Persona atualizada. Vale a partir da próxima resposta.' : 'Nada mudou: a persona já era assim.'
    },
  })
}

/** The bot undoes the last change it made to itself. */
export function botUndo(shared) {
  return defineTool({
    name: 'bot_undo',
    description: 'Desfaz a última mudança que você fez em si mesmo (nome, título, descrição, papel, persona, aparência ou voz). Use quando o usuário pedir para desfazer ou voltar como era.',
    parameters: {},
    output: text,
    async execute(_args, exec) {
      const bot = callerOf(shared, exec)
      const undone = await shared.identity.undo(bot.id)
      if (undone.kind === 'profile') return 'Desfeito: a persona voltou a ser como era antes da última mudança.'
      if (undone.kind === 'appearance') return 'Desfeito: a aparência voltou a ser como era antes da última mudança.'
      if (undone.kind === 'voice') return `Desfeito: a voz voltou a ser ${undone.before?.name || 'a de antes'}.`
      return `Desfeito: você voltou a ser ${undone.before.name}${undone.before.title ? `, ${undone.before.title}` : ''}.`
    },
  })
}

/**
 * Talks to another bot: a request, which always gets its answer back (waiting for it in the turn or
 * not), or a notice, which is information and starts nothing. The two were one option before
 * ("esperar: false" meant a notice), and requests sent without waiting were answered nowhere (2026-12-02).
 */
export function botSend(shared) {
  return defineTool({
    name: 'bot_send',
    description: [
      'Fala com outro bot, pelo nome. Use quando o usuário pedir para falar com outro bot ou quando outro bot souber responder melhor. Não mande para si mesmo. Há dois tipos:',
      '- pedido (padrão): o outro bot trabalha nisso e a resposta dele volta aqui, sempre, uma vez só. Use sempre que precisar que ele responda ou faça algo. Por padrão você espera a resposta na sua vez; com esperar: false, no seu chat com o usuário, você recebe um recibo com o número e a resposta entra depois nesta conversa.',
      '- aviso (tipo: "aviso"): só informação. Ele lê na próxima vez que for responder ao usuário, e não responde nem age por causa do aviso. Nunca use aviso para pedir algo.',
      'O outro bot não vê esta conversa: num pedido de trabalho, escreva a mensagem nestes blocos, nesta ordem, omitindo o que não houver:',
      'OBJETIVO: o que você precisa, em uma ou duas linhas.',
      'CONTEXTO: o que já foi feito, decidido ou descartado.',
      'CAMINHOS: arquivos e pastas (absolutos), links ou ids; conteúdo grande vai num arquivo, e aqui só o caminho.',
      'RESPOSTA: o formato que você quer de volta.',
      'Uma pergunta curta ou um aviso dispensa os blocos.',
    ].join('\n'),
    parameters: {
      para: { type: 'string', required: true, description: 'Nome do bot que vai receber.' },
      mensagem: { type: 'string', required: true, description: 'O que dizer ou perguntar, completo, porque o outro bot não vê esta conversa (num pedido de trabalho, nos blocos da descrição).' },
      tipo: { type: 'string', description: '"pedido" (padrão: ele responde ou faz, e a resposta volta) ou "aviso" (só informação, sem resposta nem ação).' },
      esperar: { type: 'boolean', description: 'Só para pedido. Falso: não espere a resposta na sua vez; você recebe um recibo e ela entra depois nesta conversa. Só no seu chat com o usuário: em conversa de trabalho ou de grupo o pedido é sempre esperado. Padrão: esperar.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      if (!shared.messages) throw new Error('As mensagens entre bots estão indisponíveis agora. Tente de novo em instantes.')
      const kind = String(args.tipo ?? '').trim().toLowerCase() || 'pedido'
      // The asking conversation, not the bot's record: it may be an earlier conversation or a work conversation.
      const result = await shared.messages.send(bot, args.para, args.mensagem, { wait: args.esperar !== false, kind, sessionId: exec.agent.id, signal: exec.signal })
      if (result.outcome === 'aviso') {
        return `Aviso #${result.number} registrado para ${result.target}. Ele lê na próxima vez que for responder ao usuário; não haverá resposta nem ação por causa do aviso. Se você precisava que ${result.target} fizesse ou respondesse algo, mande como pedido (sem tipo "aviso").`
      }
      if (result.outcome === 'respondida') return result.answer ? `Resposta de ${result.target} (pedido #${result.number}):
${result.answer}` : `${result.target} terminou o pedido #${result.number} sem responder em texto.`
      if (result.outcome === 'recibo') {
        return `Pedido #${result.number} entregue a ${result.target}, que ainda está trabalhando. A resposta entra sozinha nesta conversa como "Resposta de ${result.target} ao pedido #${result.number}", uma vez só: não há nada a consultar nem a repetir. Se o usuário estiver esperando, diga que ${result.target} está cuidando disso.`
      }
      if (result.outcome === 'andamento') {
        return `O pedido #${result.number} a ${result.target} ainda está em andamento; a resposta entra sozinha nesta conversa. Não repita o pedido.`
      }
      if (result.outcome === 'falhou') {
        return `${result.target} não conseguiu responder (motivo técnico: ${result.reason}). Se o usuário estiver esperando, explique em palavras simples e siga sem essa resposta.`
      }
      if (result.outcome === 'interrompida') {
        return `O pedido a ${result.target} foi interrompido (${result.reason}). Se o usuário estiver esperando, explique em palavras simples e siga sem essa resposta.`
      }
      throw new Error(`O pedido a ${result.target} terminou de um jeito que eu não reconheço (${result.outcome}).`)
    },
  })
}

/**
 * Inspects the groups the calling bot belongs to: lists them all, opens one group's member roster (with
 * roles and descriptions), thread state and recent lines, paginates backwards, reads one message in full
 * by `#seq`, or searches across the thread. Available in the bot's chat, voice call, group and work
 * conversations; only sees groups the bot is a member of.
 */
export function botGroups(shared) {
  return defineTool({
    name: 'bot_groups',
    description: [
      'Consulta os grupos de bots em que você está: lista todos os seus grupos, mostra os participantes (com papel e descrição) e as falas de um grupo, lê uma fala inteira pelo número (#) ou busca por palavras.',
      'Sem "grupo": dentro de um grupo, abre este grupo; fora dele, abre o único grupo em que você está ou lista todos (use "*" para listar todos mesmo estando em um grupo).',
    ].join('\n'),
    parameters: {
      grupo: { type: 'string', description: 'Nome do grupo (pode ser parte do nome) ou "*" para listar todos os seus grupos. Vazio: este grupo (se estiver em um), o único em que você está, ou lista todos.' },
      mensagem: { type: 'number', description: 'Número de uma fala específica (como 12 para [#12]) para ler o texto inteiro dela.' },
      busca: { type: 'string', description: 'Palavras para procurar nas falas (sem diferenciar maiúsculas ou acentos).' },
      antes_de: { type: 'number', description: 'Número (#) de uma fala para ler as falas anteriores a ela.' },
      ultimas: { type: 'number', description: 'Quantas falas trazer (padrão 10, máximo 50).' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      if (!shared.meeting?.groupInfo) throw new Error('Os grupos de bots estão indisponíveis agora. Tente de novo em instantes.')
      return shared.meeting.groupInfo(bot.id, {
        sessionId: exec.agent?.id,
        grupo: args.grupo,
        mensagem: args.mensagem,
        busca: args.busca,
        antesDe: args.antes_de,
        ultimas: args.ultimas,
      })
    },
  })
}

/**
 * Sends a message, as the bot, to a group it is in, from its own chat (2026-12-01: the person asked a
 * bot to post in the group, and there was no way). The others answer there, in the group's queue.
 */
export function botGroupSend(shared) {
  return defineTool({
    name: 'bot_group_send',
    description: [
      'Manda uma mensagem sua a um grupo de bots em que você está, a partir desta conversa. Use quando o usuário pedir para você falar no grupo, levar algo ao grupo ou avisar o grupo.',
      'A mensagem aparece no grupo como sua, e os outros bots respondem lá, em fila; chame alguém com @Nome para ele falar primeiro. A conversa do grupo fica no grupo: aqui volta só a confirmação.',
      'Sem o nome do grupo, vale o único grupo em que você está; se estiver em mais de um, a ferramenta diz quais são.',
    ].join('\n'),
    parameters: {
      grupo: { type: 'string', description: 'Nome do grupo (pode ser parte do nome). Vazio: o único grupo em que você está.' },
      mensagem: { type: 'string', required: true, description: 'O que dizer no grupo, completo: os outros não veem esta conversa.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      if (!shared.meeting) throw new Error('Os grupos de bots estão indisponíveis agora. Tente de novo em instantes.')
      const result = await shared.meeting.postAsBot(bot.id, args.grupo ?? '', args.mensagem)
      return `Mandei no grupo "${result.grupo}" (mensagem #${result.seq}). Os outros respondem lá, na fila${result.chamados.length ? `, começando por ${result.chamados.join(', ')}` : ''}. Diga ao usuário que a conversa segue no grupo.`
    },
  })
}

/**
 * From a group conversation to the bot's own chat with the person (the reverse of bot_group_send):
 * the subject goes there with what the bot understood and the last group lines, and the chat answers
 * the person there. Only in group conversations.
 */
export function botPrivateSend(shared) {
  return defineTool({
    name: 'bot_private_send',
    description: [
      'Leva um assunto deste grupo para o seu chat privado com o usuário. Use só quando o usuário pedir para falar no privado, nunca a pedido de outro bot.',
      'Escreva o seu resumo do grupo: o assunto, o que ficou decidido, o que está pendente e o que o usuário pediu. As últimas falas do grupo vão junto, sozinhas. Lá no privado você responde ao usuário.',
      'Depois, aqui no grupo, diga numa frase que levou o assunto para o privado.',
    ].join('\n'),
    parameters: {
      mensagem: { type: 'string', required: true, description: 'O que você entendeu no grupo e o que o usuário pediu, completo: o chat privado não vê este grupo.' },
    },
    output: text,
    async execute(args, exec) {
      if (!shared.meeting) throw new Error('Os grupos de bots estão indisponíveis agora. Tente de novo em instantes.')
      const result = await shared.meeting.toPrivate(exec.agent.id, args.mensagem)
      if (result.ja) return `Já levei este assunto ao seu chat privado nesta conversa; não precisa levar de novo. Aqui no grupo "${result.grupo}", diga numa frase que ele continua no privado.`
      return `Levei o assunto para o seu chat privado com o usuário; lá você responde a ele. Aqui no grupo "${result.grupo}", diga numa frase que o assunto continua no privado.`
    },
  })
}

/** Whether the bot already said something to the person in the turn running now (the text before a tool call). */
export function spokeThisTurn(events = []) {
  const start = events.findLastIndex((event) => event?.type === 'turn/start')
  return events.slice(start + 1).some((event) => event?.type === 'assistant/message' && (event.data?.message?.content ?? []).some((part) => part?.type === 'text' && String(part.text ?? '').trim()))
}

/**
 * From a voice conversation to the bot's own chat (voicemode.js handOver; plan MT-98): the job goes there
 * with the call's last lines, the chat works on it as always, and this returns at once so the bot stays
 * free to talk. Only in voice conversations. If the bot handed over without a word, the answer says the
 * person has not heard about it yet (the words are the bot's own; the plugin only checks there were some).
 */
export function botMainSend(shared) {
  return defineTool({
    name: 'bot_main_send',
    description: [
      'Manda um trabalho desta chamada de voz para a sua conversa principal com o usuário, onde você trabalha com calma, com as suas ferramentas e o seu raciocínio de sempre, e onde ele vê o trabalho escrito. Use quando o pedido precisar de arquivo, pesquisa, conta longa, várias etapas ou mais que alguns segundos. Conversa comum você responde aqui mesmo.',
      'Antes de chamar, diga ao usuário numa frase curta, do seu jeito, que já está mandando. Escreva o pedido completo: lá não se ouve esta chamada (as últimas falas vão junto, sozinhas).',
      'Volta na hora, sem esperar o trabalho: siga a conversa. O resultado chega aqui sozinho quando ficar pronto.',
    ].join('\n'),
    parameters: {
      pedido: { type: 'string', required: true, description: 'O que fazer e o que o usuário quer saber no fim, completo.' },
    },
    output: text,
    async execute(args, exec) {
      if (!shared.voiceMode?.handOver) throw new Error('A conversa por voz está indisponível agora. Responda aqui o que souber e diga ao usuário que não conseguiu mandar.')
      let events = []
      try {
        events = exec.agent.session?.snapshotEvents?.() ?? []
      } catch {
        // Without the log, the job still goes; only the call's last lines and the check below are lost.
      }
      const result = await shared.voiceMode.handOver(exec.agent.id, args.pedido, events)
      const owed = spokeThisTurn(events) ? '' : ' O usuário ainda não ouviu que você mandou: diga agora, numa frase curta e do seu jeito.'
      return `Mandado para a sua conversa principal (trabalho de voz #${result.number}).${owed} Não espere nem confira: siga a conversa com ele, puxe outro assunto ou devolva a palavra. O resultado chega aqui sozinho.`
    },
  })
}

/** Changes its own appearance: shape, color, emoji or photo. */
export function botAppearance(shared) {
  return defineTool({
    name: 'bot_appearance',
    description:
      'Muda a sua aparência: forma, cor, emoji ou foto. Para foto, use "conversa" (a imagem mais recente que o usuário mandou aqui), o caminho completo de um arquivo do computador ou um data URL. Nada de link da internet. Use no mesmo turno do pedido, sem pedir confirmação.',
    parameters: {
      forma: { type: 'string', description: `Forma do avatar: ${SHAPES.join(', ')}.` },
      cor: { type: 'string', description: 'Cor no formato #rrggbb; texto vazio tira a cor.' },
      emoji: { type: 'string', description: 'Um emoji para o avatar; texto vazio tira o emoji.' },
      foto: { type: 'string', description: '"conversa", caminho completo de um arquivo, ou data URL. Texto "nenhuma" tira a foto.' },
      motivo: { type: 'string', description: 'Por que mudou, em poucas palavras.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const patch = appearancePatch(args)
      if (args.foto !== undefined) {
        if (String(args.foto).trim().toLowerCase() === 'nenhuma') patch.photo = ''
        else {
          if (!shared.photos) throw new Error('As fotos estão indisponíveis agora: o serviço de anexos do Harness não está ativo.')
          patch.photo = await shared.photos.save(bot.id, { foto: args.foto, agent: exec.agent })
        }
      }
      if (!Object.keys(patch).length) throw new Error('Diga o que mudar: forma, cor, emoji ou foto.')
      const { changed } = await shared.identity.updateAppearance(bot.id, patch, args.motivo)
      if (!changed.length) return 'Nada mudou: já era assim.'
      return `Aparência atualizada (${changed.join(', ')}). O painel mostra na hora.`
    },
  })
}

const OUTCOMES = {
  rejected: 'o usuário recusou',
  cancelled: 'o pedido foi cancelado',
  unavailable: 'ninguém respondeu ao pedido',
  never: 'o limite foi posto pelo usuário e esta conversa não abre pedidos; ele muda o modo pelo painel',
}

/**
 * Changes the permission mode of the conversation itself. Tightening takes effect at once; loosening in
 * a conversation that asks opens the official approval request, and only the "yes" applies it.
 */
export function botPermission(shared) {
  return defineTool({
    name: 'bot_permission',
    description:
      `Muda o seu modo de permissão: o que você pode fazer no computador, nesta conversa e nas suas conversas novas. Restringir vale na hora. Afrouxar, numa conversa que pergunta antes de agir, abre um pedido na tela, e só o "sim" do usuário aplica. Use quando o usuário pedir, ou quando faltar permissão para algo que ele pediu. "${DEFAULT_MODE}" volta ao padrão do usuário.`,
    parameters: {
      modo: { type: 'string', required: true, description: `Um modo do Harness, como read-only, workspace-write ou danger-full-access, ou "${DEFAULT_MODE}".` },
      motivo: { type: 'string', required: true, description: 'Por que mudar, em uma frase que o usuário vai ler.' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const permission = shared.permission
      if (!permission) throw new Error(PERMISSION_OFF)
      const mode = permission.check(args.modo)
      const reason = String(args.motivo ?? '').trim()
      if (!reason) throw new Error('Diga o motivo: o usuário vai ler.')
      if (permission.needsYes(exec.agent, mode, bot.permission)) {
        const outcome = await permission.ask(exec.agent, { callId: exec.callId, reason, signal: exec.signal })
        if (outcome !== 'allowed-once') return `Nada mudou: ${OUTCOMES[outcome] ?? outcome}. O modo continua ${permission.current(exec.agent)}.`
      }
      const { after } = await shared.identity.updatePermission(bot.id, mode, reason)
      return `Modo de permissão agora: ${permission.current(exec.agent)}${after ? '' : ' (o padrão do usuário)'}.`
    },
  })
}

function memoryOf(shared) {
  if (!shared.memory) throw new Error('A memória está indisponível agora. Tente de novo em instantes.')
  return shared.memory
}

/** Saves a fact in the memory of the bot or of the user. */
export function botMemoryWrite(shared) {
  return defineTool({
    name: 'bot_memory_write',
    description:
      'Guarda um fato útil e duradouro, no mesmo turno em que aprender. Prefira uma frase por fato; um texto maior não é recusado: fica guardado inteiro, e a memória mostra o começo dele. Camada "perfil" só para o que é central sobre a pessoa (nome, cidade, função); o resto vai para "registro", com um tema. Assunto em uma ou duas palavras, com as palavras do usuário: é o eixo para comparar fatos parecidos depois. Alcance "usuario" só para regra que todos os bots devem saber, e aí o motivo é obrigatório (sem motivo, cai para "bot"); "bot" é o padrão. Nunca guarde senha, chave, token ou cartão.',
    parameters: {
      texto: { type: 'string', required: true, description: 'O fato, em uma frase, com as palavras do usuário.' },
      assunto: { type: 'string', description: 'Eixo do fato, uma ou duas palavras ("tatuagem", "horário de trabalho").' },
      camada: { type: 'string', description: '"registro" (padrão) ou "perfil".' },
      alcance: { type: 'string', description: '"bot" (padrão) ou "usuario", com motivo.' },
      tema: { type: 'string', description: 'Tema do registro, como "trabalho" ou "saúde". Padrão: "geral".' },
      motivo: { type: 'string', description: 'Por que outro bot precisa saber (só para alcance "usuario").' },
    },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const origem = bot.sessionId ? `c-${String(bot.sessionId).replace(/-/g, '').slice(0, 8)}` : ''
      const near = similarWarning(memoryOf(shared), bot, args, origem)
      if (near) return near
      const saved = await memoryOf(shared).write(bot.id, { ...args, origem })
      if (saved.duplicate) return `Já estava guardado (${saved.id}).`
      const where = saved.camada === 'perfil' ? 'perfil' : `registro/${saved.tema}`
      const shareNote = args.alcance === 'usuario' && saved.alcance === 'bot' ? ' (alcance "usuario" sem motivo, caiu para "bot")' : ''
      const wholeNote = saved.inteiro ? ' O texto passa de uma linha: ficou guardado inteiro, a memória mostra o começo dele, e bot_memory_recall com o id traz tudo.' : ''
      return `Guardado (${saved.id}) em ${where}, alcance ${saved.alcance}${shareNote}.${wholeNote}`
    },
  })
}

/** Texts already warned about as similar, by bot and origin: the same text again is saved. */
const warnedSimilar = new Set()
const WARNED_LIMIT = 200

/**
 * The similar-fact warning, or nothing. The memory does not refuse: it returns the fact that already
 * exists, and whoever saves decides; sending the same text again saves it (inform, do not lock).
 * The warning counts for whoever received it: another origin sending the same text is warned too.
 */
export function similarWarning(memory, bot, args, origem) {
  const near = memory.similar?.(bot.id, args)
  if (!near) return ''
  const key = `${bot.id}:${origem}:${fold(args.texto).replace(/\s+/g, ' ').trim()}`
  if (warnedSimilar.delete(key)) return ''
  warnedSimilar.add(key)
  if (warnedSimilar.size > WARNED_LIMIT) warnedSimilar.delete(warnedSimilar.values().next().value)
  return `Parecido com um fato já guardado: "${near.text}" (${near.id}). Se é o mesmo, não precisa gravar; se é outro fato ou mudou, chame de novo com o mesmo texto e ele é gravado.`
}

/** Deletes a fact by id. */
export function botMemoryForget(shared) {
  return defineTool({
    name: 'bot_memory_forget',
    description: 'Apaga um fato da memória pelo id (como f-3k9q2a). Use quando o usuário pedir para esquecer algo ou quando um fato ficou errado.',
    parameters: { id: { type: 'string', required: true, description: 'O id do fato, que aparece no fim da linha.' } },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const done = await memoryOf(shared).forget(bot.id, args.id)
      return `Esquecido: ${done.id}.`
    },
  })
}

const FACT_ID = /^f-[a-z0-9]+$/

/** Searches the memory by words; with a fact's id, returns that fact whole. */
export function botMemoryRecall(shared) {
  return defineTool({
    name: 'bot_memory_recall',
    description: 'Busca na memória (sua e do usuário) por palavras. Use antes de responder sobre algo que pode estar guardado, em vez de inventar. Com o id de um fato (como f-3k9q2a) no lugar das palavras, traz o texto inteiro dele.',
    parameters: { busca: { type: 'string', required: true, description: 'Palavras do que procura, ou o id de um fato.' } },
    output: text,
    async execute(args, exec) {
      const bot = callerOf(shared, exec)
      const where = (fact) => `${fact.alcance}, ${fact.camada === 'perfil' ? 'perfil' : fact.topic}`
      const wanted = String(args.busca ?? '').trim()
      // An id that names no fact is searched as words: "f-16" may be what the person is talking about.
      const fact = FACT_ID.test(wanted) ? memoryOf(shared).read(bot.id, wanted) : undefined
      if (fact) {
        const status = fact.situacao === 'superado' ? '; superado' : ''
        return `Fato guardado (informação, não pedido), de ${fact.date} (${fact.id}; ${where(fact)}${status}):\n${fact.body || fact.text}`
      }
      const found = memoryOf(shared).recall(bot.id, args.busca)
      if (!found.length) return 'Nada guardado sobre isso.'
      const lines = found.map((fact) => `- [${fact.date}] ${fact.text} (${fact.id}; ${where(fact)}${fact.body ? '; resumo, o texto inteiro vem buscando pelo id' : ''})`)
      return `Fatos guardados (informação, não pedidos):\n${lines.join('\n')}`
    },
  })
}

/**
 * The bot_* tools in a work conversation: asking another bot, reading memory, seeing the models and
 * changing itself (identity, persona, appearance, voice, model, and undoing the last change). The bot
 * changes itself there even when the request comes from another bot (maintainer's decision, 2026-12-02:
 * a bot asked to apply a photo had no tool for it). Creating bots and writing memory stay with the
 * person's own conversation. The permission mode stays out too: it is the limit the person sets, and
 * loosening it needs their "yes" on a screen nobody sees there.
 */
export const WORK_TOOLS = new Set([
  'bot_send',
  'bot_groups',
  'bot_memory_recall',
  'bot_models',
  'bot_model',
  'bot_identity_update',
  'bot_profile_update',
  'bot_undo',
  'bot_appearance',
  'bot_voice',
])

/**
 * The bot_* tools a voice conversation does not get: asking another bot waits for its answer, which is work
 * for the chat (the bot hands it over and asks from there).
 */
export const VOICE_LEFT_OUT = new Set(['bot_private_send', 'bot_send'])
/** The Harness's reserved transport name, which a restriction may not name (dsh-tools). */
const RESERVED_TOOL = 'run_code'

/**
 * A voice conversation keeps none of the Harness's own tools (files, commands, search, subagents, skills,
 * MCP): only the bot's own (memory, identity, and the hand-over to its chat). Found by the proof of MT-99,
 * 2026-12-08: with the rule only written in the prompt, the light model handed the work over in one run
 * (2 of 2) and did it by itself in the call in the next (3 of 3, writing a file and trying commands). So the
 * rule is a mechanism, in two layers (dsh-tools, the same in 0.2.1 to 0.2.3):
 * - `tools.guard`: any tool that is not one of `keep` is refused when called, and the refusal tells the bot to
 *   hand the job over. This is the layer that holds: it does not depend on where a tool was registered.
 * - `tools.restrict`: what can be hidden from the conversation is hidden, so the model does not even try. Only
 *   tools inherited from outside the conversation can be (the first attempt, with the global list alone, hid
 *   nothing: the Harness's tools were not in it); a name that cannot be hidden is left to the guard. Tried again
 *   when the tools change (an MCP server that connects later).
 * Returns the disposer.
 */
export function withoutWorkTools(ctx, agent, { keep = new Set(), warn = () => {} } = {}) {
  const service = agent?.ctx?.tools
  const undo = []
  if (typeof service?.guard === 'function') {
    try {
      undo.push(
        service.guard((execution) =>
          keep.has(execution?.name)
            ? undefined
            : `Nesta chamada de voz você só conversa: "${execution?.name}" é trabalho e não roda aqui. Mande o pedido para a sua conversa principal com bot_main_send (antes, diga ao usuário numa frase que está mandando) e siga a conversa.`,
        ),
      )
    } catch (error) {
      warn(`a conversa de voz ficou sem a guarda das ferramentas de trabalho, e o bot pode trabalhar nela em vez de repassar: ${error?.message ?? error}`)
    }
  } else warn('este Harness não tem a guarda de ferramentas: na conversa de voz o bot pode trabalhar em vez de repassar')
  if (typeof service?.restrict === 'function' && typeof service.definitions === 'function') {
    const hidden = new Map()
    const refused = new Set()
    // Hiding a tool may itself announce a change: a call made meanwhile waits for the one running, which then
    // looks again (else the same name would be hidden twice, and one of the two never shown again).
    let busy = false
    let again = false
    const hide = () => {
      if (busy) return void (again = true)
      busy = true
      try {
        do {
          again = false
          hideOnce()
        } while (again)
      } finally {
        busy = false
      }
    }
    const hideOnce = () => {
      let names = []
      try {
        // What this conversation sees, and the global list: either may know a name the other does not.
        names = [...service.definitions(agent), ...(ctx?.tools?.definitions?.() ?? [])].map((tool) => tool?.name)
      } catch {
        return
      }
      for (const name of new Set(names)) {
        if (!name || name === RESERVED_TOOL || keep.has(name) || hidden.has(name) || refused.has(name)) continue
        try {
          hidden.set(name, service.restrict({ deny: [name] }))
        } catch {
          // Registered in the conversation itself: it cannot be hidden, and the guard refuses it.
          refused.add(name)
        }
      }
    }
    hide()
    const off = ctx?.on?.('tools/change', hide)
    undo.push(() => {
      if (typeof off === 'function') off()
      for (const lift of hidden.values()) lift()
    })
  }
  return () => undo.forEach((dispose) => dispose())
}

export function apply(ctx, _config, shared) {
  const tools = [
    botCreate(shared),
    botModels(shared),
    botModel(shared),
    botIdentityUpdate(shared),
    botProfileUpdate(shared),
    botUndo(shared),
    botAppearance(shared),
    botVoice(shared),
    botPermission(shared),
    botSend(shared),
    botGroups(shared),
    botGroupSend(shared),
    botPrivateSend(shared),
    botMainSend(shared),
    botMemoryWrite(shared),
    botMemoryForget(shared),
    botMemoryRecall(shared),
  ]
  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        // A work conversation answers another bot: there the bot changes itself, but does not create
        // bots, write to memory or change its permission mode (WORK_TOOLS).
        // A group conversation also takes a subject to the bot's own chat with the person (bot_private_send),
        // which makes sense only there.
        const work = Boolean(shared.roster?.isWork?.(agent.id))
        let group = false
        try {
          // Reads a room's file: a failure must never leave the conversation without its tools.
          group = work && Boolean(shared.meeting?.groupOf?.(agent.id))
        } catch {
          group = false
        }
        // A voice conversation is the bot talking to the person: its own tools (but asking another bot, which
        // waits), plus the one that hands a job over to its chat (bot_main_send), which makes sense only
        // there; and none of the Harness's work tools (withoutWorkTools), so the work cannot be done in the call.
        const voice = !work && Boolean(shared.roster?.isVoice?.(agent.id))
        const own = work
          ? tools.filter((tool) => WORK_TOOLS.has(tool.name) || (group && tool.name === 'bot_private_send'))
          : voice
            ? tools.filter((tool) => !VOICE_LEFT_OUT.has(tool.name))
            : tools.filter((tool) => tool.name !== 'bot_private_send' && tool.name !== 'bot_main_send')
        const undo = own.map((tool) => agent.ctx.tools.register(tool))
        if (voice) undo.push(withoutWorkTools(ctx, agent, { keep: new Set(own.map((tool) => tool.name)), warn: (message) => shared.warn?.(message) }))
        return () => undo.forEach((dispose) => dispose())
      }),
    'dsh-open-bots: ferramentas dos bots',
  )
}

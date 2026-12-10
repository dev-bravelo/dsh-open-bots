// Client part of dsh-open-bots (the screen). The Harness finds it through the dsh.client field and the
// ./client export in package.json, and loads it as a plain script, not as an ES module: the file
// registers itself with the screen loader (window.__ModuleLoader__), in the same format as the
// official packages. react arrives through the factory's require (and react-dom, optional, for the
// media viewer's portal). Of the Harness component packages, which change without notice, only the
// chat's Markdown renderer is used, for the group bubbles, optional and guarded: missing or failing, the
// bubbles fall back to plain text. Colors come from the theme's --dsw-alias-* tokens.
//
// What the screen has:
// - the "Bots" panel: an icon in the sidebar list (sidebar.panellist) and the page in the main slot,
//   with the leader highlighted, the list of the others with the start of their last message, the
//   live state of each one and each bot's settings;
// - the bots column in place of the Harness conversation list (sidebar.workspaces; docs/bots-only.md);
// - the bot's photo next to the title of its conversation (conversation.session.header.actions);
// - in every conversation, the media strip at the end of each turn: the local images (a gallery and a
//   large view) and videos (one-click player) the turn mentioned or produced, with the official file
//   menu on right click (docs/media.md);
//
// The data comes from the /api/open-bots/bots route, which waits for the next change (up to 25 s) and
// is requested again right after. The last list is kept in the browser, so the panel opens instantly.
window.__ModuleLoader__.load({
  id: 'dsh-open-bots',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const PANEL_ID = 'dsh-open-bots'
    const CACHE_KEY = 'dsh-open-bots:lista'
    const LAST_KEY = 'dsh-open-bots:ultimo'
    const WAIT_MS = 25000
    const PHOTO_SOURCE_MAX = 20 * 1024 * 1024
    /** The model catalog is valid for one minute: a new key shows up without reloading the screen. */
    const MODELS_TTL_MS = 60000
    const PERMISSION_LABELS = { 'read-only': 'Só leitura', 'workspace-write': 'Escrita na pasta', 'danger-full-access': 'Acesso total' }
    const MODULE_LABELS = {
      roster: 'cadastro',
      model: 'modelo por bot',
      prompt: 'persona',
      memory: 'memória',
      tools: 'ferramentas dos bots',
      messages: 'mensagens entre bots',
      meeting: 'grupos de bots',
      permission: 'permissão por bot',
      appearance: 'fotos',
      preview: 'última mensagem',
      failures: 'erros para os bots',
      voice: 'voz',
      speech: 'fala dos bots',
      voiceMode: 'conversa por voz',
      api: 'canal da tela',
    }
    /** Parts that only work when the user turns on a Harness feature: waiting is not a problem. */
    const OPTIONAL_MODULES = new Set(['voice'])

    /** Address of a Host route relative to the page: works in the browser and in the app (dsh-app://app/). */
    const apiUrl = (path) => new URL(path.replace(/^\//, ''), document.baseURI).href
    /** The JSON body of a Host response; without JSON, the error says the plugin did not answer. */
    async function readJson(response) {
      try {
        return await response.json()
      } catch {
        throw new Error(`O plugin não respondeu (HTTP ${response.status}).`)
      }
    }
    const permissionLabel = (mode) => PERMISSION_LABELS[mode] ?? mode
    const modelKey = (selection) => (selection ? `${selection.provider}/${selection.model}` : '')

    /** Dark or light text over the color chosen for the avatar, by contrast. */
    function inkFor(hex) {
      const match = /^#([0-9a-f]{6})$/i.exec(hex ?? '')
      if (!match) return undefined
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(match[1].slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#0f1115' : '#ffffff'
    }

    /** First letter of the name, whole even when it is a composed character. */
    const initialOf = (name) => (Array.from((name ?? '').trim())[0] ?? '?').toUpperCase()

    function readCache() {
      try {
        const saved = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null')
        return saved && Array.isArray(saved.bots) ? saved : undefined
      } catch {
        return undefined
      }
    }
    function readLast() {
      try {
        return localStorage.getItem(LAST_KEY) ?? ''
      } catch {
        return ''
      }
    }
    function writeLast(id) {
      try {
        localStorage.setItem(LAST_KEY, id)
      } catch {}
    }
    function writeCache(state) {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ bots: state.bots, permissionModes: state.permissionModes, speaks: state.speaks }))
      } catch {}
    }

    /**
     * Screen state: the latest list from the Host, the connection and the model catalog. The list arrives
     * through the response that waits for a change; an old response never overwrites a newer one, because
     * only one request runs at a time.
     */
    function createStore(fetchImpl = (...args) => fetch(...args)) {
      const cached = readCache()
      let state = {
        rev: '',
        bots: cached?.bots ?? null,
        permissionModes: cached?.permissionModes ?? [],
        /** There is a voice for "Ouvir" (a speaking service, with a key). */
        speaks: cached?.speaks === true,
        modules: [],
        notices: [],
        /** Requests between bots, running and lately ended (messages.js board). */
        requests: [],
        records: [],
        /** Rooms of bots, for the column (meeting.js). */
        rooms: [],
        /** Notices born in the screen itself, such as a rejected name. */
        localNotices: [],
        online: true,
        loaded: Boolean(cached),
        fresh: false,
      }
      const listeners = new Set()
      const set = (patch) => {
        state = { ...state, ...patch }
        for (const listener of [...listeners]) listener()
      }
      let models
      let modelsAt = 0

      const store = {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => state,
        botBySession: (sessionId) => (state.bots ?? []).find((bot) => bot.sessionId === sessionId),
        /** The bot that owns a conversation, including one of its old conversations (a work conversation is shown by ExchangeChip). */
        botForSession: (sessionId) => (state.bots ?? []).find((bot) => bot.sessionId === sessionId || bot.previousSessions?.includes(sessionId)),
        /** The voices a bot can use, with the current one (the first query already gives a voice to a bot without one). */
        async voices(botId) {
          const response = await fetchImpl(apiUrl(`api/open-bots/voices?bot=${encodeURIComponent(botId)}`), { cache: 'no-store' })
          const body = await readJson(response)
          if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
          return body
        },
        /** Requests the list non-stop until the signal aborts. With no connection, waits longer each time, up to 15 s. */
        async run(signal) {
          let failures = 0
          while (!signal.aborted) {
            try {
              const query = state.rev ? `?since=${encodeURIComponent(state.rev)}&wait=${WAIT_MS}` : ''
              const response = await fetchImpl(apiUrl(`api/open-bots/bots${query}`), { signal, cache: 'no-store' })
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              const body = await response.json()
              failures = 0
              // Came back on timeout, no change: nothing to redraw or rewrite.
              if (body.rev && body.rev === state.rev && state.online) continue
              set({
                rev: body.rev ?? '',
                bots: body.bots,
                permissionModes: body.permissionModes ?? [],
                speaks: body.speaks === true,
                modules: body.modules ?? [],
                notices: body.notices ?? [],
                requests: Array.isArray(body.requests) ? body.requests : [],
                records: Array.isArray(body.records) ? body.records : [],
                rooms: Array.isArray(body.rooms) ? body.rooms : [],
                online: true,
                loaded: true,
                fresh: true,
              })
              if (body.bots) writeCache(state)
            } catch (error) {
              if (signal.aborted) return
              failures += 1
              if (state.online) set({ online: false })
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, Math.min(1000 * 2 ** (failures - 1), 15000))
                signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
              })
            }
          }
        },
        /** An action on the roster; the new list arrives through the response that waits for a change. */
        async act(action, fields) {
          const response = await fetchImpl(apiUrl('api/open-bots/action'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...fields }),
          })
          const body = await readJson(response)
          if (!body.ok) throw new Error(body.error ?? 'A ação falhou.')
          return body.value
        },
        /** A notice from the screen itself, alongside the plugin's notices (the last 5). */
        notify(message) {
          set({ localNotices: [...state.localNotices, { at: new Date().toISOString(), message }].slice(-5) })
        },
        /** The model catalog, kept for one minute. */
        models() {
          if (!models || Date.now() - modelsAt > MODELS_TTL_MS) {
            modelsAt = Date.now()
            models = fetchImpl(apiUrl('api/open-bots/models'), { cache: 'no-store' })
              .then(async (response) => {
                const body = await response.json()
                if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
                return body
              })
              .catch((error) => {
                models = undefined
                throw error
              })
          }
          return models
        },
      }
      return store
    }

    let React
    let h
    /** react-dom, when the screen gives it: the large media view opens over everything. */
    let ReactDOM
    /** The chat's Markdown renderer, when the screen lends it (group bubbles). */
    let MarkdownText
    /** Its fixed chrome labels: one object for the whole session, as the renderer caches by identity. */
    const MD_LABELS = { code: { copyLabel: 'Copiar', copiedLabel: 'Copiado', toolbarLabels: { codeLabel: 'Código', wrapLabel: 'Quebrar linhas', unwrapLabel: 'Não quebrar linhas' } }, footnotes: 'Notas' }

    /**
     * A group message as the chat shows it: Markdown (bold, lists, tables, links, code; raw HTML never
     * renders), with the "@Name" of members in bold. Without the renderer, or if it fails, the plain text
     * with the colored mentions, as before.
     */
    function RoomText({ text, members, plain = false }) {
      const simple = h('div', { className: 'dob-room-text' }, withMentions(text, members))
      // The person's own messages stay as typed, as in the chat: line breaks, Windows paths and a "#" or
      // "1." at the start of a line show as written (review, 2026-12-02).
      if (plain || !MarkdownText) return simple
      let source
      try {
        source = boldMentions(text, members)
      } catch {
        source = String(text)
      }
      return h(MarkdownGuard, { fallback: simple }, h('div', { className: 'dob-room-text dob-room-md' }, h(MarkdownText, { text: source, labels: MD_LABELS, variant: 'compact' })))
    }

    /**
     * "@Name" of members (and "@todos") in bold, unless already marked, escaped ("\@") or inside a word.
     * Pieces that show text as it is or point somewhere are left untouched: fenced code (``` or ~~~,
     * any length), inline code (any number of backticks), web addresses (http(s):// or www.), link
     * destinations (with or without a title) and reference definitions. Accepted limits: indented code
     * blocks are not detected, and a fence in the middle of a line counts as one, so the mentions after
     * it stay plain (the safe side: nothing is broken).
     */
    function boldMentions(text, members) {
      const names = members.map((bot) => bot.name).filter(Boolean).concat(['todos']).sort((a, b) => b.length - a.length)
      const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      const kept = '(([`~]{3,})[\\s\\S]*?(?:\\2|$)|(`+)[\\s\\S]*?\\3|https?:\\/\\/\\S+|www\\.\\S+|\\]\\([^)]*\\)|\\[[^\\]\\n]+\\]:[ \\t]*\\S+)'
      const pattern = new RegExp(`${kept}|(?<![*\\p{L}\\p{N}/\\\\])@(?:${escaped.join('|')})(?![\\p{L}\\p{N}*])`, 'giu')
      return String(text).replace(pattern, (match, piece) => (piece ? match : `**${match}**`))
    }

    /**
     * A reply preview on one line. A bot's text loses only its Markdown marks: paired **, __, ~~ and
     * backticks, a heading or quote mark at the start of a line, and the pipes of table rows; a "#9",
     * "snake_case" or "a > b" in the middle stays. The person's own text stays as typed (`plain`).
     */
    function previewText(text, plain = false) {
      let value = String(text)
      if (!plain) {
        value = value
          .replace(/^[ \t]{0,3}(?:#{1,6}(?=[ \t])|>+)[ \t]*/gm, '')
          .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_row, cells) => cells.replace(/\|/g, ' '))
          .replace(/\*\*|__|~~|`+/g, '')
      }
      return value.replace(/\s+/g, ' ').trim()
    }

    /** The text of one group bubble: the person's own message as typed, a bot's in Markdown. */
    const bubbleText = (message, members) => h(RoomText, { text: message.texto, members, plain: message.de === 'usuario' })

    /** Shows the fallback when the renderer throws, instead of taking down the group page. */
    let MarkdownGuard
    const makeGuard = () =>
      class extends React.Component {
        constructor(props) {
          super(props)
          this.state = { failed: false }
        }
        static getDerivedStateFromError() {
          return { failed: true }
        }
        render() {
          return this.state.failed ? this.props.fallback : this.props.children
        }
      }

    const CSS = `
.dob-page{container-type:inline-size;box-sizing:border-box;height:100%;overflow:auto;color:var(--dsw-alias-label-primary);font-size:14px}
.dob-inner{padding:30px 48px 48px}
.dob-head{display:flex;align-items:center;gap:12px;margin-bottom:20px}
.dob-h1{flex:1;margin:0;font-size:20px;line-height:28px;font-weight:500}
.dob-offline{font-size:12px;color:var(--dsw-alias-state-warn-label)}
.dob-primary,.dob-secondary,.dob-quiet{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.dob-primary{border:0;border-radius:16px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted)}
.dob-primary:hover{background:var(--dsw-alias-button-primary-hover)}
.dob-secondary{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:transparent;color:inherit;padding:0 12px}
.dob-quiet{border:0;border-radius:12px;background:transparent;color:var(--dsw-alias-label-secondary);padding:0 10px}
.dob-primary:disabled,.dob-secondary:disabled,.dob-quiet:disabled{opacity:.45;cursor:default}
.dob-secondary:hover,.dob-quiet:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-page button:disabled,.dob-page select:disabled{opacity:.5;cursor:default}
.dob-page :focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-body{max-width:640px}
.dob-hero{display:flex;flex-direction:column;align-items:center;gap:2px;padding:4px 0 14px}
.dob-hero-open{display:flex;flex-direction:column;align-items:center;gap:6px;max-width:100%;padding:12px 20px 10px;border:0;border-radius:16px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dob-hero-open:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-hero-open.dob-current{background:var(--dsw-alias-interactive-bg-active)}
.dob-hero-face{position:relative;display:inline-grid}
.dob-star{position:absolute;right:-3px;bottom:-3px;display:grid;place-items:center;width:22px;height:22px;box-sizing:border-box;border:2px solid var(--dsw-alias-bg-base);border-radius:50%;background:var(--dsw-alias-state-warn-primary);color:#fff}
.dob-hero-name{max-width:100%;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-hero .dob-meta{max-width:360px;text-align:center}
.dob-hero .dob-quiet{height:28px;font-size:12px}
.dob-hero .dob-settings{align-self:stretch;margin-left:0}
.dob-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.dob-row{display:flex;align-items:center;border-radius:12px}
.dob-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-open{flex:1;min-width:0;display:flex;align-items:center;gap:12px;padding:10px 8px;border:0;border-radius:12px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dob-text{display:flex;flex-direction:column;min-width:0}
.dob-name{font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-title{font-weight:400;color:var(--dsw-alias-label-secondary)}
.dob-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-live{color:var(--dsw-alias-label-secondary)}
.dob-dot{display:inline-block;width:6px;height:6px;margin-right:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);vertical-align:1px;animation:dob-pulse 1.6s ease-in-out infinite}
@keyframes dob-pulse{50%{opacity:.3}}
.dob-fail{color:var(--dsw-alias-label-secondary)}
.dob-dot-fail{background:var(--dsw-alias-state-warn-primary);animation:none}
.dob-row.dob-current{background:var(--dsw-alias-interactive-bg-active)}
.dob-gear{opacity:0;flex:none;display:grid;place-items:center;width:32px;height:32px;margin-right:6px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dob-gear:hover,.dob-gear[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}
.dob-row:hover .dob-gear,.dob-row:focus-within .dob-gear,.dob-gear[aria-expanded="true"]{opacity:1}
@media (hover:none){.dob-gear{opacity:1}}
.dob-new{flex:none;display:grid;place-items:center;width:32px;height:32px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dob-new:hover{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}
.dob-new:disabled{opacity:.45;cursor:default}
.dob-new[data-failed]{color:var(--dsw-alias-state-warn-primary)}
@media (hover:none){.dob-new,.dob-gear{width:40px;height:40px}}
.dob-hero-actions{display:flex;flex-wrap:wrap;justify-content:center;gap:4px}
.dob-card{display:grid;grid-template-columns:96px minmax(0,1fr);gap:14px 16px;align-items:start;padding:16px;border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:12px;background:var(--dsw-alias-settings-card-fill)}
.dob-settings{margin:4px 0 10px 56px}
.dob-form{margin-bottom:16px}
.dob-label{font-size:13px;line-height:32px;color:var(--dsw-alias-label-secondary)}
.dob-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.dob-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dob-select,.dob-input{box-sizing:border-box;height:32px;max-width:100%;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;font:inherit;font-size:13px}
.dob-input{width:100%}
.dob-select{align-self:flex-start;min-width:240px}
.dob-inline .dob-select{min-width:0;flex:1 1 200px}
.dob-inline .dob-select.dob-speed{flex:0 0 auto;width:auto}
textarea.dob-input{height:auto;min-height:64px;padding:8px 10px;resize:vertical}
.dob-persona{display:grid;gap:14px}.dob-persona-part{display:grid;gap:4px}.dob-persona-title{font-weight:600}.dob-persona textarea.dob-input{width:100%;box-sizing:border-box}
.dob-help{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dob-warn{color:var(--dsw-alias-state-warn-label)}
.dob-error{color:var(--dsw-alias-state-error-primary)}
.dob-actions{grid-column:1/-1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}
.dob-status{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-quiet.dob-danger{color:var(--dsw-alias-state-error-primary)}
.dob-danger-solid{display:inline-flex;align-items:center;height:32px;padding:0 14px;border:0;border-radius:12px;background:var(--dsw-alias-state-error-primary);color:#fff;font:inherit;font-size:13px;font-weight:500;cursor:pointer;white-space:nowrap}
.dob-danger-solid:disabled{opacity:.45;cursor:default}
.dob-confirm{grid-column:1/-1;display:flex;flex-direction:column;gap:12px;margin-top:4px;padding:14px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:12px}
.dob-confirm p{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dob-confirm strong{color:var(--dsw-alias-label-primary);font-weight:600}
.dob-confirm-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dob-more{display:flex;flex-direction:column;gap:8px;min-width:0}
.dob-more-toggle{align-self:flex-start;height:28px;padding:0 8px;font-size:12px}
.dob-more-body{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;min-width:0}
.dob-more-modes{display:flex;flex-wrap:wrap;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-interactive-bg-hover);align-self:flex-start;max-width:100%}
.dob-more-mode{height:28px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.dob-more-mode.dob-on{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:0 0 0 1px var(--dsw-alias-border-l1)}
.dob-more-query{flex:1 1 160px;min-width:0}
.dob-more-design{display:flex;flex-direction:column;gap:6px}
.dob-more-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.dob-more-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dob-more-row:first-child{border-top:0}
.dob-more-text{display:flex;flex-direction:column;min-width:0;flex:1 1 160px}
.dob-more-name{display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:13px;font-weight:500;line-height:20px}
.dob-more-about{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dob-more-tag{font-size:11px;font-weight:400;line-height:16px;padding:0 6px;border-radius:6px;border:1px solid currentColor;color:var(--dsw-alias-label-tertiary)}
.dob-more-tag.dob-warn{color:var(--dsw-alias-state-warn-label)}
.dob-more-actions{display:flex;align-items:center;gap:4px;flex:none}
.dob-voice-listen{height:32px}
.dob-flash{margin:0 0 8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dob-flash:empty{margin:0}
.dob-notices{margin:0 0 16px;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-state-warn-tertiary);font-size:13px;line-height:20px}
.dob-notices summary{cursor:pointer;color:var(--dsw-alias-state-warn-label);font-weight:500}
.dob-notices ul{margin:6px 0 0;padding-left:18px}
.dob-empty{padding:48px 0;text-align:center;color:var(--dsw-alias-label-secondary)}
.dob-empty p{margin:0 0 12px}
.dob-skel{display:flex;align-items:center;gap:12px;padding:10px 8px}
.dob-skel i{display:block;border-radius:6px;background:var(--dsw-alias-bg-skeleton)}
.dob-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@container (max-width:560px){.dob-inner{padding:24px 16px}.dob-card{grid-template-columns:minmax(0,1fr);gap:6px}.dob-label{line-height:20px}.dob-settings{margin-left:0}}
@media (prefers-reduced-motion:reduce){.dob-dot{animation:none}}
`

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot)
    }

    function Icon({ size = 16, path }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, path)
    }
    /** Panel icon: a simple robot head, in the stroke of the sidebar icons. */
    function BotsIcon({ size }) {
      return Icon({
        size,
        path: [h('rect', { key: 'r', x: 2.5, y: 5, width: 11, height: 8.5, rx: 2.5 }), h('path', { key: 'p', d: 'M8 5V2.5M6 9h.01M10 9h.01M6 11.5h4' })],
      })
    }
    const SlidersIcon = () =>
      Icon({
        path: [
          h('path', { key: 'p', d: 'M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6' }),
          h('circle', { key: 'a', cx: 10, cy: 4.5, r: 1.5 }),
          h('circle', { key: 'b', cx: 6, cy: 11.5, r: 1.5 }),
        ],
      })
    const StarIcon = () =>
      h('svg', { width: 11, height: 11, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true }, h('path', { d: 'M8 1.5l1.9 4.1 4.5.5-3.3 3.1.9 4.4L8 11.4l-4 2.2.9-4.4L1.6 6.1l4.5-.5z' }))
    const PlusIcon = () => Icon({ size: 14, path: h('path', { d: 'M8 3v10M3 8h10' }) })
    /** Delete group icon: clean trash can in the same 1.3px stroke weight as the rest of the sidebar. */
    const TrashIcon = ({ size = 14 } = {}) =>
      Icon({
        size,
        path: [
          h('path', { key: 't', d: 'M2.75 4.5h10.5M6 4.5V3.25a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1V4.5' }),
          h('path', { key: 'b', d: 'M4.25 4.5l.6 8.25a1.25 1.25 0 0 0 1.25 1.15h3.8a1.25 1.25 0 0 0 1.25-1.15l.6-8.25' }),
        ],
      })
    /** Send arrow icon for the group composer, matching the official chat composer send cue. */
    const SendUpIcon = () =>
      Icon({
        size: 14,
        path: h('path', { d: 'M8 12.5v-9M4.5 7L8 3.5 11.5 7' }),
      })
    /** New conversation: the square with a pencil, the usual "new chat" sign of other apps. */
    const NewChatIcon = () =>
      Icon({
        path: [
          h('path', { key: 'q', d: 'M13.5 8.5v3a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3' }),
          h('path', { key: 'l', d: 'M11.7 2.3a1.27 1.27 0 0 1 1.8 1.8L8.4 9.2l-2.4.6.6-2.4z' }),
        ],
      })

    /** What the new conversation keeps and what it leaves behind: said on the button, so nobody fears losing anything. */
    const freshHint = (bot) =>
      `Começa uma conversa do zero com ${bot.name}. A conversa de agora fica guardada na lista, e ${bot.name} continua com a memória, os arquivos e as rotinas.`

    /**
     * New conversation with the bot: creates and opens it right away, like the "new chat" of other apps.
     * Nothing is lost, so it asks for no confirmation. A failure stays on the button itself and in the
     * plugin's notices.
     */
    function NewChatButton({ bot, store, onCreated, className, label = true }) {
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState('')
      async function start() {
        setBusy(true)
        setFailure('')
        try {
          const fresh = await store.act('newConversation', { id: bot.id })
          if (fresh?.sessionId) onCreated(fresh)
        } catch (error) {
          setFailure(error.message)
          store.notify(`A conversa nova de ${bot.name} não abriu: ${error.message}`)
        } finally {
          setBusy(false)
        }
      }
      const text = busy ? 'Abrindo…' : failure ? 'Tentar de novo' : 'Nova conversa'
      return h(
        'button',
        {
          type: 'button',
          className,
          disabled: busy,
          'aria-busy': busy || undefined,
          'aria-label': `Nova conversa com ${bot.name}`,
          title: failure ? `Não abriu: ${failure}` : freshHint(bot),
          'data-failed': failure ? true : undefined,
          onClick: start,
        },
        h(NewChatIcon),
        label ? h('span', { className: 'dob-new-label' }, text) : null,
      )
    }
    /** The header button lives outside the plugin's screens: its style goes to the page once. */
    const HEAD_CSS = `
.dob-head-new{display:inline-flex;align-items:center;gap:6px;height:28px;margin-left:6px;padding:0 10px;border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:1;white-space:nowrap;cursor:pointer}
.dob-head-new:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-head-new:disabled{opacity:.5;cursor:default}
.dob-head-new[data-failed]{color:var(--dsw-alias-state-warn-primary)}
.dob-head-new:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
@media (max-width:640px){.dob-head-new{width:32px;padding:0;justify-content:center}.dob-head-new .dob-new-label{display:none}}
.dob-folder{position:relative;display:inline-flex;flex:0 1 auto;align-items:center;gap:6px;min-width:44px;height:28px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}
.dob-folder svg{flex:none}
.dob-folder-name{flex:0 1 auto;min-width:0;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-folder[data-empty] .dob-folder-name{color:var(--dsw-alias-label-tertiary)}
.dob-folder:hover,.dob-folder[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-folder:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-folder-caret{display:inline-flex;transform:rotate(90deg);opacity:.7}
@media (max-width:600px){.dob-folder{width:44px;padding:0;justify-content:center}.dob-folder::after{content:"";position:absolute;inset:-8px 0}.dob-folder-name,.dob-folder-caret{display:none}}
.dob-folder-menu{position:fixed;z-index:2147482000;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;width:min(340px,calc(100vw - 16px));max-height:min(420px,calc(100vh - 96px));overflow:auto;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:18px;box-shadow:0 8px 28px rgba(0,0,0,.18)}
.dob-folder-menu h2{margin:0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-tertiary)}
.dob-folder-path{margin:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary)}
.dob-folder-path[data-empty]{color:var(--dsw-alias-label-secondary)}
.dob-folder-note{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-folder-note[role="alert"]{color:var(--dsw-alias-state-error-primary)}
.dob-folder-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.dob-folder-item{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:4px 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.dob-folder-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-folder-item:focus-visible,.dob-folder-typed input:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-folder-item:disabled{opacity:.5;cursor:default}
.dob-folder-item svg{flex:none;color:var(--dsw-alias-label-secondary)}
.dob-folder-item span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-folder-item small{margin-left:auto;min-width:0;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dob-folder-typed{display:flex;gap:6px}
.dob-folder-typed input{flex:1;min-width:0;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:inherit;font:inherit}
.dob-folder-typed button{flex:none;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dob-folder-typed button:disabled{opacity:.5;cursor:default}
@media (pointer:coarse){.dob-folder-item{min-height:44px}.dob-folder-typed input,.dob-folder-typed button{height:44px}}
`

    /** Avatar: the photo, or the shape with color and emoji, or the initial of the name. */
    function Avatar({ bot, size }) {
      // Remembers which address failed: a new photo tries again.
      const [broken, setBroken] = React.useState('')
      const look = bot.appearance ?? {}
      const radius = look.shape === 'quadrado' ? Math.round(size * 0.18) : look.shape === 'arredondado' ? Math.round(size * 0.32) : '50%'
      const base = { flex: 'none', width: size, height: size, borderRadius: radius, overflow: 'hidden', display: 'grid', placeItems: 'center' }
      if (bot.photoUrl && broken !== bot.photoUrl) {
        // The frame crops the photo by shape (clip-path): cropping by the rounded border did not work on the
        // photo in the trial, and clip-path did.
        const clipPath = radius === '50%' ? 'circle(50%)' : `inset(0 round ${radius}px)`
        return h('span', { style: { ...base, clipPath } }, h('img', { src: apiUrl(bot.photoUrl), alt: '', width: size, height: size, style: { display: 'block', width: '100%', height: '100%', objectFit: 'cover' }, onError: () => setBroken(bot.photoUrl) }))
      }
      const background = look.color || 'var(--dsw-alias-interactive-bg-active)'
      const color = inkFor(look.color) ?? 'var(--dsw-alias-label-secondary)'
      const text = look.emoji || initialOf(bot.name)
      return h('span', { 'aria-hidden': true, style: { ...base, background, color, fontSize: Math.round(size * (look.emoji ? 0.55 : 0.42)), fontWeight: 500, lineHeight: 1 } }, text)
    }

    function Notices({ state }) {
      const waiting = state.modules.filter((entry) => entry.state !== 'ativo' && !OPTIONAL_MODULES.has(entry.name))
      // Internal notices stay in the Harness log and go to the bots; only the user's are shown here.
      const notices = [...state.notices.filter((notice) => notice.user).slice(-10), ...state.localNotices].sort((a, b) => (a.at < b.at ? 1 : -1))
      if (!waiting.length && !notices.length) return null
      const lines = [
        ...waiting.map((entry) => {
          const what = MODULE_LABELS[entry.name] ?? entry.name
          return `A parte "${what}" está indisponível agora.`
        }),
        ...notices.map((notice) => notice.message),
      ]
      return h(
        'details',
        { className: 'dob-notices', open: waiting.length > 0 },
        h('summary', null, `Avisos do plugin (${lines.length})`),
        h('ul', null, lines.map((line, i) => h('li', { key: i }, line))),
      )
    }

    function NewBotForm({ store, onDone }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const nameRef = React.useRef(null)
      React.useEffect(() => nameRef.current?.focus(), [])
      async function submit(event) {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        setBusy(true)
        setError('')
        try {
          await store.act('create', { name: data.get('name'), title: data.get('title'), description: data.get('description') })
          onDone()
        } catch (failure) {
          setError(failure.message)
          setBusy(false)
        }
      }
      const field = (label, input) => [h('label', { key: `l${label}`, className: 'dob-label', htmlFor: input.props.id }, label), h('div', { key: `f${label}`, className: 'dob-field' }, input)]
      return h(
        'form',
        { className: 'dob-card dob-form', onSubmit: submit, onKeyDown: (event) => event.key === 'Escape' && onDone(), 'aria-label': 'Novo bot' },
        field('Nome', h('input', { id: 'dob-novo-nome', name: 'name', className: 'dob-input', required: true, maxLength: 60, ref: nameRef, autoComplete: 'off' })),
        field('Título', h('input', { id: 'dob-novo-titulo', name: 'title', className: 'dob-input', maxLength: 80, placeholder: 'como pesquisadora ou revisor de código', autoComplete: 'off' })),
        field('Para que serve', h('textarea', { id: 'dob-novo-descricao', name: 'description', className: 'dob-input', maxLength: 500 })),
        h(
          'div',
          { className: 'dob-actions' },
          h('button', { type: 'submit', className: 'dob-primary', disabled: busy }, busy ? 'Criando…' : 'Criar bot'),
          h('button', { type: 'button', className: 'dob-quiet', onClick: onDone }, 'Cancelar'),
          h('span', { className: `dob-status${error ? ' dob-error' : ''}`, role: 'status' }, error || 'O bot novo se apresenta na conversa dele.'),
        ),
      )
    }

    function BotSettings({ bot, state, store, onClose, onRemoved = () => {} }) {
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState({ text: '', error: false })
      const [catalog, setCatalog] = React.useState({ loading: true })
      const [confirming, setConfirming] = React.useState(false)
      const fileRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      // The confirmation opens with focus on "Cancelar": the safe path is the easiest one.
      React.useEffect(() => {
        if (confirming) cancelRef.current?.focus()
      }, [confirming])
      React.useEffect(() => {
        let live = true
        store.models().then(
          (value) => live && setCatalog({ value }),
          (error) => live && setCatalog({ error: error.message }),
        )
        return () => {
          live = false
        }
      }, [store])

      const leaderWithOthers = bot.leader && (state.bots?.length ?? 0) > 1

      /**
       * Deletes the bot. The result goes to a status line of the panel, which stays in view when the
       * settings disappear; only a conversation that did not leave the list becomes a plugin notice.
       */
      async function removeBot() {
        const result = await store.act('remove', { id: bot.id })
        const archived = result?.archived ?? 0
        const missed = result?.notArchived ?? 0
        onRemoved(`${bot.name} foi apagado. ${archived === 1 ? '1 conversa saiu' : `${archived} conversas saíram`} da lista.`)
        if (missed) store.notify(`${missed === 1 ? '1 conversa' : `${missed} conversas`} de ${bot.name} não ${missed === 1 ? 'pôde' : 'puderam'} sair da lista e ${missed === 1 ? 'ficou' : 'ficaram'} como conversa comum.`)
      }

      async function run(label, task) {
        setBusy(true)
        setMessage({ text: `${label}…`, error: false })
        try {
          await task()
          setMessage({ text: 'Salvo.', error: false })
        } catch (error) {
          setMessage({ text: error.message, error: true })
        } finally {
          setBusy(false)
        }
      }

      function choosePhoto(event) {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (!file) return
        if (file.size > PHOTO_SOURCE_MAX) return setMessage({ text: 'A imagem passa de 20 MB.', error: true })
        run('Guardando a foto', async () => {
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result)
            reader.onerror = () => reject(new Error('Não consegui ler a imagem.'))
            reader.readAsDataURL(file)
          })
          await store.act('setAppearance', { id: bot.id, foto: dataUrl, motivo: 'foto escolhida no painel' })
        })
      }

      const value = catalog.value
      const current = modelKey(bot.model)
      /** The catalog's options, after a first one that says what the empty choice means. */
      function modelOptions(first, chosen) {
        if (!value) return []
        const options = [h('option', { key: '', value: '' }, first)]
        const listed = new Set()
        for (const provider of value.providers) {
          const children = provider.models.map((model) => {
            listed.add(`${provider.id}/${model.id}`)
            return h('option', { key: model.id, value: `${provider.id}/${model.id}` }, model.name === model.id ? model.id : `${model.name} (${model.id})`)
          })
          if (children.length) options.push(h('optgroup', { key: provider.id, label: provider.id }, children))
        }
        if (chosen && !listed.has(chosen)) options.push(h('option', { key: 'fora', value: chosen }, `${chosen} (fora do catálogo)`))
        return options
      }
      const entryOf = (selection) => (value && selection ? value.providers.find((p) => p.id === selection.provider)?.models.find((m) => m.id === selection.model) : undefined)
      const effective = bot.model ?? value?.default
      const images = entryOf(effective)?.images
      const parseKey = (key) => (key ? { provider: key.slice(0, key.indexOf('/')), model: key.slice(key.indexOf('/') + 1) } : null)
      // Changing the model keeps the reasoning level only when the new model offers it: a level it does not offer never goes along.
      const keepEffort = (selection, previous) =>
        selection && previous?.reasoningEffort && entryOf(selection)?.efforts?.includes(previous.reasoningEffort) ? { ...selection, reasoningEffort: previous.reasoningEffort } : selection

      function chooseModel(event) {
        const model = keepEffort(parseKey(event.currentTarget.value), bot.model)
        run('Trocando o modelo', () => store.act('setModel', { id: bot.id, model }))
      }
      /**
       * The reasoning level of a chosen model, next to it, with the levels the catalog says it offers.
       * Not shown for a model that offers none, nor while the choice is the default: a level belongs
       * to a model, and choosing one there would pin the model without saying so.
       */
      function effortField(selection, label) {
        const efforts = entryOf(selection)?.efforts ?? []
        if (!selection || !efforts.length) return null
        const { reasoningEffort, ...plain } = selection
        // A saved level the model no longer offers is shown as it is, so the screen never says "padrão" over another choice.
        const stale = reasoningEffort && !efforts.includes(reasoningEffort) ? reasoningEffort : ''
        const chosen = reasoningEffort ?? ''
        const fallback = entryOf(selection)?.defaultEffort
        return h(
          'select',
          {
            className: 'dob-select dob-speed',
            'aria-label': label,
            value: chosen,
            disabled: busy,
            onChange: (event) => {
              const effort = event.currentTarget.value
              run('Trocando o raciocínio', () => store.act('setModel', { id: bot.id, model: effort ? { ...plain, reasoningEffort: effort } : plain }))
            },
          },
          h('option', { value: '' }, fallback ? `Raciocínio padrão (${fallback})` : 'Raciocínio padrão'),
          efforts.map((effort) => h('option', { key: effort, value: effort }, `Raciocínio ${effort}`)),
          stale ? h('option', { key: 'fora', value: stale }, `Raciocínio ${stale} (este modelo não tem; vale o padrão)`) : null,
        )
      }

      const regionId = `dob-ajustes-${bot.id}`
      return h(
        'div',
        {
          id: regionId,
          role: 'group',
          'aria-label': `Ajustes de ${bot.name}`,
          className: 'dob-card dob-settings',
          onKeyDown: (event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              onClose()
            }
          },
        },
        h('span', { className: 'dob-label' }, 'Foto'),
        h(
          'div',
          { className: 'dob-field' },
          h(
            'div',
            { className: 'dob-inline' },
            h(Avatar, { bot, size: 40 }),
            h('button', { type: 'button', className: 'dob-secondary', disabled: busy, onClick: () => fileRef.current?.click() }, 'Escolher imagem…'),
            bot.appearance?.photo
              ? h('button', { type: 'button', className: 'dob-quiet', disabled: busy, onClick: () => run('Tirando a foto', () => store.act('setAppearance', { id: bot.id, foto: 'nenhuma', motivo: 'foto tirada no painel' })) }, 'Tirar foto')
              : null,
            h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', className: 'dob-hidden', tabIndex: -1, 'aria-hidden': true, onChange: choosePhoto }),
          ),
          h('p', { className: 'dob-help' }, 'PNG, JPEG, WebP ou GIF. O plugin guarda uma miniatura.'),
        ),
        h('label', { className: 'dob-label', htmlFor: `${regionId}-modelo` }, 'Modelo'),
        h(
          'div',
          { className: 'dob-field' },
          catalog.error
            ? h('p', { className: 'dob-help dob-error' }, `Não consegui ler o catálogo: ${catalog.error}`)
            : h(
                'div',
                { className: 'dob-inline' },
                h(
                  'select',
                  { id: `${regionId}-modelo`, className: 'dob-select', value: current, disabled: busy || !value, onChange: chooseModel },
                  value ? modelOptions(`Padrão do usuário (${modelKey(value.default)})`, current) : h('option', { value: current }, 'Carregando modelos…'),
                ),
                effortField(bot.model, `Raciocínio do modelo de ${bot.name}`),
              ),
          images === false
            ? h('p', { className: 'dob-help dob-warn' }, 'Este modelo não lê imagens: uma foto mandada na conversa não chega ao bot. Use "Escolher imagem" aqui.')
            : null,
        ),
        h('label', { className: 'dob-label', htmlFor: `${regionId}-permissao` }, 'Permissão'),
        h(
          'div',
          { className: 'dob-field' },
          h(
            'select',
            {
              id: `${regionId}-permissao`,
              className: 'dob-select',
              value: bot.permission ?? '',
              disabled: busy || !state.permissionModes.length,
              onChange: (event) => {
                const mode = event.currentTarget.value || null
                run('Trocando a permissão', () => store.act('setPermission', { id: bot.id, permission: mode, motivo: 'escolhida no painel' }))
              },
            },
            h('option', { value: '' }, 'Padrão do usuário'),
            state.permissionModes.map((mode) => h('option', { key: mode, value: mode }, permissionLabel(mode))),
            bot.permission && !state.permissionModes.includes(bot.permission) ? h('option', { value: bot.permission }, `${bot.permission} (fora do perfil)`) : null,
          ),
          h('p', { className: 'dob-help' }, 'Limitar vale na hora e nas conversas novas deste bot.'),
        ),
        h('label', { className: 'dob-label', htmlFor: `${regionId}-voz` }, 'Voz'),
        h(VoiceField, { bot, store, regionId, disabled: busy }),
        h('span', { className: 'dob-label' }, 'Persona'),
        h(PersonaField, { bot, store, regionId, disabled: busy }),
        confirming
          ? h(
              'div',
              { className: 'dob-confirm', role: 'group', 'aria-label': `Apagar ${bot.name}` },
              h(
                'p',
                null,
                h('strong', null, `Apagar ${bot.name}?`),
                ` Somem o perfil, a memória própria, as skills, os arquivos e as fotos de ${bot.name}. Todas as conversas dele, inclusive as que começaram fora do painel, são arquivadas: saem da tela, mas continuam guardadas. A memória sobre você, que os outros bots leem, fica. Não dá para desfazer.`,
              ),
              h(
                'div',
                { className: 'dob-confirm-actions' },
                h('button', { type: 'button', className: 'dob-danger-solid', disabled: busy, onClick: () => run('Apagando', () => removeBot()) }, busy ? 'Apagando…' : 'Apagar de vez'),
                h('button', { type: 'button', ref: cancelRef, className: 'dob-secondary', disabled: busy, onClick: () => setConfirming(false) }, 'Cancelar'),
                h('span', { className: `dob-status${message.error ? ' dob-error' : ''}`, role: 'status' }, message.text),
              ),
            )
          : h(
              'div',
              { className: 'dob-actions' },
              bot.leader ? null : h('button', { type: 'button', className: 'dob-secondary', disabled: busy, onClick: () => run('Trocando o líder', () => store.act('setLeader', { id: bot.id })) }, 'Tornar líder'),
              // The leader only leaves when another bot takes over; if it is the only one, it can leave.
              h(
                'button',
                {
                  type: 'button',
                  className: 'dob-quiet dob-danger',
                  disabled: busy || leaderWithOthers,
                  title: leaderWithOthers ? 'Torne outro bot líder antes de apagar este.' : undefined,
                  onClick: () => (setMessage({ text: '', error: false }), setConfirming(true)),
                },
                'Apagar bot',
              ),
              h('span', { className: `dob-status${message.error ? ' dob-error' : ''}`, role: 'status' }, leaderWithOthers && !message.text ? 'Para apagar o líder, torne outro bot líder antes.' : message.text),
            ),
      )
    }

    /** How long an answered request stays as a bot's second line, unless it says something newer. */
    const EXCHANGE_RECENT_MS = 24 * 60 * 60_000

    /** The group where the bot is in a turn now (its group conversation running), if any. */
    function groupWorkOf(bot, state) {
      return (state.rooms ?? []).find((room) => (room.pensando ?? []).includes(bot.id))
    }

    /**
     * What a bot is doing with the other bots: answering one (live), waiting for one (live), working in a
     * group (live), or, lately, having answered one, so the person sees that bots talked.
     */
    function activityOf(bot, state, now = Date.now()) {
      const requests = state.requests ?? []
      const nameOf = (id) => (state.bots ?? []).find((other) => other.id === id)?.name ?? 'outro bot'
      const running = requests.filter((request) => request.estado === 'andamento')
      // Since when it runs, so a request that is stuck shows (2026-12-02). A fixed time, with the day
      // when it is not today's: this list draws again only when something changes, and "12 minutes
      // ago" would freeze exactly on a stuck request (review, 2026-12-02).
      const since = (request) => {
        const at = new Date(request.inicio)
        if (Number.isNaN(at.getTime())) return ''
        const clock = at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
        const sameDay = at.toDateString() === new Date(now).toDateString()
        return ` · desde ${sameDay ? clock : `${at.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${clock}`}`
      }
      const answering = running.find((request) => request.para === bot.id)
      if (answering) return { live: true, text: `Respondendo a ${nameOf(answering.de)}…${since(answering)}` }
      const waiting = running.find((request) => request.de === bot.id)
      if (waiting) return { live: true, text: `Esperando ${nameOf(waiting.para)}…${since(waiting)}` }
      // Working in a group, in its group conversation (2026-12-01: in the Grok the bot shows as working
      // wherever the work is; here the column looked at its own chat only).
      const room = groupWorkOf(bot, state)
      if (room) return { live: true, text: `Trabalhando no grupo ${room.nome}…` }
      const answered = requests.filter((request) => request.para === bot.id && request.fim).at(-1)
      if (!answered) return null
      const at = Date.parse(answered.fim)
      if (!(now - at < EXCHANGE_RECENT_MS) || (bot.lastMessage?.at && Date.parse(bot.lastMessage.at) > at)) return null
      const verb = answered.estado === 'respondida' ? 'Respondeu a' : 'Não conseguiu responder a'
      return { live: false, text: `↩ ${verb} ${nameOf(answered.de)}${answered.estado === 'respondida' && answered.resposta ? `: ${answered.resposta.replace(/\s+/g, ' ')}` : ''}` }
    }

    /** Second line of a bot: working, talking to another bot, the start of the last message, or the model and the permission. */
    function metaOf(bot, running, activity) {
      if (running) return h('span', { className: 'dob-live' }, h('span', { className: 'dob-dot', 'aria-hidden': true }), 'Trabalhando…')
      if (activity?.live) return h('span', { className: 'dob-live' }, h('span', { className: 'dob-dot', 'aria-hidden': true }), activity.text)
      // The failure is explained by the bot or the leader; here there is only a signal, with the reason in the title.
      if (bot.failure) return h('span', { className: 'dob-fail', title: bot.failure.reason }, h('span', { className: 'dob-dot dob-dot-fail', 'aria-hidden': true }), 'Não respondeu agora')
      if (activity) return activity.text
      if (bot.lastMessage?.text) return bot.lastMessage.text
      return [bot.sessionId ? null : 'Sem conversa ainda', bot.model ? bot.model.model : 'Modelo padrão', bot.permission ? permissionLabel(bot.permission) : null].filter(Boolean).join(' · ')
    }
    const settingsLabel = (bot) => `Ajustes de ${bot.name}`
    /** How long a short confirmation stays at the top of the panel. */
    const FLASH_MS = 8000

    /** The leader highlighted at the top: big photo with the badge, name, title and last message. */
    function LeaderHero({ bot, running, activity, current, expanded, onToggle, onOpen, newChat, children }) {
      const toggleRef = React.useRef(null)
      return h(
        'section',
        { className: 'dob-hero', 'aria-label': 'Bot líder' },
        h(
          'button',
          { type: 'button', className: `dob-hero-open${current ? ' dob-current' : ''}`, disabled: !bot.sessionId, onClick: onOpen, title: bot.description || undefined },
          h('span', { className: 'dob-hero-face' }, h(Avatar, { bot, size: 64 }), h('span', { className: 'dob-star', title: 'Líder' }, h(StarIcon))),
          h('span', { className: 'dob-hero-name' }, bot.name, bot.title ? h('span', { className: 'dob-title' }, ` · ${bot.title}`) : null, h('span', { className: 'dob-hidden' }, ', líder')),
          h('span', { className: 'dob-meta' }, metaOf(bot, running, activity)),
        ),
        h(
          'div',
          { className: 'dob-hero-actions' },
          newChat('texto'),
          h(
            'button',
            { type: 'button', ref: toggleRef, className: 'dob-quiet', 'aria-expanded': expanded, 'aria-controls': `dob-ajustes-${bot.id}`, 'aria-label': settingsLabel(bot), onClick: onToggle },
            h(SlidersIcon),
            'Ajustes',
          ),
        ),
        expanded ? children(() => (onToggle(), toggleRef.current?.focus())) : null,
      )
    }

    function BotRow({ bot, running, activity, current, expanded, onToggle, onOpen, newChat, children }) {
      const gearRef = React.useRef(null)
      return h(
        'li',
        null,
        h(
          'div',
          { className: `dob-row${current ? ' dob-current' : ''}` },
          h(
            'button',
            { type: 'button', className: 'dob-open', disabled: !bot.sessionId, onClick: onOpen, title: bot.description || undefined },
            h(Avatar, { bot, size: 36 }),
            h(
              'span',
              { className: 'dob-text' },
              h('span', { className: 'dob-name' }, bot.name, bot.title ? h('span', { className: 'dob-title' }, ` · ${bot.title}`) : null),
              h('span', { className: 'dob-meta' }, metaOf(bot, running, activity)),
            ),
          ),
          newChat('icone'),
          h(
            'button',
            {
              type: 'button',
              ref: gearRef,
              className: 'dob-gear',
              'aria-expanded': expanded,
              'aria-controls': `dob-ajustes-${bot.id}`,
              'aria-label': settingsLabel(bot),
              title: 'Ajustes',
              onClick: onToggle,
            },
            h(SlidersIcon),
          ),
        ),
        expanded ? children(() => (onToggle(), gearRef.current?.focus())) : null,
      )
    }

    function BotsPage({ store, openSession, useSessions, useSessionStatus }) {
      const state = useStore(store)
      const statuses = useSessionStatus ? useSessionStatus((s) => s) : undefined
      const byId = useSessions ? useSessions((s) => s.byId) : undefined
      const [expanded, setExpanded] = React.useState(null)
      const [creating, setCreating] = React.useState(false)
      /** A short confirmation (such as "foi apagado", "deleted"), which disappears by itself. */
      const [flash, setFlash] = React.useState('')
      React.useEffect(() => {
        if (!flash) return undefined
        const timer = setTimeout(() => setFlash(''), FLASH_MS)
        return () => clearTimeout(timer)
      }, [flash])
      const [last, setLast] = React.useState(readLast)
      const open = (bot) => {
        if (!bot.sessionId) return
        writeLast(bot.id)
        setLast(bot.id)
        openSession(bot.sessionId)
      }
      const running = (sessionId) => Boolean(sessionId && (statuses?.get?.(sessionId)?.running ?? byId?.[sessionId]?.running))
      // Leader first; the others in creation order, as the roster keeps them.
      const bots = state.bots ? [...state.bots].sort((a, b) => Number(!!b.leader) - Number(!!a.leader)) : null

      let body
      if (!bots && !state.loaded) {
        body = h('div', { 'aria-busy': true, 'aria-label': 'Carregando os bots' }, [0, 1, 2].map((i) => h('div', { key: i, className: 'dob-skel' }, h('i', { style: { width: 36, height: 36, borderRadius: '50%' } }), h('i', { style: { width: 160 + i * 40, height: 12 } }))))
      } else if (!bots) {
        body = h('div', { className: 'dob-empty' }, h('p', null, 'O cadastro de bots está indisponível agora. Veja os avisos acima.'))
      } else if (!bots.length) {
        body = h('div', { className: 'dob-empty' }, h('p', null, 'Nenhum bot ainda.'), creating ? null : h('button', { type: 'button', className: 'dob-secondary', onClick: () => setCreating(true) }, 'Criar bot'))
      } else {
        const props = (bot) => ({
          key: bot.id,
          bot,
          running: running(bot.sessionId),
          activity: activityOf(bot, state),
          current: last === bot.id,
          expanded: expanded === bot.id,
          onToggle: () => setExpanded((shown) => (shown === bot.id ? null : bot.id)),
          onOpen: () => open(bot),
          // Always in view, next to the bot: starting from scratch is not hidden in the settings.
          newChat: (form) => h(NewChatButton, { bot, store, label: form === 'texto', className: form === 'texto' ? 'dob-quiet' : 'dob-new', onCreated: open }),
        })
        const settings = (bot) => (close) => h(BotSettings, { bot, state, store, onClose: close, onRemoved: setFlash })
        const leader = bots.find((bot) => bot.leader)
        const others = bots.filter((bot) => bot !== leader)
        body = [
          leader ? h(LeaderHero, props(leader), settings(leader)) : null,
          others.length ? h('ul', { key: 'lista', className: 'dob-list', 'aria-label': 'Outros bots' }, others.map((bot) => h(BotRow, props(bot), settings(bot)))) : null,
        ]
      }

      return h(
        'div',
        { className: 'dob-page' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'dob-inner' },
          h(
            'div',
            { className: 'dob-head' },
            h('h1', { className: 'dob-h1' }, 'Bots'),
            state.online ? null : h('span', { className: 'dob-offline', role: 'status' }, 'Sem conexão com o plugin. Tentando de novo…'),
            state.bots ? h('button', { type: 'button', className: 'dob-primary', onClick: () => setCreating(true), disabled: creating }, h(PlusIcon), 'Novo bot') : null,
          ),
          h(Notices, { state }),
          h('p', { className: 'dob-flash', role: 'status' }, flash),
          h('div', { className: 'dob-body' }, creating ? h(NewBotForm, { store, onDone: () => setCreating(false) }) : null, body),
        ),
      )
    }

    /**
     * Bots only (docs/bots-only.md): the left column lists bots, not conversations. It takes the
     * Harness's `sidebar.workspaces` seat (the conversation list), so "Workspaces", "Ungrouped" and the
     * loose conversations leave the screen while the Harness's panels above it stay. The leader in
     * front with a large photo, one row per bot with its photo, "name · title" and the start of its
     * last message or its live state; search and "+" at the top; photos only when the sidebar is a rail.
     */
    const COL_CSS = `
.dob-col{box-sizing:border-box;display:flex;flex-direction:column;min-height:0;height:100%;padding-right:var(--dsh-sidebar-inline-padding,8px);color:var(--dsw-alias-label-primary);font-size:14px}
.dob-col :focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:-2px}
.dob-col-top{display:flex;align-items:center;gap:2px;padding:6px var(--dsh-sidebar-paint-inset,3px) 2px var(--dsh-sidebar-row-padding,12px)}
.dob-col-label{flex:1;margin:0;font-size:12px;font-weight:500;line-height:28px;color:var(--dsw-alias-label-tertiary)}
.dob-col-icon{display:grid;place-items:center;flex:none;width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dob-col-icon:hover,.dob-col-icon[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-col-icon:disabled{opacity:.45;cursor:default}
.dob-col-search{box-sizing:border-box;width:calc(100% - 2 * var(--dsh-sidebar-paint-inset,3px));height:32px;margin:4px var(--dsh-sidebar-paint-inset,3px);padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base);color:inherit;font:inherit;font-size:13px}
.dob-col-body{flex:1;min-height:0;overflow-y:auto;padding:2px 0 12px}
.dob-col-hero{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:4px;width:fit-content;min-width:96px;max-width:calc(100% - 2 * var(--dsh-sidebar-paint-inset,3px));margin:6px auto 10px;padding:10px 14px 8px;border:0;border-radius:var(--dsw-radius-lg,16px);background:transparent;color:inherit;font:inherit;cursor:pointer}
.dob-col-hero:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-col-hero.dob-current,.dob-col-row.dob-current{background:var(--dsw-alias-interactive-bg-active)}
.dob-col-face{position:relative;display:inline-grid}
.dob-col .dob-star{position:absolute;right:-3px;bottom:-3px;display:grid;place-items:center;width:20px;height:20px;box-sizing:border-box;border:2px solid var(--dsw-alias-bg-base);border-radius:50%;background:var(--dsw-alias-state-warn-primary);color:#fff}
.dob-col-hero-name{max-width:100%;font-size:13px;font-weight:500;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-col-hero .dob-meta{max-width:100%;text-align:center}
.dob-col-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.dob-col-row{box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;min-height:52px;padding:6px calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:0;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;border-radius:var(--dsw-radius-md,12px);background:transparent;background-clip:padding-box;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dob-col-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-room-item{position:relative}
.dob-room-item .dob-room-row{padding-right:34px}
.dob-room-gear{position:absolute;top:50%;right:8px;transform:translateY(-50%);display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);opacity:0;cursor:pointer;transition:opacity .12s ease,background .12s ease,color .12s ease}
.dob-room-item:hover .dob-room-gear,.dob-room-item:focus-within .dob-room-gear,.dob-room-item.dob-room-active .dob-room-gear{opacity:1}
.dob-room-gear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-room-gear:focus-visible{opacity:1;outline:2px solid var(--dsw-alias-link);outline-offset:1px}
@media (hover:none){.dob-room-gear{opacity:1}}
@media (prefers-reduced-motion:reduce){.dob-room-gear{transition:none}}
.dob-col-row:disabled{opacity:.5;cursor:default}
.dob-col-text{display:flex;flex-direction:column;min-width:0;flex:1}
.dob-col .dob-name{font-size:13px;font-weight:500;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-col .dob-title{font-weight:400;color:var(--dsw-alias-label-secondary)}
.dob-col .dob-meta{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dob-col .dob-live,.dob-col .dob-fail{color:var(--dsw-alias-label-secondary)}
.dob-col .dob-dot{display:inline-block;width:6px;height:6px;margin-right:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);vertical-align:1px;animation:dob-pulse 1.6s ease-in-out infinite}
.dob-col .dob-dot-fail{background:var(--dsw-alias-state-warn-primary);animation:none}
@keyframes dob-pulse{50%{opacity:.3}}
.dob-col-note{margin:16px 8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dob-col-skel{display:flex;align-items:center;gap:10px;padding:8px var(--dsh-sidebar-row-padding,12px)}
.dob-col-skel i{display:block;border-radius:6px;background:var(--dsw-alias-bg-skeleton)}
.dob-col.dob-rail{align-items:center;padding-right:0}
.dob-rail .dob-col-body{display:flex;flex-direction:column;align-items:center;gap:6px;padding:8px 0}
.dob-rail-face{position:relative;display:grid;place-items:center;width:40px;height:40px;border:0;border-radius:12px;background:transparent;cursor:pointer}
.dob-rail-face:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-rail-face.dob-current{background:var(--dsw-alias-interactive-bg-active)}
.dob-rail-live{position:absolute;right:3px;bottom:3px;width:8px;height:8px;box-sizing:border-box;border:2px solid var(--dsw-alias-bg-base);border-radius:50%;background:var(--dsw-alias-state-success-primary)}
.dob-col .dob-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (hover:none){.dob-col-icon{width:44px;height:44px}.dob-col-row{min-height:56px}.dob-rail-face{width:44px;height:44px}}
@media (prefers-reduced-motion:reduce){.dob-col .dob-dot{animation:none}}
`
    const SearchIcon = () => Icon({ size: 15, path: [h('circle', { key: 'c', cx: 7, cy: 7, r: 4.5 }), h('path', { key: 'p', d: 'M10.5 10.5 14 14' })] })
    /** Two people: a group of bots. */
    const GroupIcon = () =>
      Icon({
        size: 15,
        path: [
          h('circle', { key: 'a', cx: 6, cy: 5.5, r: 2.3 }),
          h('path', { key: 'b', d: 'M1.8 13.2c.5-2.4 2.2-3.7 4.2-3.7s3.7 1.3 4.2 3.7' }),
          h('circle', { key: 'c', cx: 11.4, cy: 6.2, r: 1.8 }),
          h('path', { key: 'd', d: 'M11.6 9.6c1.5.2 2.5 1.3 2.8 3' }),
        ],
      })

    /** Does the bot match what the person typed: name or title, ignoring case and accents. */
    function botMatches(bot, query) {
      const fold = (text) => String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      const wanted = fold(query.trim())
      return !wanted || fold(bot.name).includes(wanted) || fold(bot.title).includes(wanted)
    }

    function BotsColumn({ store, openSession, openRoom, closeRoom, roomSelection, wide = true, useSessions, useSessionStatus, usePanelInfo }) {
      const state = useStore(store)
      const statuses = useSessionStatus ? useSessionStatus((s) => s) : undefined
      const byId = useSessions ? useSessions((s) => s.byId) : undefined
      const activePanelId = usePanelInfo ? usePanelInfo((info) => info?.activePanelId ?? null) : null
      const selectedRoomId = roomSelection ? React.useSyncExternalStore(roomSelection.subscribe, roomSelection.get) : ''
      const activeRoomId = activePanelId === ROOM_PANEL ? selectedRoomId : ''
      const [searching, setSearching] = React.useState(false)
      const [query, setQuery] = React.useState('')
      const searchRef = React.useRef(null)
      const toggleRef = React.useRef(null)
      const closedByKey = React.useRef(false)
      React.useEffect(() => {
        if (searching) searchRef.current?.focus()
        // Esc removes the field: the keyboard goes back to the button that opened it, not to the page.
        else if (closedByKey.current) {
          closedByKey.current = false
          toggleRef.current?.focus()
        }
      }, [searching])
      // Live state of a bot: any of its conversations running (a job in an older one counts too).
      const running = (bot) => [bot.sessionId, ...(bot.previousSessions ?? [])].some((id) => id && (statuses?.get?.(id)?.running ?? byId?.[id]?.running))
      // The open conversation, read as the Harness's own list reads it: the one the main view holds. When a
      // global panel (such as a group room) is active, no bot row stays highlighted as current.
      const openId = byId ? Object.values(byId).find((session) => (session?.retainedBy?.mainView ?? 0) > 0)?.id : undefined
      const currentBot = !activePanelId && openId ? store.botForSession(openId) : undefined
      const [starting, setStarting] = React.useState('')
      // The "new group" or "edit group" dialog (plan MT-85).
      const [grouping, setGrouping] = React.useState(false)
      const [editingRoom, setEditingRoom] = React.useState(null)
      // One click opens the bot's conversation; a bot with none gets one, so no row is a dead end.
      const open = async (bot) => {
        writeLast(bot.id)
        if (bot.sessionId) return openSession(bot.sessionId)
        if (starting) return
        setStarting(bot.id)
        try {
          const fresh = await store.act('newConversation', { id: bot.id })
          if (fresh?.sessionId) openSession(fresh.sessionId)
        } catch (error) {
          store.notify(`A conversa de ${bot.name} não abriu: ${error.message}`)
        } finally {
          setStarting('')
        }
      }
      const busy = (bot) => (starting === bot.id ? { disabled: true, 'aria-busy': true } : {})
      // Leader first; the others in creation order, as the roster keeps them.
      const bots = state.bots ? [...state.bots].sort((a, b) => Number(!!b.leader) - Number(!!a.leader)) : null
      const style = h('style', null, COL_CSS)

      if (!wide) {
        return h(
          'nav',
          { className: 'dob-col dob-rail', 'aria-label': 'Bots' },
          style,
          h(
            'div',
            { className: 'dob-col-body' },
            (bots ?? []).map((bot) =>
              h(
                'button',
                {
                  key: bot.id,
                  type: 'button',
                  className: `dob-rail-face${currentBot?.id === bot.id ? ' dob-current' : ''}`,
                  ...busy(bot),
                  onClick: () => open(bot),
                  'aria-current': currentBot?.id === bot.id ? 'true' : undefined,
                  title: bot.title ? `${bot.name} · ${bot.title}` : bot.name,
                  'aria-label': `Abrir a conversa com ${bot.name}${bot.leader ? ', líder' : ''}${running(bot) ? ', trabalhando' : ''}`,
                },
                h(Avatar, { bot, size: 30 }),
                running(bot) ? h('span', { className: 'dob-rail-live', 'aria-hidden': true }) : null,
              ),
            ),
          ),
        )
      }

      // "+" starts a new conversation with the bot open now, or with the leader.
      const plusBot = currentBot ?? bots?.find((bot) => bot.leader)
      const top = h(
        'div',
        { className: 'dob-col-top' },
        h('h2', { className: 'dob-col-label' }, 'Bots'),
        h(
          'button',
          {
            ref: toggleRef,
            type: 'button',
            className: 'dob-col-icon',
            'aria-label': 'Buscar bot',
            title: 'Buscar bot',
            'aria-expanded': searching,
            onClick: () => {
              setSearching((on) => !on)
              setQuery('')
            },
          },
          h(SearchIcon),
        ),
        openRoom && (bots ?? []).length
          ? h('button', { type: 'button', className: 'dob-col-icon', 'aria-label': 'Novo grupo', title: 'Novo grupo', 'aria-haspopup': 'dialog', onClick: () => setGrouping(true) }, h(GroupIcon))
          : null,
        plusBot
          ? h(NewChatButton, {
              bot: plusBot,
              store,
              label: false,
              className: 'dob-col-icon',
              onCreated: (fresh) => {
                writeLast(fresh.id)
                openSession(fresh.sessionId)
              },
            })
          : null,
      )
      const search = searching
        ? h('input', {
            ref: searchRef,
            className: 'dob-col-search',
            type: 'search',
            placeholder: 'Buscar bot',
            'aria-label': 'Buscar bot pelo nome',
            value: query,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key !== 'Escape') return
              closedByKey.current = true
              setSearching(false)
              setQuery('')
            },
          })
        : null

      let body
      if (!bots && !state.loaded) {
        body = h('div', { 'aria-busy': true, 'aria-label': 'Carregando os bots' }, [0, 1, 2].map((i) => h('div', { key: i, className: 'dob-col-skel' }, h('i', { style: { width: 36, height: 36, borderRadius: '50%' } }), h('i', { style: { width: 90 + i * 24, height: 10 } }))))
      } else if (!bots) {
        body = h('p', { className: 'dob-col-note' }, 'Os bots estão indisponíveis agora. Abra a página Bots para ver o motivo.')
      } else if (!bots.length) {
        body = h('p', { className: 'dob-col-note' }, 'Nenhum bot ainda. Crie o primeiro na página Bots.')
      } else {
        const shown = bots.filter((bot) => botMatches(bot, query))
        const leader = shown.find((bot) => bot.leader)
        const others = shown.filter((bot) => bot !== leader)
        body = [
          leader
            ? h(
                'button',
                {
                  key: 'lider',
                  type: 'button',
                  className: `dob-col-hero${currentBot?.id === leader.id ? ' dob-current' : ''}`,
                  ...busy(leader),
                  onClick: () => open(leader),
                  'aria-current': currentBot?.id === leader.id ? 'true' : undefined,
                  title: leader.description || undefined,
                },
                h('span', { className: 'dob-col-face' }, h(Avatar, { bot: leader, size: 52 }), h('span', { className: 'dob-star', title: 'Líder' }, h(StarIcon))),
                h('span', { className: 'dob-col-hero-name' }, leader.name, leader.title ? h('span', { className: 'dob-title' }, ` · ${leader.title}`) : null, h('span', { className: 'dob-hidden' }, ', líder')),
                running(leader) || leader.failure || activityOf(leader, state)?.live ? h('span', { className: 'dob-meta' }, metaOf(leader, running(leader), activityOf(leader, state))) : null,
              )
            : null,
          // Rooms sit in the same list as the bots, in creation order (2026-12-01); a search shows bots only.
          others.length || (!query && (state.rooms ?? []).length && openRoom)
            ? h(
                'ul',
                { key: 'lista', className: 'dob-col-list', 'aria-label': 'Outros bots e grupos' },
                [
                  ...others.map((bot) => ({ at: bot.createdAt ?? '', bot })),
                  ...(!query && openRoom ? (state.rooms ?? []).map((room) => ({ at: room.criadaEm ?? '', room })) : []),
                ]
                  .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
                  .map(({ bot, room }) =>
                  room ? h(RoomRow, { key: `sala-${room.id}`, room, state, openRoom, active: room.id === activeRoomId, onEdit: () => setEditingRoom(room) }) : h(
                    'li',
                    { key: bot.id },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: `dob-col-row${currentBot?.id === bot.id ? ' dob-current' : ''}`,
                        ...busy(bot),
                        onClick: () => open(bot),
                        'aria-current': currentBot?.id === bot.id ? 'true' : undefined,
                        title: bot.description || undefined,
                      },
                      h(Avatar, { bot, size: 36 }),
                      h(
                        'span',
                        { className: 'dob-col-text' },
                        h('span', { className: 'dob-name' }, bot.name, bot.title ? h('span', { className: 'dob-title' }, ` · ${bot.title}`) : null),
                        h('span', { className: 'dob-meta' }, metaOf(bot, running(bot), activityOf(bot, state))),
                      ),
                    ),
                  ),
                ),
              )
            : null,
          shown.length ? null : h('p', { key: 'nada', className: 'dob-col-note', role: 'status' }, 'Nenhum bot com esse nome.'),
        ]
      }

      return h(
        'nav',
        { className: 'dob-col', 'aria-label': 'Bots' },
        style,
        top,
        search,
        h('div', { className: 'dob-col-body' }, body),
        grouping ? h(GroupDialog, { store, state, onClose: () => setGrouping(false), onDone: (room) => room && openRoom?.(room.id) }) : null,
        editingRoom
          ? h(GroupDialog, {
              store,
              state,
              room: editingRoom,
              onClose: () => setEditingRoom(null),
              onDone: (value) => {
                if (!value && activeRoomId === editingRoom.id) closeRoom?.()
              },
            })
          : null,
      )
    }

    /** Below the Harness's own list (priority 0): the lowest priority renders in a single slot. */
    const COLUMN_PRIORITY = -10

    /** The room page, a main panel of its own (opened through the Harness's layout service). */
    const ROOM_PANEL = 'dsh-open-bots-sala'

    /** Which room the room page shows (one at a time). */
    function createRoomSelection() {
      let current = ''
      const listeners = new Set()
      return {
        get: () => current,
        set(id) {
          current = id
          for (const listener of [...listeners]) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    /**
     * A bot's color in a room: its own, else a hue fixed by its id, so each bot is told apart at a glance
     * (2026-12-01). Mixed with the theme's text color, so it stays readable on light and dark themes.
     */
    function roomColor(bot) {
      if (!bot) return undefined
      let hue = 0
      for (const char of String(bot.id)) hue = (hue * 31 + char.charCodeAt(0)) % 360
      const base = bot.appearance?.color || `hsl(${hue} 70% 45%)`
      return `color-mix(in oklab, ${base} 72%, var(--dsw-alias-label-primary, #1a1a1a))`
    }

    /** Names in a sentence: "Ana", "Ana e Bia", "Ana, Bia e Cris". */
    function namesSentence(names) {
      return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} e ${names.at(-1)}`
    }

    /**
     * Who read the person's last message and passed (plan item 7, 2026-12-02: a pass left no sign, and
     * the person did not know whether the others had read it). Members whose pass covers that message and
     * who did not speak after it.
     */
    function passersOf(room, members) {
      const fio = room?.fio ?? []
      const last = [...fio].reverse().find((message) => message.de === 'usuario')
      if (!last) return []
      const spoke = new Set(fio.filter((message) => message.seq > last.seq).map((message) => message.de))
      return members.filter((bot) => (room.passaram?.[bot.id] ?? 0) >= last.seq && !spoke.has(bot.id))
    }

    /** A few overlapping photos (the members of a room, or who is thinking). */
    function StackedAvatars({ bots, size = 22, max = 3 }) {
      const shown = bots.slice(0, max)
      return h(
        'span',
        { className: 'dob-stack', 'aria-hidden': true },
        shown.map((bot, index) => h('span', { key: bot.id, className: 'dob-stack-face', style: { marginLeft: index ? -Math.round(size / 3) : 0, zIndex: shown.length - index } }, h(Avatar, { bot, size }))),
        bots.length > max ? h('span', { className: 'dob-stack-more' }, `+${bots.length - max}`) : null,
      )
    }

    /**
     * A room's picture: up to four member photos in a 2 by 2 grid, the size of a bot's photo.
     */
    function RoomAvatar({ bots, size = 36 }) {
      const shown = bots.slice(0, 4)
      // Two members overlap diagonally, larger; three or four share a 2 by 2 grid.
      const cell = Math.round(size * (shown.length === 1 ? 1 : shown.length === 2 ? 0.66 : 0.5))
      return h(
        'span',
        { className: 'dob-room-avatar', 'aria-hidden': true, style: { width: size, height: size }, 'data-count': shown.length },
        shown.map((bot) => h('span', { key: bot.id, className: 'dob-room-avatar-cell' }, h(Avatar, { bot, size: cell }))),
      )
    }

    /** The queue in words, for screen readers: "Bia está digitando; Cris e Davi esperam a vez." */
    function liveSentence(typing, queued, working = false) {
      const parts = []
      if (typing.length) parts.push(`${namesSentence(typing.map((bot) => bot.name))} ${typing.length > 1 ? 'estão' : 'está'} ${working ? 'trabalhando' : 'digitando'}`)
      if (queued.length) parts.push(`${namesSentence(queued.map((bot) => bot.name))} ${queued.length > 1 ? 'esperam' : 'espera'} a vez`)
      return parts.length ? `${parts.join('; ')}.` : ''
    }

    /** The second line of a room in the column: who is thinking now, else the last message (its text, as for a bot). */
    function roomMeta(room, nameOf) {
      if (room.pensando?.length) {
        const names = room.pensando.map(nameOf)
        const working = room.pensando.every((id) => (room.trabalhando ?? []).includes(id))
        return h('span', { className: 'dob-live' }, h('span', { className: 'dob-dot', 'aria-hidden': true }), `${namesSentence(names)} ${names.length > 1 ? 'estão' : 'está'} ${working ? 'trabalhando' : 'digitando'}…`)
      }
      if (!room.previa) return 'Sem mensagens ainda'
      return `${room.previa.de === 'usuario' ? 'Você: ' : ''}${room.previa.texto.replace(/\s+/g, ' ')}`
    }

    /** A room in the bots column, among the bots: opening it shows the room page, and the gear edits or deletes it. */
    function RoomRow({ room, state, openRoom, active = false, onEdit }) {
      const botOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)
      const nameOf = (id) => botOf(id)?.name ?? 'bot apagado'
      return h(
        'li',
        { className: `dob-room-item${active ? ' dob-room-active' : ''}` },
        h(
          'button',
          {
            type: 'button',
            className: `dob-col-row dob-room-row${active ? ' dob-current' : ''}`,
            'aria-current': active ? 'true' : undefined,
            onClick: () => openRoom(room.id),
            title: `Grupo com ${namesSentence(room.membros.map(nameOf))}`,
          },
          h(RoomAvatar, { bots: room.membros.map(botOf).filter(Boolean), size: 36 }),
          h('span', { className: 'dob-col-text' }, h('span', { className: 'dob-name' }, room.nome), h('span', { className: 'dob-meta' }, roomMeta(room, nameOf))),
        ),
        onEdit
          ? h(
              'button',
              {
                type: 'button',
                className: 'dob-room-gear',
                'aria-label': `Configurar ou apagar o grupo ${room.nome}`,
                title: 'Configurar ou apagar grupo',
                'aria-haspopup': 'dialog',
                onClick: (event) => {
                  event.stopPropagation()
                  onEdit()
                },
              },
              h(SlidersIcon),
            )
          : null,
      )
    }

    /** Lowercase without accents, to match "@lu" with "Lúcio". */
    const plain = (value) => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

    /**
     * Who can be called after "@": everyone first, then the members whose name starts with what was
     * typed (or holds it, after them). At most 7.
     */
    function mentionOptions(members, query) {
      const typed = plain(query)
      const all = [{ id: 'todos', name: 'todos' }, ...members.map((bot) => ({ id: bot.id, name: bot.name, bot }))]
      const starts = all.filter((option) => plain(option.name).startsWith(typed))
      const holds = all.filter((option) => !starts.includes(option) && typed && plain(option.name).includes(typed))
      return [...starts, ...holds].slice(0, 7)
    }

    /** A message's text with "@Name" and "@todos" marked, the name in the bot's color. */
    function withMentions(text, members) {
      const names = members.map((bot) => ({ name: bot.name, bot })).concat([{ name: 'todos' }]).sort((a, b) => b.name.length - a.name.length)
      const escaped = names.map((entry) => entry.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      if (!escaped.length) return text
      const pattern = new RegExp(`@(${escaped.join('|')})(?![\\p{L}\\p{N}])`, 'giu')
      const parts = []
      let last = 0
      for (const match of text.matchAll(pattern)) {
        const entry = names.find((one) => plain(one.name) === plain(match[1]))
        if (match.index > last) parts.push(text.slice(last, match.index))
        parts.push(h('span', { key: `m${match.index}`, className: 'dob-room-mention', style: { color: entry?.bot ? roomColor(entry.bot) : undefined } }, match[0]))
        last = match.index + match[0].length
      }
      if (!parts.length) return text
      if (last < text.length) parts.push(text.slice(last))
      return parts
    }

    /**
     * Creating or editing a group (plan MT-85): a name (optional; the bots' names when empty) and up to
     * six bots. Editing also offers a dedicated danger confirmation (mirroring BotSettings) to delete the
     * group safely; passing initialConfirm opens straight on that confirmation. Over the screen, Esc closes it.
     */
    function GroupDialog({ store, state, room, initialConfirm = false, onClose, onDone }) {
      // The group's bots first (fixed when the form opens, so a click does not move the rows), then the others.
      const [order] = React.useState(() => {
        const inGroup = new Set(room?.membros ?? [])
        return [...(state.bots ?? [])]
          .sort((a, b) => Number(inGroup.has(b.id)) - Number(inGroup.has(a.id)) || Number(!!b.leader) - Number(!!a.leader))
          .map((bot) => bot.id)
      })
      const bots = order.map((id) => (state.bots ?? []).find((bot) => bot.id === id)).filter(Boolean)
      const [name, setName] = React.useState(room?.nome ?? '')
      const [chosen, setChosen] = React.useState(() => new Set(room?.membros ?? []))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [confirming, setConfirming] = React.useState(Boolean(room && initialConfirm))
      const nameRef = React.useRef(null)
      const keepRef = React.useRef(null)
      React.useEffect(() => {
        if (confirming) keepRef.current?.focus()
        else nameRef.current?.focus()
      }, [confirming])
      const full = chosen.size >= MAX_GROUP_BOTS
      const toggle = (id) =>
        setChosen((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else if (next.size < MAX_GROUP_BOTS) next.add(id)
          return next
        })
      const run = async (work) => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const value = await work()
          onClose()
          onDone?.(value)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
          setBusy(false)
        }
      }
      // Kept in the order of the column, whatever the order of the clicks.
      const members = bots.filter((bot) => chosen.has(bot.id)).map((bot) => bot.id)
      const save = () =>
        run(() =>
          room
            ? store.act('roomEdit', { id: room.id, nome: name.trim() || room.nome, membros: members })
            : store.act('roomCreate', { nome: name.trim(), membros: members }),
        )
      const removeNow = () => run(async () => (await store.act('roomRemove', { id: room.id }), null))
      const view = h(
        'div',
        {
          className: 'dob-group-backdrop',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !busy) onClose()
          },
        },
        h(
          'form',
          {
            className: 'dob-group-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'dob-group-title',
            onKeyDown: (event) => {
              if (event.key === 'Escape' && !busy) {
                event.stopPropagation()
                if (confirming && !initialConfirm) setConfirming(false)
                else onClose()
              }
            },
            onSubmit: (event) => {
              event.preventDefault()
              if (!confirming && members.length) save()
            },
          },
          h('h2', { id: 'dob-group-title' }, !room ? 'Novo grupo' : confirming ? `Apagar o grupo "${room.nome}"?` : 'Configurar grupo'),
          confirming && room
            ? [
                h(
                  'div',
                  { key: 'confirm', className: 'dob-group-confirm', role: 'group', 'aria-label': `Confirmar exclusão do grupo ${room.nome}` },
                  h(
                    'p',
                    null,
                    'O grupo e a conversa dele somem da tela. Os bots e as conversas individuais deles continuam intactos. Não dá para desfazer.',
                  ),
                ),
                error ? h('p', { key: 'err', className: 'dob-group-error', role: 'alert' }, error) : null,
                h(
                  'div',
                  { key: 'actions', className: 'dob-group-actions' },
                  h(
                    'button',
                    {
                      ref: keepRef,
                      type: 'button',
                      className: 'dob-group-cancel',
                      disabled: busy,
                      onClick: () => (initialConfirm ? onClose() : setConfirming(false)),
                    },
                    'Manter grupo',
                  ),
                  h('span', { className: 'dob-group-spacer' }),
                  h(
                    'button',
                    { type: 'button', className: 'dob-group-remove-solid', disabled: busy, onClick: removeNow },
                    busy ? 'Apagando…' : 'Apagar de vez',
                  ),
                ),
              ]
            : [
                h(
                  'label',
                  { key: 'name', className: 'dob-group-field' },
                  h('span', null, 'Nome'),
                  h('input', {
                    ref: nameRef,
                    value: name,
                    maxLength: 80,
                    placeholder: namesSentence(bots.filter((bot) => chosen.has(bot.id)).map((bot) => bot.name)) || 'Os nomes dos bots, se ficar vazio',
                    onChange: (event) => setName(event.target.value),
                  }),
                ),
                h(
                  'fieldset',
                  { key: 'bots', className: 'dob-group-bots' },
                  h('legend', null, `Bots (${chosen.size} de ${MAX_GROUP_BOTS})`),
                  h(
                    'ul',
                    null,
                    bots.map((bot) => {
                      const on = chosen.has(bot.id)
                      return h(
                        'li',
                        { key: bot.id },
                        h(
                          'label',
                          { className: `dob-group-bot${!on && full ? ' dob-off' : ''}` },
                          h('input', { type: 'checkbox', checked: on, disabled: !on && full, onChange: () => toggle(bot.id) }),
                          h(Avatar, { bot, size: 28 }),
                          h('span', { className: 'dob-group-bot-text' }, h('span', { className: 'dob-group-bot-name' }, bot.name), bot.title ? h('span', { className: 'dob-group-bot-title' }, bot.title) : null),
                        ),
                      )
                    }),
                  ),
                  full ? h('p', { className: 'dob-group-note' }, `Um grupo tem no máximo ${MAX_GROUP_BOTS} bots.`) : null,
                ),
                error ? h('p', { key: 'err', className: 'dob-group-error', role: 'alert' }, error) : null,
                h(
                  'div',
                  { key: 'actions', className: 'dob-group-actions' },
                  h('button', { type: 'button', className: 'dob-group-cancel', disabled: busy, onClick: onClose }, 'Cancelar'),
                  h('button', { type: 'submit', className: 'dob-group-save', disabled: busy || !members.length }, busy ? 'Salvando…' : room ? 'Salvar' : 'Criar grupo'),
                ),
                room
                  ? h(
                      'div',
                      { key: 'danger', className: 'dob-group-danger' },
                      h(
                        'button',
                        { type: 'button', className: 'dob-group-remove', disabled: busy, onClick: () => setConfirming(true) },
                        h(TrashIcon),
                        h('span', null, 'Apagar grupo'),
                      ),
                    )
                  : null,
              ],
        ),
      )
      return ReactDOM?.createPortal && typeof document !== 'undefined' ? ReactDOM.createPortal(view, document.body) : view
    }

    /** Bots in one group, as the Host allows (rooms.js MAX_MEMBERS). */
    const MAX_GROUP_BOTS = 6

    /** The time between two room messages that earns a time line, and how it reads (today, yesterday, a date). */
    const ROOM_TIME_GAP_MS = 15 * 60_000
    function roomTimeLabel(iso, now = new Date()) {
      const at = new Date(iso)
      const clock = at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      const day = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      const days = Math.round((day(now) - day(at)) / 86_400_000)
      if (days === 0) return `Hoje ${clock}`
      if (days === 1) return `Ontem ${clock}`
      return `${at.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} ${clock}`
    }

    /**
     * A room of bots (plan MT-84): the person and the bots in one thread. The person's messages on the
     * right, as in the Harness's chat; each bot's on the left under its photo and name in its color
     * (the name is always there: the color is never the only sign); who is thinking now above the box.
     * A new message stops what is running and starts a new conversation (meeting.js say).
     */
    function RoomPage({ store, selection, openSession, closeRoom }) {
      const state = useStore(store)
      const roomId = React.useSyncExternalStore(selection.subscribe, selection.get)
      const [room, setRoom] = React.useState(null)
      const [error, setError] = React.useState('')
      const [text, setText] = React.useState('')
      const [sending, setSending] = React.useState(false)
      const listRef = React.useRef(null)
      // Typing "@" opens the list of who can be called: everyone first, then the members (2026-12-01).
      const inputRef = React.useRef(null)
      const [mention, setMention] = React.useState(null)
      // Dialog mode for this group: false, 'edit', or 'delete' (opens straight on the delete confirmation).
      const [dialogMode, setDialogMode] = React.useState(false)
      // Another group opened: nothing of the previous one stays (its messages, the draft, the @ list),
      // so a message never goes to the group that was on screen before.
      React.useEffect(() => {
        setRoom(null)
        setText('')
        setMention(null)
        setError('')
        setDialogMode(false)
      }, [roomId])
      React.useEffect(() => {
        if (!roomId) return undefined
        let alive = true
        Promise.resolve(store.act('room', { id: roomId }))
          .then((value) => {
            if (!alive) return
            setRoom(value)
            setError(value ? '' : 'Este grupo não existe mais.')
          })
          .catch((failure) => alive && setError(failure?.message ?? String(failure)))
        return () => {
          alive = false
        }
      }, [roomId, state.rev])
      const count = room?.fio?.length ?? 0
      const thinkingCount = room?.pensando?.length ?? 0
      // New messages scroll into view only while the person is at the end: reading back is not interrupted.
      const atEnd = React.useRef(true)
      React.useEffect(() => {
        atEnd.current = true
      }, [roomId])
      React.useEffect(() => {
        const list = listRef.current
        if (list && atEnd.current) list.scrollTop = list.scrollHeight
      }, [roomId, count, thinkingCount])
      const onScroll = (event) => {
        const list = event.currentTarget
        atEnd.current = list.scrollHeight - list.scrollTop - list.clientHeight < 80
      }
      if (!roomId) return h('div', { className: 'dob-room dob-room-empty' }, h('p', null, 'Escolha um grupo na coluna de bots.'))
      if (!room) return h('div', { className: 'dob-room dob-room-empty' }, h('p', { role: error ? 'alert' : 'status' }, error || 'Abrindo o grupo…'))
      const botOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)
      const nameOf = (id) => (id === 'usuario' ? 'Você' : botOf(id)?.name ?? 'bot apagado')
      const members = room.membros.map(botOf).filter(Boolean)
      const options = mention ? mentionOptions(members, mention.query) : []
      const active = options.length ? Math.min(mention?.index ?? 0, options.length - 1) : -1
      /** Looks for "@word" right before the caret; opens, narrows or closes the list. */
      const watchMention = (value, caret) => {
        const found = /(^|\s)@([^\s@]{0,30})$/.exec(value.slice(0, caret))
        setMention(found ? { start: caret - found[2].length - 1, end: caret, query: found[2], index: 0 } : null)
      }
      const pick = (option) => {
        if (!mention || !option) return
        const inserted = `@${option.name} `
        const next = text.slice(0, mention.start) + inserted + text.slice(mention.end)
        const caret = mention.start + inserted.length
        setText(next)
        setMention(null)
        globalThis.requestAnimationFrame?.(() => {
          const input = inputRef.current
          if (!input) return
          input.focus()
          input.setSelectionRange(caret, caret)
        })
      }
      const send = async () => {
        const texto = text.trim()
        if (!texto || sending) return
        setSending(true)
        setError('')
        try {
          await store.act('roomSay', { id: room.id, texto })
          setText('')
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setSending(false)
        }
      }
      const thinking = (room.pensando ?? []).map(botOf).filter(Boolean)
      const queued = (room.fila ?? []).map(botOf).filter(Boolean)
      const passers = passersOf(room, members)
      // Using tools (researching, checking): "trabalhando", as the turn may take minutes.
      const working = thinking.length > 0 && thinking.every((bot) => (room.trabalhando ?? []).includes(bot.id))
      // A failure stays in the thread, at its time, as a note: never as a bot's message.
      const entries = [...room.fio.map((message) => ({ kind: 'msg', em: message.em, message })), ...(room.avisos ?? []).map((notice, index) => ({ kind: 'note', em: notice.em, notice, index }))].sort((a, b) =>
        a.em < b.em ? -1 : a.em > b.em ? 1 : 0,
      )
      return h(
        'div',
        { className: 'dob-room' },
        // A floating bar at the top: pill with avatar, name and settings cue, plus an explicit delete button.
        h(
          'header',
          { className: 'dob-room-head', title: members.length ? `No grupo: você, ${namesSentence(members.map((bot) => bot.name))}` : 'Nenhum bot neste grupo' },
          h(
            'div',
            { className: 'dob-room-pill' },
            h(
              'button',
              { type: 'button', className: 'dob-room-pill-main', 'aria-haspopup': 'dialog', title: 'Configurar grupo: nome e bots', onClick: () => setDialogMode('edit') },
              h(RoomAvatar, { bots: members, size: 24 }),
              h('h1', null, room.nome),
              h('span', { className: 'dob-room-pill-cue', 'aria-hidden': true }, h(SlidersIcon)),
            ),
            h(
              'button',
              { type: 'button', className: 'dob-room-pill-remove', 'aria-haspopup': 'dialog', 'aria-label': `Apagar o grupo ${room.nome}`, title: 'Apagar grupo', onClick: () => setDialogMode('delete') },
              h(TrashIcon),
            ),
          ),
        ),
        dialogMode ? h(GroupDialog, { store, state, room, initialConfirm: dialogMode === 'delete', onClose: () => setDialogMode(false), onDone: (value) => (value ? null : closeRoom?.()) }) : null,
        h(
          'div',
          { className: 'dob-room-thread', ref: listRef, onScroll, role: 'log', 'aria-live': 'polite', 'aria-label': `Conversa do grupo ${room.nome}` },
          entries.length
            ? entries.map((entry, index) => {
                if (entry.kind === 'note') return h('p', { key: `n${entry.index}-${entry.em}`, className: 'dob-room-note', role: 'note' }, `${entry.notice.bot} não conseguiu responder: ${entry.notice.motivo}`)
                const message = entry.message
                const previous = entries[index - 1]
                const next = entries[index + 1]
                const own = message.de === 'usuario'
                // A time line when the room was quiet for a while (or at the start).
                const timeLine = !previous || Date.parse(message.em) - Date.parse(previous.em) >= ROOM_TIME_GAP_MS
                const runStart = timeLine || previous?.kind !== 'msg' || previous.message.de !== message.de
                const nextStartsRun = !next || next.kind !== 'msg' || next.message.de !== message.de || Date.parse(next.em) - Date.parse(message.em) >= ROOM_TIME_GAP_MS
                const bot = own ? undefined : botOf(message.de)
                const replied = message.respondeA ? room.fio.find((other) => other.seq === message.respondeA) : undefined
                const name = nameOf(message.de)
                const nameNode =
                  bot?.sessionId && openSession
                    ? // The name opens the conversation with that bot.
                      h('button', { type: 'button', className: 'dob-room-name', style: { color: roomColor(bot) }, title: `Abrir a conversa com ${name}`, onClick: () => openSession(bot.sessionId) }, name)
                    : h('span', { className: 'dob-room-name', style: { color: roomColor(bot) } }, name)
                return h(
                  React.Fragment,
                  { key: message.seq },
                  timeLine ? h('p', { className: 'dob-room-time' }, roomTimeLabel(message.em)) : null,
                  h(
                    'div',
                    { className: `dob-room-msg ${own ? 'dob-room-mine' : 'dob-room-bot'}${runStart ? ' dob-room-start' : ''}` },
                    // A bot's name above its first bubble; its photo beside its last one.
                    !own && runStart ? nameNode : null,
                    h(
                      'div',
                      { className: 'dob-room-row-line' },
                      !own ? h('span', { className: 'dob-room-gutter' }, nextStartsRun && bot ? h(Avatar, { bot, size: 28 }) : null) : null,
                      h(
                        'div',
                        { className: 'dob-room-bubble' },
                        replied ? h('p', { className: 'dob-room-reply' }, `↪ ${nameOf(replied.de)}: ${previewText(replied.texto, replied.de === 'usuario').slice(0, 90)}`) : null,
                        bubbleText(message, members),
                      ),
                    ),
                  ),
                )
              })
            : h(
                'div',
                { className: 'dob-room-hint' },
                h('p', null, 'Escreva para o grupo. Cada bot lê tudo e responde quando for com ele: chame um pelo nome, ou @todos.'),
                h('p', { className: 'dob-room-cost' }, 'Como cada bot lê cada mensagem, o grupo gasta mais do que falar com um bot só.'),
              ),
        ),
        h(
          'div',
          { className: 'dob-room-foot' },
          // The queue live (2026-12-01): who has the turn, "digitando…", with the photo; who waits, small
          // photos and "lendo". Read aloud as one sentence.
          thinking.length || queued.length
            ? h(
                'p',
                { className: 'dob-room-live', role: 'status' },
                // A live region reads its text, not a label: the sentence goes in as hidden text.
                h('span', { className: 'dob-hidden' }, liveSentence(thinking, queued, working)),
                thinking.length
                  ? h('span', { className: 'dob-room-typing', 'aria-hidden': true }, h(StackedAvatars, { bots: thinking, size: 18 }), `${namesSentence(thinking.map((bot) => bot.name))} ${thinking.length > 1 ? 'estão' : 'está'} ${working ? 'trabalhando' : 'digitando'}…`)
                  : null,
                queued.length
                  ? h('span', { className: 'dob-room-queue', 'aria-hidden': true, title: `Na fila: ${namesSentence(queued.map((bot) => bot.name))}` }, h(StackedAvatars, { bots: queued, size: 18, max: 5 }), 'lendo')
                  : null,
              )
            : null,
          // When the group is quiet: who read the person's last message and passed, in the same line and
          // language as "digitando", quieter (a receipt, not news).
          !thinking.length && !queued.length && !room.ocupada && passers.length
            ? h(
                'p',
                { className: 'dob-room-live dob-room-passed', title: 'Leram a sua última mensagem e não tinham nada a acrescentar' },
                h(StackedAvatars, { bots: passers, size: 18, max: 4 }),
                `${namesSentence(passers.map((bot) => bot.name))} ${passers.length > 1 ? 'leram e passaram' : 'leu e passou'}`,
              )
            : null,
          error ? h('p', { className: 'dob-room-error', role: 'alert' }, error) : null,
          h(
            'form',
            {
              className: 'dob-room-form',
              onSubmit: (event) => {
                event.preventDefault()
                send()
              },
            },
            options.length
              ? h(
                  'ul',
                  { id: 'dob-room-mentions', className: 'dob-room-mentions', role: 'listbox', 'aria-label': 'Chamar no grupo' },
                  options.map((option, index) =>
                    h(
                      'li',
                      {
                        key: option.id,
                        id: `dob-room-mention-${index}`,
                        role: 'option',
                        'aria-selected': index === active,
                        className: `dob-room-mention-option${index === active ? ' dob-active' : ''}`,
                        // Pick on press, before the box loses focus.
                        onMouseDown: (event) => {
                          event.preventDefault()
                          pick(option)
                        },
                        onMouseEnter: () => setMention((current) => (current ? { ...current, index } : current)),
                      },
                      option.bot ? h(Avatar, { bot: option.bot, size: 24 }) : h('span', { className: 'dob-room-mention-all', 'aria-hidden': true }, '@'),
                      h('span', { className: 'dob-room-mention-name', style: { color: option.bot ? roomColor(option.bot) : undefined } }, option.name),
                      h('span', { className: 'dob-room-mention-note' }, option.bot ? option.bot.title || '' : 'chama todos os bots do grupo'),
                    ),
                  ),
                )
              : null,
            h('textarea', {
              ref: inputRef,
              className: 'dob-room-input',
              value: text,
              rows: 2,
              placeholder: `Mensagem para ${room.nome} (@ para chamar um bot)`,
              'aria-label': `Mensagem para ${room.nome}`,
              'aria-autocomplete': 'list',
              'aria-expanded': options.length > 0,
              'aria-controls': options.length ? 'dob-room-mentions' : undefined,
              'aria-activedescendant': active >= 0 ? `dob-room-mention-${active}` : undefined,
              onChange: (event) => {
                setText(event.target.value)
                watchMention(event.target.value, event.target.selectionStart ?? event.target.value.length)
              },
              onBlur: () => setMention(null),
              // The caret moved without typing (click or arrows): the list follows where it is now.
              onClick: (event) => watchMention(event.target.value, event.target.selectionStart ?? 0),
              onKeyUp: (event) => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) watchMention(event.target.value, event.target.selectionStart ?? 0)
              },
              onKeyDown: (event) => {
                if (options.length && !event.nativeEvent?.isComposing) {
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault()
                    const step = event.key === 'ArrowDown' ? 1 : -1
                    setMention((current) => (current ? { ...current, index: (active + step + options.length) % options.length } : current))
                    return
                  }
                  if (event.key === 'Enter' || event.key === 'Tab') {
                    event.preventDefault()
                    pick(options[active])
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setMention(null)
                    return
                  }
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent?.isComposing) {
                  event.preventDefault()
                  send()
                }
              },
            }),
            h(
              'div',
              { className: 'dob-room-form-row' },
              h('span', { className: 'dob-room-form-hint' }, '@ para chamar um bot · Shift+Enter quebra linha'),
              h(
                'button',
                { type: 'submit', className: 'dob-room-send', disabled: sending || !text.trim() },
                h(SendUpIcon),
                h('span', null, sending ? 'Enviando…' : 'Enviar'),
              ),
            ),
          ),
        ),
      )
    }

    /** Photo and title of the bot next to the title of its conversation; nothing in ordinary conversations. */
    function HeaderBadge({ store, sessionId }) {
      useStore(store)
      // Bots only: every conversation of a bot stays the bot's, its older ones included.
      const bot = store.botForSession(sessionId)
      const botId = bot?.id
      // Bots only: the bot the person is looking at receives the conversations started from "New Session".
      React.useEffect(() => {
        if (botId) Promise.resolve(store.act('focus', { id: botId })).catch(() => {})
      }, [botId, sessionId])
      if (!bot) return null
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 4, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }, title: bot.description || bot.name },
        h(Avatar, { bot, size: 20 }),
        bot.title ? h('span', null, bot.title) : null,
      )
    }

    /** The words of one request to another bot, by its state, as the asking side sees it. */
    function exchangeText(request, name) {
      if (request.estado === 'andamento') return `Mandando mensagem a ${name}…`
      if (request.estado === 'respondida') return `${name} respondeu`
      if (request.estado === 'falhou') return `${name} não conseguiu responder`
      if (request.estado === 'perdido') return `O pedido a ${name} foi interrompido por um reinício`
      return `O pedido a ${name} foi interrompido`
    }

    /**
     * The conversation between bots at the end of the turn that asked (official slot
     * conversation.chat.turnTail, outside the turn's folded steps): one discreet line per request,
     * with the other bot's photo, live while it works, and the request, the answer and the work
     * conversation when opened (2026-12-01: without it, the conversation between bots was invisible).
     */
    function ExchangeLine({ store, openSession, sessionId, turn, seq }) {
      const state = useStore(store)
      const [open, setOpen] = React.useState(null)
      const { number } = turnOf(turn, seq)
      // Only a turn with a number: a request whose turn is unknown is not shown on every unnumbered turn.
      const items = Number.isInteger(number) ? (state.requests ?? []).filter((request) => request.conversa === sessionId && request.turno === number) : []
      if (!items.length) return null
      const botOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)
      return h(
        'div',
        { className: 'dob-xchg', role: 'group', 'aria-label': 'Conversa com outros bots neste turno' },
        items.map((request) => {
          const other = botOf(request.para)
          const name = other?.name ?? 'outro bot'
          const live = request.estado === 'andamento'
          const shown = open === request.numero
          const panelId = `dob-xchg-${sessionId}-${request.numero}`
          return h(
            'div',
            { key: request.numero, className: 'dob-xchg-item', 'data-state': request.estado },
            h(
              'button',
              { type: 'button', className: 'dob-xchg-row', 'aria-expanded': shown, 'aria-controls': panelId, onClick: () => setOpen(shown ? null : request.numero) },
              other ? h(Avatar, { bot: other, size: 18 }) : null,
              live ? h('span', { className: 'dob-dot', 'aria-hidden': true }) : null,
              h('span', { className: 'dob-xchg-text' }, exchangeText(request, name)),
              h('span', { className: 'dob-xchg-num' }, `#${request.numero}`),
              h('span', { className: shown ? 'dob-xchg-chev dob-xchg-chev-open' : 'dob-xchg-chev', 'aria-hidden': true }, h(ChevronIcon)),
            ),
            shown
              ? h(
                  'div',
                  { id: panelId, className: 'dob-xchg-panel' },
                  h('p', { className: 'dob-xchg-label' }, 'Pedido'),
                  h('p', { className: 'dob-xchg-body' }, request.mensagem || request.pedido),
                  request.resposta ? h('p', { className: 'dob-xchg-label' }, request.estado === 'respondida' ? `Resposta de ${name}` : 'Motivo') : null,
                  request.resposta ? h('p', { className: 'dob-xchg-body' }, request.resposta) : null,
                  live ? h('p', { className: 'dob-xchg-body dob-xchg-wait' }, `${name} ainda está trabalhando; a resposta chega nesta conversa.`) : null,
                  request.trabalho && openSession ? h('button', { type: 'button', className: 'dob-xchg-open', onClick: () => openSession(request.trabalho) }, `Abrir a conversa de trabalho de ${name}`) : null,
                )
              : null,
          )
        }),
      )
    }

    /** The words of one record of a request between bots, as the person reads it in the bot's own conversation. */
    function recordText(record, name) {
      if (record.lado === 'de') return `Registro do pedido a ${name}`
      return `Registro do pedido de ${name}`
    }

    /**
     * What happened outside this conversation and entered its history in this turn (outside.js; official slot
     * conversation.chat.turnTail): one discreet line per record, the same shape as the line of a request, with
     * the request and the answer when opened. The record's own text is for the bot and stays in the history.
     */
    function RecordLine({ store, openSession, sessionId, turn, seq }) {
      const state = useStore(store)
      const [open, setOpen] = React.useState(null)
      const { number } = turnOf(turn, seq)
      const items = Number.isInteger(number) ? (state.records ?? []).filter((record) => record.sessao === sessionId && record.turno === number && record.fluxo === 'pedido') : []
      if (!items.length) return null
      const botOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)
      return h(
        'div',
        { className: 'dob-xchg', role: 'group', 'aria-label': 'O que este bot fez em outras conversas e passou a saber aqui' },
        items.map((record) => {
          const other = botOf(record.lado === 'de' ? record.para : record.de)
          const name = other?.name ?? 'outro bot'
          const request = (state.requests ?? []).find((one) => one.numero === record.numero)
          const shown = open === record.id
          const panelId = `dob-reg-${sessionId}-${record.id}`
          return h(
            'div',
            { key: record.id, className: 'dob-xchg-item', 'data-state': record.estado ?? 'respondida', 'data-registro': record.fluxo },
            h(
              'button',
              { type: 'button', className: 'dob-xchg-row', title: 'O que este bot fez em outra conversa entrou no histórico desta: ele sabe e pode contar', 'aria-expanded': shown, 'aria-controls': panelId, onClick: () => setOpen(shown ? null : record.id) },
              other ? h(Avatar, { bot: other, size: 18 }) : null,
              h('span', { className: 'dob-xchg-text' }, recordText(record, name)),
              h('span', { className: 'dob-xchg-num' }, `#${record.numero}`),
              h('span', { className: shown ? 'dob-xchg-chev dob-xchg-chev-open' : 'dob-xchg-chev', 'aria-hidden': true }, h(ChevronIcon)),
            ),
            shown
              ? h(
                  'div',
                  { id: panelId, className: 'dob-xchg-panel' },
                  h('p', { className: 'dob-xchg-label' }, 'Pedido'),
                  h('p', { className: 'dob-xchg-body' }, request?.mensagem || request?.pedido || 'O pedido já saiu da lista recente; o bot tem o registro no histórico.'),
                  request?.resposta ? h('p', { className: 'dob-xchg-label' }, request.estado === 'respondida' ? 'Resposta' : 'Motivo') : null,
                  request?.resposta ? h('p', { className: 'dob-xchg-body' }, request.resposta) : null,
                  record.trabalho && openSession ? h('button', { type: 'button', className: 'dob-xchg-open', onClick: () => openSession(record.trabalho) }, 'Abrir a conversa de trabalho') : null,
                )
              : null,
          )
        }),
      )
    }

    /**
     * In the header of a bot's own conversation, the last request it got from another bot: live while
     * it answers, then for a while after. A click opens the work conversation. In the work
     * conversation itself, who asked. Nothing enters the conversation with the person.
     */
    function ExchangeChip({ store, openSession, sessionId, now = Date.now() }) {
      const state = useStore(store)
      const requests = state.requests ?? []
      const nameOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)?.name ?? 'outro bot'
      const botOf = (id) => (state.bots ?? []).find((bot) => bot.id === id)
      const work = requests.find((request) => request.trabalho === sessionId)
      if (work) {
        const asker = botOf(work.de)
        return h('span', { className: 'dob-xchg-chip', title: work.pedido }, asker ? h(Avatar, { bot: asker, size: 16 }) : null, h('span', { className: 'dob-xchg-chip-text' }, `Pedido #${work.numero} de ${nameOf(work.de)}`))
      }
      const bot = (state.bots ?? []).find((candidate) => candidate.sessionId === sessionId || candidate.previousSessions?.includes(sessionId))
      if (!bot) return null
      const last = requests.filter((request) => request.para === bot.id && (request.estado === 'andamento' || now - Date.parse(request.fim) < EXCHANGE_CHIP_MS)).at(-1)
      if (!last) return null
      const asker = botOf(last.de)
      const live = last.estado === 'andamento'
      const text = live ? `Respondendo a ${nameOf(last.de)}…` : `${last.estado === 'respondida' ? 'Respondeu a' : 'Pedido de'} ${nameOf(last.de)} · #${last.numero}`
      return h(
        'button',
        { type: 'button', className: 'dob-xchg-chip', title: `${last.pedido}\n(abrir a conversa de trabalho)`, onClick: openSession ? () => openSession(last.trabalho) : undefined },
        asker ? h(Avatar, { bot: asker, size: 16 }) : null,
        live ? h('span', { className: 'dob-dot', 'aria-hidden': true }) : null,
        h('span', { className: 'dob-xchg-chip-text' }, text),
      )
    }
    /** How long the header keeps showing a request a bot answered. */
    const EXCHANGE_CHIP_MS = 30 * 60_000

    /**
     * In the header of a bot's own conversation, while it works in a group (its group conversation is a
     * separate one, so this chat itself is idle): "Trabalhando no grupo X…", and a click opens the group.
     */
    function GroupChip({ store, openRoom, sessionId }) {
      const state = useStore(store)
      const bot = (state.bots ?? []).find((candidate) => candidate.sessionId === sessionId || candidate.previousSessions?.includes(sessionId))
      const room = bot ? groupWorkOf(bot, state) : undefined
      if (!room) return null
      return h(
        'button',
        { type: 'button', className: 'dob-xchg-chip', title: `${bot.name} está numa vez no grupo "${room.nome}" (abrir o grupo)`, onClick: openRoom ? () => openRoom(room.id) : undefined },
        h('span', { className: 'dob-dot', 'aria-hidden': true }),
        h('span', { className: 'dob-xchg-chip-text' }, `Trabalhando no grupo ${room.nome}…`),
      )
    }

    /** One argument of a tool call at any stage: from the Harness's argument view, else from the raw JSON. */
    function callArg(block, key) {
      try {
        const value = block?.args?.text?.(key)
        if (typeof value === 'string') return value
      } catch {
        // An older view: the raw text below.
      }
      try {
        const raw = block?.call?.argsRaw ?? block?.argsRaw
        const parsed = typeof raw === 'string' && raw ? JSON.parse(raw) : undefined
        return typeof parsed?.[key] === 'string' ? parsed[key] : typeof parsed?.[key] === 'boolean' ? String(parsed[key]) : undefined
      } catch {
        return undefined
      }
    }

    /** The words of a bot_send call in the turn, by its stage and its result. */
    function sendRowText(phase, block, name) {
      if (phase !== 'result') return `Mandando mensagem a ${name}…`
      const text = (block?.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
      if (block?.isError) return `A mensagem a ${name} não foi`
      if (/^Resposta de |terminou o pedido #\d+ sem responder/.test(text)) return `${name} respondeu`
      if (/^Pedido #\d+ entregue|ainda está em andamento/.test(text)) return `Mensagem a ${name} · resposta a caminho`
      if (/^Aviso #\d+ registrado/.test(text)) return `Aviso deixado para ${name}`
      // The result of before notices were recorded (up to 0.5.9), still in older conversations.
      if (/^Entregue a /.test(text)) return `Aviso entregue a ${name}`
      if (/não conseguiu|interrompido/.test(text)) return `${name} não conseguiu responder`
      return `Mensagem a ${name}`
    }

    /**
     * The bot_send call in the turn's steps, in words instead of the tool's name (official keyed slot
     * tool.call.toolview, which replaces the generic row for this tool): the other bot's photo,
     * "Mandando mensagem a Bia…" while it runs, then what came back; opened, the message and the reply.
     */
    function BotSendRow({ store, phase, block }) {
      const state = useStore(store)
      const [open, setOpen] = React.useState(false)
      const to = callArg(block, 'para') ?? ''
      const other = (state.bots ?? []).find((bot) => bot.name.toLowerCase() === to.trim().toLowerCase() || bot.id === to)
      const name = other?.name ?? (to.trim() || 'outro bot')
      const message = callArg(block, 'mensagem') ?? ''
      const reply = phase === 'result' ? (block?.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : ''
      const live = phase !== 'result'
      return h(
        'div',
        { className: 'dob-xchg dob-xchg-call', 'data-tool': 'bot_send', 'data-state': live ? 'andamento' : block?.isError ? 'falhou' : 'ok' },
        h(
          'div',
          { className: 'dob-xchg-item', 'data-state': live ? 'andamento' : block?.isError ? 'falhou' : 'respondida' },
          h(
            'button',
            { type: 'button', className: 'dob-xchg-row', 'aria-expanded': open, onClick: () => setOpen(!open) },
            other ? h(Avatar, { bot: other, size: 18 }) : null,
            live ? h('span', { className: 'dob-dot', 'aria-hidden': true }) : null,
            h('span', { className: 'dob-xchg-text' }, sendRowText(phase, block, name)),
            h('span', { className: open ? 'dob-xchg-chev dob-xchg-chev-open' : 'dob-xchg-chev', 'aria-hidden': true }, h(ChevronIcon)),
          ),
          open
            ? h(
                'div',
                { className: 'dob-xchg-panel' },
                h('p', { className: 'dob-xchg-label' }, 'Mensagem'),
                h('p', { className: 'dob-xchg-body' }, message || '…'),
                reply ? h('p', { className: 'dob-xchg-label' }, 'O que voltou') : null,
                reply ? h('p', { className: 'dob-xchg-body' }, reply) : null,
              )
            : null,
        ),
      )
    }

    /** "Nova conversa" in the header of a bot's conversation, right after its photo. */
    function HeaderNewChat({ store, openSession, sessionId }) {
      // Only redraws when the bot of this conversation changes; ordinary conversations never.
      const who = React.useSyncExternalStore(store.subscribe, () => {
        const bot = store.botForSession(sessionId)
        return bot ? `${bot.id}\n${bot.name}` : ''
      })
      const bot = who ? store.botForSession(sessionId) : undefined
      if (!bot) return null
      return h(NewChatButton, {
        bot,
        store,
        className: 'dob-head-new',
        onCreated: (fresh) => {
          writeLast(fresh.id)
          openSession(fresh.sessionId)
        },
      })
    }

    /** The last name of a path, whatever its slashes. */
    const folderName = (folder) => String(folder ?? '').split(/[\\/]+/).filter(Boolean).pop() ?? ''
    const FolderIcon = () => Icon({ path: h('path', { d: 'M2.5 4.5a1 1 0 0 1 1-1h2.6l1.4 1.5h5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z' }) })

    /**
     * The folder of a bot's conversation, in the composer's tool row, after the access mode
     * (official slot conversation.input.left; docs/bots-only.md, "Folder"). It shows where the
     * conversation works. Before the person's first message it also chooses: the Host part opens a
     * conversation born in the chosen folder in place of this one, since the Harness never moves the
     * folder of a conversation. Nothing in ordinary conversations.
     */
    function FolderControl({ store, sessionId, pickDirectory, openSession }) {
      const botId = React.useSyncExternalStore(store.subscribe, () => store.botForSession(sessionId)?.id ?? '')
      const [info, setInfo] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState('')
      const [typed, setTyped] = React.useState('')
      const [place, setPlace] = React.useState(null)
      const button = React.useRef(null)
      const menu = React.useRef(null)
      const read = React.useCallback(() => Promise.resolve(store.act('conversationFolder', { sessionId })).then((value) => value ?? null, () => null), [store, sessionId])

      React.useEffect(() => {
        if (!botId) return undefined
        let live = true
        read().then((value) => live && setInfo(value))
        return () => {
          live = false
        }
      }, [botId, read])
      // Open: Esc and a press outside close it; Esc gives the focus back to the button.
      React.useEffect(() => {
        if (!open || typeof document?.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault?.()
          setOpen(false)
          button.current?.focus?.()
        }
        const onPress = (event) => {
          if (menu.current?.contains?.(event.target) || button.current?.contains?.(event.target)) return
          setOpen(false)
        }
        // The menu is placed once, from the button: a window that changes size closes it.
        const onResize = () => setOpen(false)
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onPress, true)
        if (typeof window !== 'undefined') window.addEventListener?.('resize', onResize)
        // It lives in the page body, away from the button in the tab order: the keyboard goes into it.
        menu.current?.querySelector?.('button:not(:disabled), input')?.focus?.()
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('pointerdown', onPress, true)
          if (typeof window !== 'undefined') window.removeEventListener?.('resize', onResize)
        }
      }, [open])

      if (!botId) return null
      const folder = info?.known ? info.folder : null
      const label = !info?.known ? 'Pasta' : folder ? folderName(folder) || folder : 'Sem pasta'
      const where = !info?.known ? 'Não consegui ler a pasta desta conversa.' : (folder ?? 'Sem pasta: o bot trabalha na pasta própria dele.')

      function toggle() {
        if (open) return setOpen(false)
        // Above the button, inside the window: the composer sits at the bottom of the screen.
        const box = button.current?.getBoundingClientRect?.()
        const width = (typeof window !== 'undefined' && window.innerWidth) || 0
        const height = (typeof window !== 'undefined' && window.innerHeight) || 0
        setPlace(box ? { left: Math.max(8, Math.min(box.left, width - 348)), bottom: Math.max(8, height - box.top + 6) } : { left: 8, bottom: 56 })
        setFailure('')
        setOpen(true)
        // Whether the folder can still be chosen changes with the person's first message.
        read().then((value) => value && setInfo(value))
      }
      async function choose(target) {
        if (busy) return
        setBusy(true)
        setFailure('')
        try {
          const fresh = await store.act('startIn', { id: botId, sessionId, folder: target })
          setOpen(false)
          setTyped('')
          if (fresh?.sessionId && fresh.sessionId !== sessionId) {
            writeLast(fresh.id)
            openSession(fresh.sessionId)
          } else {
            setInfo(await read())
          }
        } catch (error) {
          setFailure(error.message)
        } finally {
          setBusy(false)
        }
      }
      async function pick() {
        let picked
        try {
          picked = await pickDirectory()
        } catch (error) {
          return setFailure(`O seletor de pastas não abriu (${error.message}). Cole o caminho da pasta abaixo.`)
        }
        if (picked) await choose(picked)
      }

      const recent = (info?.recent ?? []).filter((one) => one !== folder)
      const item = (key, text, onClick, detail) =>
        h('li', { key }, h('button', { type: 'button', className: 'dob-folder-item', disabled: busy, onClick, title: detail || undefined }, h(FolderIcon), h('span', null, text), detail ? h('small', null, detail) : null))
      const view = open
        ? h(
            'div',
            { key: 'menu', ref: menu, className: 'dob-folder-menu', role: 'dialog', 'aria-label': 'Pasta da conversa', style: place ?? undefined },
            h('h2', null, 'Pasta desta conversa'),
            h('p', { className: 'dob-folder-path', 'data-empty': folder ? undefined : true }, where),
            info?.canChoose
              ? [
                  h(
                    'ul',
                    { key: 'list', className: 'dob-folder-list' },
                    pickDirectory ? item('pick', busy ? 'Abrindo…' : 'Escolher pasta…', pick) : null,
                    recent.map((one) => item(one, folderName(one) || one, () => choose(one), one)),
                    folder ? item('none', 'Sem pasta', () => choose(null)) : null,
                  ),
                  h(
                    'form',
                    {
                      key: 'typed',
                      className: 'dob-folder-typed',
                      onSubmit: (event) => {
                        event.preventDefault()
                        if (typed.trim()) choose(typed.trim())
                      },
                    },
                    h('input', { type: 'text', value: typed, disabled: busy, placeholder: 'Colar o caminho da pasta', 'aria-label': 'Caminho da pasta', spellCheck: false, autoComplete: 'off', onChange: (event) => setTyped(event.currentTarget.value) }),
                    h('button', { type: 'submit', disabled: busy || !typed.trim() }, 'Usar'),
                  ),
                  h('p', { key: 'note', className: 'dob-folder-note' }, 'Vale para esta conversa. Uma conversa nova começa sem pasta.'),
                ]
              : info?.known
                ? h('p', { className: 'dob-folder-note' }, 'Esta conversa já começou, e a pasta de uma conversa não muda. Para outro projeto, abra uma conversa nova e escolha a pasta antes da primeira mensagem.')
                : null,
            failure ? h('p', { className: 'dob-folder-note', role: 'alert' }, failure) : null,
          )
        : null
      // Two siblings with no wrapper: the button sits in the tool row as the Harness's own controls do.
      return [
        h(
          'button',
          {
            key: 'button',
            ref: button,
            type: 'button',
            className: 'dob-folder',
            'data-empty': folder ? undefined : true,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': `Pasta da conversa: ${label}`,
            title: where,
            onClick: toggle,
          },
          h(FolderIcon),
          h('span', { className: 'dob-folder-name' }, label),
          h('span', { className: 'dob-folder-caret' }, h(ChevronIcon)),
        ),
        // Outside the docked composer, which would clip it: the slot's contract asks for the page body.
        view && ReactDOM?.createPortal && typeof document !== 'undefined' ? ReactDOM.createPortal(view, document.body, 'menu') : view,
      ]
    }

    /** The bytes of a text in base64. */
    function fromBase64(text) {
      const binary = atob(text)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return bytes
    }
    /** Whole audios kept to listen again without spending credit. */
    const REPLAYS = 8

    /**
     * The MediaSource that plays streamed MP3 in this browser: the usual one (desktop, Android) or
     * ManagedMediaSource, the only one the iPhone has (iOS 17.1 onward; Chrome on the iPhone uses the same
     * engine). null when none plays MP3: then speech goes in whole segments. On 2026-11-02 voice mode on
     * the iPhone listened and transcribed but did not speak: `new MediaSource()` does not exist there.
     */
    function streamingSource(scope = globalThis) {
      for (const name of ['MediaSource', 'ManagedMediaSource']) {
        const Source = scope[name]
        if (typeof Source === 'function' && Source.isTypeSupported?.('audio/mpeg')) return () => new Source()
      }
      return null
    }
    /** The browser refused to play without a tap from the person (autoplay rule). */
    const blockedPlay = (error) => error?.name === 'NotAllowedError'
    /** One tenth of a second of silence (WAV, 8 kHz, mono), to unlock sound without playing anything. */
    function silentWav() {
      const samples = 800
      const bytes = new Uint8Array(44 + samples * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => [...value].forEach((char, i) => (bytes[at + i] = char.charCodeAt(0)))
      text(0, 'RIFF')
      view.setUint32(4, 36 + samples * 2, true)
      text(8, 'WAVEfmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, 8000, true)
      view.setUint32(28, 16000, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      text(36, 'data')
      view.setUint32(40, samples * 2, true)
      return `data:audio/wav;base64,${toBase64(bytes.buffer)}`
    }

    /** Adjusts an <audio> for voice: speed without changing pitch, and no AirPlay (ManagedMediaSource requires it). */
    function voiceAudio(audio, src, speed) {
      audio.disableRemotePlayback = true
      audio.defaultPlaybackRate = speed
      audio.playbackRate = speed
      audio.preservesPitch = true
      audio.src = src
      return audio
    }

    /**
     * An MP3 audio stream: each piece goes to the MediaSource as soon as it arrives, and the <audio> starts
     * playing with the first one, at the given speed, without changing pitch. finish() says nothing more is
     * coming; the end of the audio calls onEnded. Serves "Ouvir" and each voice-mode reply. If the browser
     * refuses the sound without a tap, it calls onBlocked, and retry() tries again (inside the tap).
     * audio: the voice mode's <audio>, a single one for the conversation (the iPhone unlocks sound per
     * element, with a tap); it is only taken when this reply starts playing, and until then the pieces wait.
     */
    function createMp3Stream({ audio = null, makeAudio, makeMedia, mediaUrl, speed = 1, held = false, onPlaying = () => {}, onEnded = () => {}, onError = () => {}, onBlocked = onError }) {
      audio ??= makeAudio()
      const queue = []
      const chunks = []
      let media = null
      let src = null
      let buffer = null
      let started = false
      let finished = false
      const pump = () => {
        if (!buffer || buffer.updating) return
        if (queue.length) return buffer.appendBuffer(queue.shift())
        if (finished && media.readyState === 'open') media.endOfStream()
      }
      /** Attaches a new MediaSource to the <audio> and starts feeding it. */
      const attach = () => {
        media = makeMedia()
        src = mediaUrl(media)
        media.addEventListener(
          'sourceopen',
          () => {
            buffer = media.addSourceBuffer('audio/mpeg')
            buffer.addEventListener('updateend', pump)
            pump()
          },
          { once: true },
        )
        voiceAudio(audio, src, speed)
        audio.onplaying = () => onPlaying()
        audio.onended = () => onEnded()
        audio.onerror = () => onError(new Error('O áudio não tocou.'))
      }
      const play = () => Promise.resolve(audio.play()).catch((error) => (blockedPlay(error) ? onBlocked(error) : onError(error)))
      const begin = () => {
        if (started || held || !chunks.length) return
        started = true
        attach()
        play()
      }
      return {
        get src() {
          return src
        },
        audio,
        chunks,
        get started() {
          return started
        },
        push(bytes) {
          queue.push(bytes)
          chunks.push(bytes)
          pump()
          begin()
        },
        /** The end of a segment: in streaming nothing changes, the audio just goes on. */
        cut() {},
        /** Tries to play again after a block; called inside a tap from the person. */
        retry() {
          if (started) play()
        },
        /** While held, the audio gathers the pieces and only plays when released: the voice-mode queue. */
        release() {
          held = false
          if (finished && !chunks.length) return onEnded()
          begin()
        },
        /** Held again, if it has not played yet: news that waits for the person to stop talking. */
        hold() {
          if (!started) held = true
        },
        finish() {
          finished = true
          // With no piece there is nothing to play: it ends at once (or when released).
          if (!chunks.length) return held ? undefined : onEnded()
          pump()
        },
        stop() {
          // One that has not played yet does not touch the <audio>: it may be holding another reply.
          if (!started) return
          audio.onended = audio.onerror = audio.onplaying = null
          audio.pause()
        },
      }
    }

    /**
     * The same reply without streaming, for a browser that does not play MP3 through MediaSource: the
     * pieces of each segment (one sentence or more, until the provider marks its end with cut()) become a
     * file, which plays whole; the segments play in order, in the same <audio> (unlocked by one tap, valid
     * for all). Same interface as createMp3Stream.
     */
    function createMp3Clips({ audio: shared = null, makeAudio, toUrl, revoke, speed = 1, held = false, onPlaying = () => {}, onEnded = () => {}, onError = () => {}, onBlocked = onError }) {
      const chunks = []
      const ready = []
      let piece = []
      let audio = null
      let playing = null
      let started = false
      let finished = false
      let stopped = false
      let over = false
      const end = () => {
        if (over) return
        over = true
        onEnded()
      }
      const play = () => Promise.resolve(audio.play()).catch((error) => (blockedPlay(error) ? onBlocked(error) : onError(error)))
      const next = () => {
        if (stopped || held || playing) return
        if (!ready.length) return finished ? end() : undefined
        playing = ready.shift()
        // The voice mode's <audio> (or its own) is only taken now, when this reply starts playing.
        audio ??= shared ?? makeAudio()
        audio.onplaying = () => onPlaying()
        audio.onerror = () => {
          stop()
          onError(new Error('O áudio não tocou.'))
        }
        audio.onended = () => {
          revoke(playing)
          playing = null
          next()
        }
        voiceAudio(audio, playing, speed)
        started = true
        play()
      }
      function stop() {
        stopped = true
        // Only touches the <audio> if it is playing a segment of this reply: it may belong to another one.
        if (audio && playing) {
          audio.onended = audio.onerror = audio.onplaying = null
          audio.pause()
        }
        if (playing) revoke(playing)
        playing = null
        ready.splice(0).forEach(revoke)
      }
      const cut = () => {
        if (!piece.length) return
        ready.push(toUrl(piece))
        piece = []
        next()
      }
      return {
        src: null,
        get audio() {
          return audio
        },
        chunks,
        get started() {
          return started
        },
        push(bytes) {
          piece.push(bytes)
          chunks.push(bytes)
        },
        cut,
        retry() {
          if (playing) play()
        },
        release() {
          held = false
          next()
        },
        hold() {
          if (!started) held = true
        },
        finish() {
          finished = true
          // What arrived without the end marked (the connection dropped) plays anyway.
          cut()
          next()
        },
        stop,
      }
    }

    /**
     * Whoever plays the bots' voice: one audio at a time on the whole screen. Each button reads its state
     * from here: 'parado', 'carregando', 'tocando' or 'erro' (with the message). The bot's speed applies
     * when playing, without changing pitch.
     *
     * Streaming (2026-11-01): the Host gives an address with a single-use token, the screen talks directly
     * to the provider and plays each MP3 piece as soon as it arrives (MediaSource), without waiting for the
     * whole audio. The provider marks the end of each segment (is_final_audio_for_turn). Without streaming
     * (provider without streaming, or browser without MediaSource for MP3), the Host sends the reply in
     * whole pieces, and the next one is requested while the current one plays. Audio that finished whole is
     * kept: listening again costs no credit.
     */
    function createSpeaker({
      fetchImpl = (...args) => fetch(...args),
      makeAudio = () => new Audio(),
      makeSocket = (url) => new WebSocket(url),
      makeMedia = () => streamingSource()(),
      canStream = () => typeof WebSocket !== 'undefined' && Boolean(streamingSource()),
      toUrl = (bytes, type = 'audio/mpeg') => URL.createObjectURL(new Blob(Array.isArray(bytes) ? bytes : [bytes], { type })),
      mediaUrl = (media) => URL.createObjectURL(media),
      revoke = (url) => URL.revokeObjectURL(url),
    } = {}) {
      const IDLE = { state: 'parado', message: '' }
      const listeners = new Set()
      const states = new Map()
      const replays = new Map()
      let current = null
      const set = (key, state, message = '') => {
        if (state === 'parado') states.delete(key)
        else states.set(key, { state, message })
        for (const listener of [...listeners]) listener()
      }
      async function ask(body) {
        const response = await fetchImpl(apiUrl('api/open-bots/speak'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const answer = await readJson(response)
        if (!response.ok) throw new Error(answer.error ?? `HTTP ${response.status}`)
        return answer
      }
      const fetchPart = (request, part) => ask({ ...request, part })
      function remember(key, chunks, speed) {
        const old = replays.get(key)
        if (old) revoke(old.url)
        replays.delete(key)
        replays.set(key, { url: toUrl(chunks), speed })
        while (replays.size > REPLAYS) {
          const [oldest, entry] = replays.entries().next().value
          revoke(entry.url)
          replays.delete(oldest)
        }
      }
      function stop() {
        if (!current) return
        const { key, audio, urls, done, stream } = current
        current = null
        audio?.pause()
        done?.()
        urls.forEach(revoke)
        if (stream?.src) revoke(stream.src)
        set(key, 'parado')
      }
      /** Plays as a stream: each MP3 piece goes to the MediaSource as soon as it arrives from the provider. */
      function playStream(run, body) {
        return new Promise((resolve, reject) => {
          const { url, voice, texts } = body.stream
          const speed = Number(body.speed) || 1
          let finals = 0
          let socket = null
          const close = () => {
            if (!socket) return
            socket.onmessage = socket.onclose = socket.onerror = null
            try {
              socket.close()
            } catch {}
            socket = null
          }
          const fail = (message) => {
            close()
            reject(new Error(message))
          }
          run.done = () => {
            close()
            resolve()
          }
          const complete = () => finals >= texts.length
          const player = createMp3Stream({
            makeAudio,
            makeMedia,
            mediaUrl,
            speed,
            onPlaying: () => current === run && set(run.key, 'tocando'),
            onEnded: () => {
              close()
              if (complete()) remember(run.key, player.chunks, speed)
              resolve()
            },
            onError: (error) => fail(error?.message ?? 'O áudio não tocou.'),
          })
          // The stream address only exists when it starts playing: it is read on stop.
          run.stream = player
          run.audio = player.audio
          socket = makeSocket(url)
          socket.onopen = () => {
            socket.send(JSON.stringify({ voices: [voice], context_id: 'ouvir' }))
            texts.forEach((text, index) => socket.send(JSON.stringify({ inputs: [{ text, voice_id: voice, new_turn: index === 0 }], flush: true, context_id: 'ouvir' })))
          }
          socket.onmessage = (event) => {
            let message
            try {
              message = JSON.parse(event.data)
            } catch {
              return
            }
            if (message.audio) player.push(fromBase64(message.audio))
            else if (message.is_final_audio_for_turn) {
              finals += 1
              if (complete()) {
                close()
                player.finish()
              }
            } else if (message.error) fail(`A voz não veio: ${message.message ?? message.error}`)
          }
          socket.onclose = () => {
            if (!complete()) fail('A conexão com o serviço de voz caiu antes do fim.')
          }
          socket.onerror = () => {}
        })
      }
      function playOne(run, url, speed) {
        return new Promise((resolve, reject) => {
          const audio = voiceAudio(makeAudio(), url, speed)
          run.audio = audio
          run.done = resolve
          audio.onended = resolve
          audio.onerror = () => reject(new Error('O áudio não tocou.'))
          Promise.resolve(audio.play()).then(() => current === run && set(run.key, 'tocando'), reject)
        })
      }
      async function play(key, request) {
        stop()
        const run = { key, audio: null, done: null, urls: [] }
        current = run
        set(key, 'carregando')
        try {
          // Already heard in full: plays the stored one, without asking again.
          const saved = replays.get(key)
          if (saved) {
            await playOne(run, saved.url, saved.speed)
            if (current === run) stop()
            return
          }
          if (canStream()) {
            const body = await ask({ ...request, stream: true })
            if (current !== run) return
            if (body.stream) {
              await playStream(run, body)
              if (current === run) stop()
              return
            }
          }
          let next = fetchPart(request, 0)
          const chunks = []
          let speed = 1
          while (next) {
            const body = await next
            if (current !== run) return
            next = body.part + 1 < body.parts ? fetchPart(request, body.part + 1) : null
            // The next piece may fail while this one plays: the error shows up when its turn comes.
            next?.catch(() => {})
            const bytes = fromBase64(body.audio)
            chunks.push(bytes)
            speed = Number(body.speed) || 1
            const url = toUrl(bytes, body.mime || 'audio/mpeg')
            run.urls.push(url)
            await playOne(run, url, speed)
            if (current !== run) return
          }
          remember(key, chunks, speed)
          stop()
        } catch (error) {
          if (current !== run) return
          stop()
          set(key, 'erro', error?.message ?? String(error))
        }
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        stateOf: (key) => states.get(key) ?? IDLE,
        /** Plays, or stops if this same audio is already playing or loading. */
        toggle(key, request) {
          if (current?.key === key) return stop()
          play(key, request)
        },
        stop,
      }
    }

    const SpeakerIcon = () =>
      Icon({ size: 15, path: [h('path', { key: 'b', d: 'M2.5 6.2h2.3L8 3.5v9L4.8 9.8H2.5z' }), h('path', { key: 'w', d: 'M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.5 3.8a6 6 0 0 1 0 8.4' })] })
    const StopIcon = () => h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true }, h('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.5 }))
    const SpinIcon = () => Icon({ size: 15, path: h('path', { d: 'M8 2.5a5.5 5.5 0 1 1-5.5 5.5' }) })

    /** The style of "Ouvir" in the reply's action row: same size and colors as its official buttons. */
    const LISTEN_CSS = `
.dob-listen{display:inline-flex;align-items:center;justify-content:center;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;border:none;border-radius:var(--dsw-radius-sm);background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dob-listen svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}
.dob-listen:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dob-listen:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-listen[data-state="tocando"],.dob-listen[data-state="carregando"]{color:var(--dsw-alias-label-primary)}
.dob-listen[data-state="erro"]{color:var(--dsw-alias-state-warn-label)}
.dob-listen[data-state="carregando"] svg{animation:dob-spin .9s linear infinite}
@keyframes dob-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.dob-listen[data-state="carregando"] svg{animation:none}}
`

    /**
     * "Ouvir" on each reply (official slot conversation.chat.assistant-actions): plays the reply in the
     * bot's voice, or in the default voice in an ordinary conversation, and the same button stops it.
     * Without a speaking voice service (with a key), it does not appear.
     */
    function ListenAction({ messageId, sessionId, store, speaker }) {
      const bot = React.useSyncExternalStore(store.subscribe, () => store.botForSession(sessionId))
      const speaks = React.useSyncExternalStore(store.subscribe, () => store.getSnapshot().speaks)
      const status = React.useSyncExternalStore(speaker.subscribe, () => speaker.stateOf(messageId))
      if (!speaks || !messageId) return null
      const active = status.state === 'tocando' || status.state === 'carregando'
      const label = active ? 'Parar' : status.state === 'erro' ? `Ouvir de novo (falhou: ${status.message})` : bot ? `Ouvir na voz de ${bot.name}` : 'Ouvir em voz alta'
      return h(
        'button',
        // The label already changes (Ouvir/Parar): adding aria-pressed as well would make the screen reader
        // say "Parar, pressionado".
        { type: 'button', className: 'dob-listen', 'aria-label': label, title: label, 'data-state': status.state, onClick: () => speaker.toggle(messageId, { sessionId, messageId }) },
        status.state === 'carregando' ? h(SpinIcon) : status.state === 'tocando' ? h(StopIcon) : h(SpeakerIcon),
      )
    }

    const SPEEDS = [0.75, 1, 1.25, 1.5, 2]
    const speedLabel = (speed) => `${String(speed).replace('.', ',')}x${speed === 1 ? ' (normal)' : ''}`

    /** What each part of the persona is for, by the part's id on the host (persona.js). */
    const PERSONA_HELP = {
      quem: 'Quem o bot é: idade, temperamento, valores, opinião.',
      fala: 'O jeito de falar: tamanho das frases, tom, o que nunca diz.',
      situacoes:
        'Uma linha por situação: quando a pessoa cumprimenta, pede uma tarefa, desabafa, pergunta do bot, pede algo vago ou pede algo que vai dar errado. É a parte que mais muda o comportamento.',
      trabalho: 'Procedimentos do ofício: o que fazer antes, durante e depois de uma tarefa.',
      livre: 'Persona escrita antes de existirem as partes. Continua valendo; passe o texto para os campos acima quando quiser.',
    }

    /**
     * The bot's persona in the settings: one field for each part, with its room, and one button that
     * saves what changed. The free text only shows for a bot that has it. Until 0.2.6 the persona
     * was nowhere on the screen: only the bot itself, or a hand on the file, could change it.
     */
    function PersonaField({ bot, store, regionId, disabled }) {
      const [persona, setPersona] = React.useState({ loading: true })
      const [drafts, setDrafts] = React.useState({})
      const [message, setMessage] = React.useState({ text: '', error: false })
      const [saving, setSaving] = React.useState(false)
      React.useEffect(() => {
        let live = true
        Promise.resolve()
          .then(() => store.act('persona', { id: bot.id }))
          .then(
            (value) => live && (setPersona(value ? { value } : { error: 'o plugin não devolveu a persona' }), setDrafts({})),
            (error) => live && setPersona({ error: error.message }),
          )
        return () => {
          live = false
        }
      }, [bot.id, store])

      if (persona.error) return h('div', { className: 'dob-field' }, h('p', { className: 'dob-help dob-error' }, `Não consegui ler a persona: ${persona.error}`))
      if (!persona.value) return h('div', { className: 'dob-field' }, h('p', { className: 'dob-help' }, 'Carregando a persona…'))

      const fields = [...persona.value.parts, ...(persona.value.livre.text ? [{ ...persona.value.livre, title: 'Texto livre (formato antigo)' }] : [])]
      const textOf = (part) => drafts[part.id] ?? part.text
      const changed = fields.filter((part) => textOf(part).trim() !== part.text)
      const over = fields.some((part) => textOf(part).trim().length > part.limit)

      async function save() {
        setSaving(true)
        setMessage({ text: 'Guardando a persona…', error: false })
        try {
          for (const part of changed) {
            const result = await store.act('setPersonaPart', { id: bot.id, parte: part.id, texto: textOf(part), motivo: 'editada no painel' })
            // Each saved part leaves the drafts, so a failure on the next one keeps only what is not saved yet.
            setPersona({ value: result.persona })
            setDrafts((current) => {
              const { [part.id]: _saved, ...rest } = current
              return rest
            })
          }
          setMessage({ text: 'Persona guardada. Vale a partir da próxima mensagem.', error: false })
        } catch (error) {
          setMessage({ text: error.message, error: true })
        } finally {
          setSaving(false)
        }
      }

      return h(
        'div',
        { className: 'dob-field dob-persona' },
        fields.map((part) => {
          const size = textOf(part).trim().length
          const fieldId = `${regionId}-persona-${part.id}`
          return h(
            'div',
            { key: part.id, className: 'dob-persona-part' },
            h('label', { className: 'dob-persona-title', htmlFor: fieldId }, part.title),
            h('p', { className: 'dob-help' }, PERSONA_HELP[part.id] ?? ''),
            h('textarea', {
              id: fieldId,
              className: 'dob-input',
              rows: part.id === 'situacoes' ? 6 : 3,
              value: textOf(part),
              disabled: disabled || saving,
              onChange: (event) => {
                const value = event.currentTarget.value
                setDrafts((current) => ({ ...current, [part.id]: value }))
              },
            }),
            h('p', { className: `dob-help${size > part.limit ? ' dob-error' : ''}` }, `${size} de ${part.limit} caracteres`),
          )
        }),
        h(
          'div',
          { className: 'dob-inline' },
          h('button', { type: 'button', className: 'dob-secondary', disabled: disabled || saving || !changed.length || over, onClick: save }, saving ? 'Guardando…' : 'Guardar persona'),
          h('span', { className: `dob-status${message.error ? ' dob-error' : ''}`, role: 'status' }, over ? 'Um campo passou do tamanho.' : message.text),
        ),
      )
    }

    /** The bot's voice in the settings: the voice (the cast first), the speed and a sample to listen to. */
    function VoiceField({ bot, store, regionId, disabled }) {
      const [options, setOptions] = React.useState({ loading: true })
      const [message, setMessage] = React.useState({ text: '', error: false })
      const [saving, setSaving] = React.useState(false)
      const speaker = store.speaker
      // One sample per voice: switching voice stops the previous sample, and "Ouvir" plays the new one.
      const sampleKey = `amostra:${bot.id}:${options.value?.current?.id ?? ''}`
      const status = React.useSyncExternalStore(speaker?.subscribe ?? noSubscribe, () => speaker?.stateOf(sampleKey))
      const load = React.useCallback(() => {
        let live = true
        store.voices(bot.id).then(
          (value) => live && setOptions({ value }),
          (error) => live && setOptions({ error: error.message }),
        )
        return () => {
          live = false
        }
      }, [store, bot.id])
      React.useEffect(load, [load])
      React.useEffect(() => () => speaker?.stateOf(sampleKey).state !== 'parado' && speaker?.stop(), [speaker, sampleKey])
      if (options.error) return h('p', { className: 'dob-help dob-warn' }, options.error)
      const value = options.value
      async function save(fields, label) {
        setSaving(true)
        setMessage({ text: `${label}…`, error: false })
        try {
          await store.act('setVoice', { id: bot.id, ...fields, motivo: 'escolhida no painel' })
          setMessage({ text: 'Salvo.', error: false })
          load()
        } catch (error) {
          setMessage({ text: error.message, error: true })
        } finally {
          setSaving(false)
        }
      }
      const voice = value?.current
      const listed = !value || !voice || value.voices.some((item) => item.id === voice.id)
      const optionOf = (item) => h('option', { key: item.id, value: item.id }, item.usedBy ? `${item.name} · usada por ${item.usedBy}` : item.name)
      const cast = value?.voices.filter((item) => item.cast) ?? []
      const others = value?.voices.filter((item) => !item.cast) ?? []
      const speeds = voice && !SPEEDS.includes(voice.speed) ? [...SPEEDS, voice.speed].sort((a, b) => a - b) : SPEEDS
      const playing = status?.state === 'tocando' || status?.state === 'carregando'
      const off = disabled || saving || !value
      return h(
        'div',
        { className: 'dob-field' },
        h(
          'div',
          { className: 'dob-inline' },
          h(
            'select',
            {
              id: `${regionId}-voz`,
              className: 'dob-select',
              value: voice?.id ?? '',
              disabled: off,
              onChange: (event) => save({ voice: event.currentTarget.value }, 'Trocando a voz'),
            },
            value
              ? [
                  listed ? null : h('option', { key: 'fora', value: voice.id }, `${voice.name || voice.id} (fora da conta)`),
                  cast.length && others.length ? h('optgroup', { key: 'elenco', label: 'Elenco' }, cast.map(optionOf)) : cast.map(optionOf),
                  others.length ? h('optgroup', { key: 'outras', label: 'Outras vozes da conta' }, others.map(optionOf)) : null,
                ]
              : h('option', { value: '' }, 'Carregando vozes…'),
          ),
          h(
            'select',
            {
              className: 'dob-select dob-speed',
              'aria-label': 'Velocidade da voz',
              value: voice ? String(voice.speed) : '1',
              disabled: off,
              onChange: (event) => save({ speed: Number(event.currentTarget.value) }, 'Trocando a velocidade'),
            },
            speeds.map((speed) => h('option', { key: speed, value: String(speed) }, speedLabel(speed))),
          ),
          speaker
            ? h(
                'button',
                { type: 'button', className: 'dob-secondary', disabled: off, onClick: () => speaker.toggle(sampleKey, { sample: { botId: bot.id, voice: voice?.id } }) },
                playing ? h(StopIcon) : h(SpeakerIcon),
                playing ? 'Parar' : 'Ouvir',
              )
            : null,
        ),
        h(
          'p',
          { className: `dob-help${message.error || status?.state === 'erro' ? ' dob-error' : ''}`, role: 'status' },
          message.text || (status?.state === 'erro' ? status.message : value ? `Pela ${value.provider.name}. Na conversa por voz, o bot escreve para ser falado. No "Ouvir" da resposta, a voz lê as palavras como estão escritas, sem emojis.` : ''),
        ),
        value ? h(MoreVoices, { bot, store, provider: value.provider, disabled: off, onChanged: load }) : null,
      )
    }

    /**
     * A sample player for the voice list: only one plays at a time, nothing plays by itself and everything
     * stops when the list goes away. play(key, source) receives an address or a function that returns it.
     */
    function usePreviewPlayer() {
      const [playing, setPlaying] = React.useState('')
      const audioRef = React.useRef(null)
      // The turn of each request: a sample that finishes loading after another click does not play.
      const turnRef = React.useRef(0)
      const stop = React.useCallback(() => {
        turnRef.current += 1
        audioRef.current?.pause()
        audioRef.current = null
        setPlaying('')
      }, [])
      React.useEffect(() => stop, [stop])
      const toggle = React.useCallback(
        async (key, source) => {
          if (playing === key) return stop()
          stop()
          const turn = turnRef.current
          setPlaying(key)
          try {
            const src = typeof source === 'function' ? await source() : source
            if (turnRef.current !== turn) return
            const audio = new Audio(src)
            audioRef.current = audio
            audio.onended = () => audioRef.current === audio && stop()
            await audio.play()
          } catch {
            stop()
          }
        },
        [playing, stop],
      )
      return { playing, toggle, stop }
    }

    const genderLabel = (value) => ({ female: 'feminina', male: 'masculina', neutral: 'neutra' })[value] ?? value
    const ageLabel = (value) => ({ young: 'jovem', middle_aged: 'meia-idade', old: 'madura' })[value] ?? value
    // The library labels come in English; the common ones become Portuguese (agreeing with "voz", which is feminine).
    const accentLabel = (value) => ({ brazilian: 'brasileira', 'pt-brazilian': 'brasileira', european: 'de Portugal', portuguese: 'de Portugal', american: 'americana', british: 'britânica', spanish: 'espanhola', latin: 'latina' })[value] ?? value
    const styleLabel = (value) => ({ calm: 'calma', casual: 'descontraída', confident: 'confiante', deep: 'grave', warm: 'calorosa', professional: 'profissional', young: 'jovial', serious: 'séria', soft: 'suave', energetic: 'enérgica', hyped: 'animada', cute: 'meiga', friendly: 'simpática', formal: 'formal', husky: 'rouca', smooth: 'suave', whispery: 'sussurrada', raspy: 'áspera', bright: 'brilhante', mature: 'madura' })[value] ?? value
    const rateLabel = (rate) => `custa ${String(rate).replace('.', ',')}x`
    /** With "Mais vozes" open, the list of what the bot found or created is re-read at this interval. */
    const REFRESH_MORE_MS = 15_000

    /**
     * "Mais vozes" in the bot's settings: search the provider's library and create by description. It is
     * the same thing the bot does through the conversation (bot_voice): the voices it found and the previews
     * it created show up here, for the user to listen to and choose. Listening and searching are free;
     * whatever spends credit or takes a slot says so on the button.
     */
    function MoreVoices({ bot, store, provider, disabled, onChanged }) {
      const [open, setOpen] = React.useState(false)
      const [mode, setMode] = React.useState('biblioteca')
      const [state, setState] = React.useState({ found: null, previews: [], description: '' })
      const [query, setQuery] = React.useState('')
      const [gender, setGender] = React.useState('')
      const [describe, setDescribe] = React.useState('')
      const [sample, setSample] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [note, setNote] = React.useState({ text: '', error: false })
      const player = usePreviewPlayer()
      const urls = React.useRef(new Map())
      const regionId = `dob-mais-vozes-${bot.id}`
      // Previews play from a local address, made once per preview and undone on close.
      React.useEffect(
        () => () => {
          for (const url of urls.current.values()) URL.revokeObjectURL?.(url)
          urls.current.clear()
        },
        [],
      )
      const refresh = React.useCallback(async () => {
        try {
          const value = await store.act('voicePreviews', { id: bot.id })
          setState({ found: value?.found ?? null, previews: value?.previews ?? [], description: value?.description ?? '' })
          return value
        } catch (error) {
          setNote({ text: error.message, error: true })
        }
      }, [store, bot.id])
      React.useEffect(() => {
        if (!open) return player.stop()
        // On opening with previews waiting for a choice, shows their tab.
        refresh().then((value) => value?.previews?.length && setMode('criar'))
        // The bot may search or create previews through the conversation while the section is open.
        const timer = setInterval(refresh, REFRESH_MORE_MS)
        return () => clearInterval(timer)
      }, [open, refresh])

      async function run(label, task, done) {
        setBusy(label)
        setNote({ text: `${label}…`, error: false })
        try {
          const result = await task()
          setNote({ text: done(result), error: false })
        } catch (error) {
          setNote({ text: error.message, error: true })
        } finally {
          setBusy('')
        }
      }
      const search = (event) => {
        event.preventDefault()
        run(
          'Buscando',
          async () => {
            const found = await store.act('voiceLibrary', { id: bot.id, busca: query, genero: gender })
            setState((current) => ({ ...current, found }))
            return found
          },
          (found) => (found.voices.length ? `${found.voices.length} vozes. Ouça antes de usar; ouvir não gasta nada.` : 'Nenhuma voz com essa busca. Tente outras palavras.'),
        )
      }
      const adopt = (voice) =>
        run(
          'Trocando a voz',
          async () => {
            player.stop()
            await store.act('voiceAdopt', { id: bot.id, voice: voice.id })
            onChanged()
          },
          () => `${bot.name} agora fala com a voz ${voice.name}.${voice.rate > 1 ? ` Ela ${rateLabel(voice.rate)} por caractere.` : ''}`,
        )
      const design = (event) => {
        event.preventDefault()
        run(
          'Gerando as prévias',
          async () => {
            player.stop()
            await store.act('voiceDesign', { id: bot.id, descricao: describe, amostra: sample })
            for (const url of urls.current.values()) URL.revokeObjectURL?.(url)
            urls.current.clear()
            await refresh()
          },
          () => 'Prévias prontas. Ouça e escolha uma; elas valem por 30 minutos.',
        )
      }
      const keep = (preview) =>
        run(
          'Salvando a voz',
          async () => {
            player.stop()
            await store.act('voiceKeep', { id: bot.id, previa: preview.n })
            onChanged()
            await refresh()
          },
          () => `Voz salva na conta e em uso por ${bot.name}.`,
        )
      const previewSource = (preview) => async () => {
        const key = `${preview.at}:${preview.n}`
        const known = urls.current.get(key)
        if (known) return known
        const { audio, mime } = await store.act('voicePreview', { id: bot.id, previa: preview.n })
        const url = URL.createObjectURL(new Blob([fromBase64(audio)], { type: mime }))
        urls.current.set(key, url)
        return url
      }
      const off = disabled || Boolean(busy)
      const listen = (key, source, label) =>
        h(
          'button',
          { type: 'button', className: 'dob-quiet dob-voice-listen', disabled: !source, 'aria-label': `${player.playing === key ? 'Parar' : 'Ouvir'} ${label}`, onClick: () => player.toggle(key, source) },
          player.playing === key ? h(StopIcon) : h(SpeakerIcon),
          player.playing === key ? 'Parar' : 'Ouvir',
        )
      const voiceRow = (voice) => {
        const about = [genderLabel(voice.gender), ageLabel(voice.age), accentLabel(voice.accent), styleLabel(voice.descriptive)].filter(Boolean).join(' · ')
        return h(
          'li',
          { key: voice.id, className: 'dob-more-row' },
          h(
            'span',
            { className: 'dob-more-text' },
            h('span', { className: 'dob-more-name' }, voice.name, voice.rate > 1 ? h('span', { className: 'dob-more-tag dob-warn' }, rateLabel(voice.rate)) : null, voice.owned ? h('span', { className: 'dob-more-tag' }, 'na conta') : null),
            about ? h('span', { className: 'dob-more-about' }, about) : null,
          ),
          h(
            'span',
            { className: 'dob-more-actions' },
            listen(`lib:${voice.id}`, voice.preview, voice.name),
            h('button', { type: 'button', className: 'dob-secondary', disabled: off, onClick: () => adopt(voice) }, 'Usar'),
          ),
        )
      }

      return h(
        'div',
        { className: 'dob-more' },
        h(
          'button',
          { type: 'button', className: 'dob-quiet dob-more-toggle', 'aria-expanded': open, 'aria-controls': regionId, onClick: () => setOpen((value) => !value) },
          open ? null : h(PlusIcon),
          open ? 'Fechar mais vozes' : 'Mais vozes',
        ),
        open
          ? h(
              'div',
              { id: regionId, className: 'dob-more-body' },
              h(
                'div',
                { className: 'dob-more-modes', role: 'radiogroup', 'aria-label': 'Como achar a voz' },
                [
                  ['biblioteca', `Da biblioteca da ${provider.name}`],
                  ['criar', 'Criar por descrição'],
                ].map(([key, label]) =>
                  h('button', { key, type: 'button', role: 'radio', 'aria-checked': mode === key, className: `dob-more-mode${mode === key ? ' dob-on' : ''}`, onClick: () => setMode(key) }, label),
                ),
              ),
              mode === 'biblioteca'
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'form',
                      { className: 'dob-inline', onSubmit: search },
                      h('input', { className: 'dob-input dob-more-query', value: query, maxLength: 100, placeholder: 'em inglês: calm, narrator, deep…', 'aria-label': 'Buscar voz na biblioteca (em inglês)', onChange: (event) => setQuery(event.currentTarget.value) }),
                      h(
                        'select',
                        { className: 'dob-select dob-speed', value: gender, 'aria-label': 'Gênero da voz', onChange: (event) => setGender(event.currentTarget.value) },
                        h('option', { value: '' }, 'Qualquer'),
                        h('option', { value: 'feminina' }, 'Feminina'),
                        h('option', { value: 'masculina' }, 'Masculina'),
                      ),
                      h('button', { type: 'submit', className: 'dob-secondary', disabled: off }, 'Buscar'),
                    ),
                    state.found
                      ? h(
                          React.Fragment,
                          null,
                          h('p', { className: 'dob-help' }, state.found.query ? `Busca "${state.found.query}"${state.found.language ? `, em "${state.found.language}"` : ''}.` : `As mais usadas${state.found.language ? ` em "${state.found.language}"` : ''}.`, ' Usar uma voz da biblioteca não ocupa vaga da conta.'),
                          state.found.voices.length ? h('ul', { className: 'dob-more-list', 'aria-label': 'Vozes da biblioteca' }, state.found.voices.map(voiceRow)) : null,
                        )
                      : null,
                  )
                : h(
                    React.Fragment,
                    null,
                    h(
                      'form',
                      { className: 'dob-more-design', onSubmit: design },
                      h('label', { className: 'dob-help', htmlFor: `${regionId}-descricao` }, 'Como é a voz? Escreva em inglês: língua nativa e sotaque, gênero e idade, persona, emoção, timbre e ritmo.'),
                      h('textarea', {
                        id: `${regionId}-descricao`,
                        className: 'dob-input',
                        value: describe,
                        maxLength: 1000,
                        rows: 3,
                        placeholder: 'Native Brazilian Portuguese. Female, 30s. Warm, calm narrator. Soft timbre, relaxed pace.',
                        onChange: (event) => setDescribe(event.currentTarget.value),
                      }),
                      h('label', { className: 'dob-help', htmlFor: `${regionId}-amostra` }, 'Texto que as prévias falam (opcional, de 100 a 1000 caracteres).'),
                      h('textarea', { id: `${regionId}-amostra`, className: 'dob-input', value: sample, maxLength: 1000, rows: 2, onChange: (event) => setSample(event.currentTarget.value) }),
                      h('div', { className: 'dob-inline' }, h('button', { type: 'submit', className: 'dob-secondary', disabled: off || describe.trim().length < 20 }, busy === 'Gerando as prévias' ? 'Gerando…' : 'Gerar 3 prévias · gasta crédito')),
                    ),
                    state.previews.length
                      ? h(
                          React.Fragment,
                          null,
                          h('p', { className: 'dob-help' }, 'Prévias prontas. Salvar uma ocupa uma vaga de voz da conta.'),
                          h(
                            'ul',
                            { className: 'dob-more-list', 'aria-label': 'Prévias da voz' },
                            state.previews.map((preview) =>
                              h(
                                'li',
                                { key: preview.n, className: 'dob-more-row' },
                                h('span', { className: 'dob-more-text' }, h('span', { className: 'dob-more-name' }, `Prévia ${preview.n}`), h('span', { className: 'dob-more-about' }, `${Math.round(preview.seconds)} s`)),
                                h(
                                  'span',
                                  { className: 'dob-more-actions' },
                                  listen(`previa:${preview.n}`, previewSource(preview), `a prévia ${preview.n}`),
                                  h('button', { type: 'button', className: 'dob-secondary', disabled: off, onClick: () => keep(preview) }, 'Usar esta'),
                                ),
                              ),
                            ),
                          ),
                        )
                      : null,
                  ),
              h('p', { className: `dob-help${note.error ? ' dob-error' : ''}`, role: 'status' }, note.text),
            )
          : null,
      )
    }

    // ---- Voice conversation mode: the engine on the screen ------------------------------
    // Plan: docs/voice-mode.md. The screen talks directly to the provider (single-use tokens from the Host
    // part): the microphone goes as 16 kHz PCM to the live listening; the user's speech enters the bot's
    // conversation through the official path; the streamed reply is cut into sentences and spoken over a
    // single connection, with one context per reply. Speaking over the bot interrupts it.

    /** The provider closes the speech connection after 20 s without a message; the keep-alive goes every 10 s. */
    const KEEP_ALIVE_MS = 10000
    /** User words, while the bot speaks, that count as an interruption (a short noise does not). */
    const BARGE_WORDS = 2
    /** Minimum size of the segments after the first: the provider waits for about 40 characters to generate. */
    const MIN_PIECE = 40
    /** Samples per microphone piece: 100 ms at 16 kHz. */
    const MIC_CHUNK = 1600
    /** Wait before reopening a connection that dropped, while the mode is on. */
    const REOPEN_MS = 1500
    /**
     * Wait after a closed speech segment: if the person keeps going, the next segment goes along. It was
     * 0.7 s; users felt they were being cut off (2026-11-02). Added to the pause that closes the segment in
     * the listening (1.2 s, so the segment carries the whole sentence), the message goes out about 2.4 s
     * after the person stops talking.
     */
    const JOIN_MS = 1200
    /** Maximum wait for a segment that started and has not closed yet. */
    const HOLD_MS = 4000
    /** Time thinking with no text from the model before the screen warns that it is slow. */
    const SLOW_MS = 8000
    /**
     * After the bot goes quiet, for how long the transcription may still carry its voice (echo): the end of
     * the speech closes a few seconds later (2026-11-02: the echo arrived about 3 s after it stopped). It
     * only discards what repeats the bot; a reply with new words goes through.
     */
    const ECHO_TAIL_MS = 4000
    /**
     * The microphone's volume barrier while the bot speaks: only sound with at least half the strength of
     * the person's voice (measured while they speak) goes through to the listening. The bot's voice that
     * leaks into the microphone, even from headphones, arrives much weaker; the person speaking over it
     * goes through and interrupts as before.
     */
    const GATE_SHARE = 0.5
    /** Sound below this (average strength over 100 ms) is silence or noise, and does not count as voice. */
    const VOICE_FLOOR = 0.01
    /** The voice strength before the person's is measured: that of ordinary speech near the microphone. */
    const VOICE_START = 0.05
    /**
     * The sound must also be much stronger than the recent leak: if the device ignores the request to turn
     * off automatic gain, the leak grows little by little (within a few seconds it cut off the bot's speech
     * on the iPhone); the person's voice comes in all at once, above it.
     */
    const LEAK_RATIO = 2
    /** After passing, the barrier stays open for a moment: the ends and starts of syllables are weaker. */
    const GATE_HOLD_MS = 500
    /** The barrier carries on for a moment after the bot goes quiet: the rest of its voice may still be in the air. */
    const GATE_TAIL_MS = 800
    /** For how long what the bot said serves to recognize the echo. */
    const ECHO_MEMORY_MS = 90000

    /** Words of someone who wants to interrupt (already without accents and with repeated letters reduced). */
    const STOP_WORDS = new Set(['para', 'pare', 'espera', 'pera', 'chega', 'calma', 'stop'])
    /** The words of a text: no accents or punctuation, repeated letters reduced ("Ééé" becomes "e"). */
    const plainWords = (text) =>
      (String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) ?? []).map((word) => word.replace(/(.)\1+/g, '$1'))
    /** By the first 4 letters, "errado" and "errada" (masculine and feminine "wrong") match. */
    const stem = (word) => word.slice(0, 4)
    /**
     * Is the transcript the bot's voice coming back through the microphone? On an iPhone, on 2026-11-02:
     * - without headphones, a sentence the bot had just spoken came back as user speech, with slightly
     *   different wording, and the bot answered itself;
     * - with headphones, the start of replies (for example "Well, the plan...") came back as "Weeell..."
     *   and "Well.", interrupted the reply and became a message.
     * A speech of 3 long words or more is an echo when all of them, or at least 3 and half of them, are in
     * what the bot said (short words such as "é", "a" and "do" appear in any sentence and do not count). A
     * short speech is an echo when all its words, even the short ones, are in what the bot said. A speech
     * with new words goes through.
     */
    function isEcho(heard, spoken) {
      const words = plainWords(heard)
      if (!words.length) return false
      // A stop command belongs to the person, even with words the bot also says ("para, para").
      if (words.length <= 3 && words.some((word) => STOP_WORDS.has(word))) return false
      const known = new Set(spoken.flatMap(plainWords).map(stem))
      const long = words.filter((word) => word.length >= 3).map(stem)
      if (long.length < 3) return words.every((word) => known.has(stem(word)))
      const matched = long.filter((word) => known.has(word)).length
      return matched === long.length || (matched >= 3 && matched / long.length >= 0.5)
    }

    /** The microphone processor: Float32 becomes PCM16 in 100 ms pieces, with the voice level. */
    const MIC_WORKLET = `
class OpenBotsMic extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Int16Array(${MIC_CHUNK}); this.length = 0; this.sum = 0 }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      const s = Math.max(-1, Math.min(1, channel[i]))
      this.buffer[this.length++] = s < 0 ? s * 0x8000 : s * 0x7fff
      this.sum += s * s
      if (this.length === this.buffer.length) {
        this.port.postMessage({ pcm: this.buffer.buffer.slice(0), level: Math.sqrt(this.sum / this.length) })
        this.length = 0
        this.sum = 0
      }
    }
    return true
  }
}
registerProcessor('open-bots-mic', OpenBotsMic)
`

    /**
     * The browser microphone: with echo cancellation (the bot does not hear its own voice), in a 16 kHz
     * AudioContext, which already converts the rate. onData receives { pcm, level } every 100 ms.
     */
    async function openBrowserMic(onData) {
      // No automatic gain: with the person quiet, it raised the volume until the bot's voice leaking from the
      // headphones became speech in the transcription (iPhone, 2026-11-02). Without it, the person's voice
      // stays much stronger than the leak.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } })
      const context = new AudioContext({ sampleRate: 16000 })
      const url = URL.createObjectURL(new Blob([MIC_WORKLET], { type: 'text/javascript' }))
      try {
        await context.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      const node = new AudioWorkletNode(context, 'open-bots-mic')
      node.port.onmessage = ({ data }) => onData(data)
      context.createMediaStreamSource(stream).connect(node)
      return {
        close() {
          stream.getTracks().forEach((track) => track.stop())
          context.close().catch(() => {})
        },
      }
    }

    /** The bytes in base64, in blocks, so the stack does not overflow with large audio. */
    function toBase64(buffer) {
      const bytes = new Uint8Array(buffer)
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
      return btoa(binary)
    }

    /**
     * One emoji with what is glued to it (variation selector, skin tone, keycap, tag characters, joined
     * sequences, flags). (c), (r) and TM stay: ordinary text for speech. Same rule as withoutEmoji in the
     * Host part (src/host/speech.js): the interface cannot import it, and a test keeps the two equal.
     */
    const EMOJI =
      '(?:(?![\\u00A9\\u00AE\\u2122])\\p{Extended_Pictographic}(?:[\\uFE0F\\u20E3\\u{1F3FB}-\\u{1F3FF}\\u{E0020}-\\u{E007F}]|\\u200D\\p{Extended_Pictographic})*|\\p{Regional_Indicator}+|[0-9#*]\\uFE0F?\\u20E3)'
    const EMOJI_RUN = new RegExp(`${EMOJI}(?:[ \\t]*${EMOJI})*`, 'gu')

    /**
     * The text without emojis (a speech model reads them aloud); the written reply keeps them. The regular
     * expression finds only the emojis and the spaces around them are taken by hand: a pattern that began
     * with the spaces was quadratic on a long run of them, and this runs on the growing text of a live reply.
     */
    function withoutEmoji(text) {
      const source = String(text ?? '')
      let out = ''
      let kept = 0
      for (const run of source.matchAll(EMOJI_RUN)) {
        let start = run.index
        let end = start + run[0].length
        while (start > kept && (source[start - 1] === ' ' || source[start - 1] === '\t')) start--
        while (source[end] === ' ' || source[end] === '\t') end++
        const before = start > 0 ? source[start - 1] : ''
        const after = source[end] ?? ''
        const joiner = !before || /[\r\n]/.test(before) || !after || /[\r\n]/.test(after) || /[.,;:!?…)\]}»”"']/.test(after) ? '' : ' '
        out += source.slice(kept, start) + joiner
        kept = end
      }
      return out + source.slice(kept)
    }

    /**
     * The text of a segment ready to be spoken: no code, links, emojis or Markdown marks. Emotion marks
     * stay only for a voice that understands them.
     */
    function spokenText(text, tags) {
      let out = withoutEmoji(String(text ?? ''))
        // Model markers that leak into the text (such as <|tool_call|>) are never spoken.
        .replace(/<\|[^|<>]{0,40}\|>/g, ' ')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/<?https?:\/\/[^\s>)]+>?/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/(\*\*|__|~~|`)/g, '')
        .replace(/^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, '')
      // The combined mark ([low, sensual]) and the one described in natural language also go out; the same
      // rule is in speakable, in the Host part.
      if (!tags) out = out.replace(/\[[a-z][a-z' ,-]{0,60}\]/gi, ' ')
      return out.replace(/\s+/g, ' ').trim()
    }

    /**
     * The sentence cutter for the streamed reply: returns the segments ready to be spoken. The first one
     * goes out as soon as the first sentence closes, so the voice starts early; the following ones gather
     * sentences up to MIN_PIECE characters. flush() returns the rest, at the end of the reply or before a tool.
     */
    function createSplitter({ tags = false } = {}) {
      let pending = ''
      let first = true
      const take = (cut) => {
        const piece = spokenText(pending.slice(0, cut), tags)
        pending = pending.slice(cut)
        if (piece) first = false
        return piece ? [piece] : []
      }
      return {
        push(text) {
          pending += text
          const ends = [...pending.matchAll(/[.!?…]+["'”)\]]*\s+|\n+/g)].map((match) => match.index + match[0].length)
          if (!ends.length) return []
          if (first) return take(ends[0])
          const last = ends[ends.length - 1]
          return spokenText(pending.slice(0, last), tags).length >= MIN_PIECE ? take(last) : []
        },
        flush: () => take(pending.length),
      }
    }

    /**
     * The engine of a voice conversation in a bot's conversation. start() turns the mode on in the Host
     * part, opens the microphone, the listening and the speech; stop() turns everything off and gives back
     * the bot's reasoning. The state (phase) is 'iniciando', 'ouvindo', 'pensando', 'falando', 'pausado',
     * 'erro' or 'parado'.
     */
    /** How long the engine waits for the voice conversation to open on the screen before giving up. */
    const HELD_READY_MS = 15_000
    /** The longest a piece of news waits for the person to stop talking before it plays anyway. */
    const NEWS_WAIT_MS = 8000

    function createLiveEngine({
      sessionId,
      sessions,
      fetchImpl = (...args) => fetch(...args),
      makeSocket = (url) => new WebSocket(url),
      makeAudio = () => new Audio(),
      makeMedia = () => streamingSource()(),
      canStream = () => Boolean(streamingSource()),
      mediaUrl = (media) => URL.createObjectURL(media),
      toUrl = (bytes) => URL.createObjectURL(new Blob(bytes, { type: 'audio/mpeg' })),
      revoke = (url) => URL.revokeObjectURL(url),
      makeMic = openBrowserMic,
      setTimer = setTimeout,
      clearTimer = clearTimeout,
      setRepeat = setInterval,
      clearRepeat = clearInterval,
      now = () => Date.now(),
    }) {
      const listeners = new Set()
      // blocked: the browser refused the sound without a tap; the screen shows the button that plays.
      let state = { phase: 'parado', message: '', caption: '', muted: false, voice: '', slow: false, blocked: false }
      /**
       * Whoever wants the microphone level (0 to 1), outside the state: the screen puts it in a CSS
       * variable, with no redraw.
       */
      const levels = new Set()
      const set = (patch) => {
        // The slow-response warning only applies while the bot is thinking.
        state = { ...state, ...(patch.phase && patch.phase !== 'pensando' ? { slow: false } : {}), ...patch }
        for (const listener of [...listeners]) listener()
      }
      let running = false
      let info = null
      let speech = null
      let listen = null
      let mic = null
      let feedOff = null
      let renewTimer = null
      let aliveTimer = null
      /** The replies in the speech queue, in order: the first plays, the others wait their turn. */
      const queue = []
      /** The reply that is receiving text right now (the last in the queue). */
      let reply = null
      let replies = 0
      let waiting = false
      /** What was said while the speech connection was still opening: goes out when it opens. */
      let outbox = []
      /** What the person has already said and may still continue (consecutive segments go together). */
      let heard = ''
      let heardTimer = null
      let slowTimer = null
      /** Interrupted replies: audio that still arrives for them is ignored. */
      const dropped = new Set()
      /** What the bot was told to speak ({ text, context, at }) and when each reply went quiet: to recognize the echo. */
      const spoken = []
      const silentAt = new Map()
      let quietAt = 0
      /** The strength of the person's voice, measured while they speak; and until when the barrier stays open. */
      let voiceLevel = VOICE_START
      let leakLevel = 0
      let gateOpenUntil = 0
      /**
       * The conversation's single <audio>. The iPhone only plays sound on an element after a tap, and then
       * unlocks that element for good: with a single one for all replies, one tap covers the whole
       * conversation (2026-11-02: with one per reply, a tap was needed at every bot utterance).
       */
      let speaker = null
      const speakerOf = () => (speaker ??= makeAudio())
      /** Plays a moment of silence on the conversation's <audio>: unlocks the sound, or shows that a tap is missing. */
      function prime() {
        const audio = speakerOf()
        audio.onplaying = audio.onended = audio.onerror = null
        voiceAudio(audio, silentWav(), 1)
        Promise.resolve(audio.play()).then(
          () => state.blocked && set({ blocked: false }),
          (error) => blockedPlay(error) && running && set({ blocked: true }),
        )
      }
      const timers = new Set()
      const later = (fn, ms) => {
        const id = setTimer(() => {
          timers.delete(id)
          fn()
        }, ms)
        timers.add(id)
        return id
      }
      const cancel = (id) => {
        timers.delete(id)
        clearTimer(id)
      }
      /**
       * The bot thinks about the reply. After SLOW_MS with no text from the model, the screen discreetly warns
       * that it is slow: the plugin does not speak for the bot, it only shows that it did not freeze
       * (2026-11-01: Nemotron took 97 s on a story, and the screen only said "Pensando…").
       */
      function think() {
        set({ phase: 'pensando' })
        if (slowTimer !== null) return
        slowTimer = later(() => {
          slowTimer = null
          if (waiting && state.phase === 'pensando') set({ slow: true })
        }, SLOW_MS)
      }
      /** The text arrived (or the step ended): the slow-response warning goes away. */
      function calm() {
        cancel(slowTimer)
        slowTimer = null
        if (state.slow) set({ slow: false })
      }

      /** What the person said goes to the conversation after `ms` without them continuing. */
      function holdHeard(ms) {
        cancel(heardTimer)
        heardTimer = later(() => {
          const said = heard
          heard = ''
          set({ caption: '' })
          if (said) userSaid(said)
        }, ms)
      }

      async function live(action, extra = {}) {
        const response = await fetchImpl(apiUrl('api/open-bots/live'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, sessionId, ...extra }),
        })
        const body = await readJson(response)
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
        return body
      }
      /**
       * The conversation the call speaks and listens in: the bot's chat, or the voice conversation the Host
       * part opened for this call (voice.conversation: a copy of the chat at the lightest reasoning level).
       * That one is not on the screen, so the engine holds it while the call lasts.
       */
      let target = sessionId
      let held = null
      const conversation = () => sessions.scope(target).get('conversation')
      const idle = () => (state.muted ? 'pausado' : 'ouvindo')

      // ---- Speech: one connection for the whole conversation, one context per reply.
      function sendSpeech(message) {
        if (speech?.readyState === 1) speech.send(JSON.stringify(message))
        else outbox.push(message)
      }
      async function openSpeech() {
        const { url } = await live('token', { kind: 'fala' })
        if (!running) return
        const socket = makeSocket(url)
        speech = socket
        socket.onopen = () => {
          socket.send(JSON.stringify({ voices: [info.voice.id], context_id: 'espera' }))
          const pending = outbox
          outbox = []
          pending.forEach((message) => socket.send(JSON.stringify(message)))
          clearRepeat(aliveTimer)
          aliveTimer = setRepeat(() => sendSpeech({ keep_alive: true, context_id: 'espera' }), KEEP_ALIVE_MS)
        }
        socket.onmessage = (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          const context = message.context_id ?? message.contextId
          const target = queue.find((item) => item.context === context)
          if (!target || dropped.has(context)) return
          if (message.audio) target.player.push(fromBase64(message.audio))
          else if (message.is_final_audio_for_turn) {
            target.finals += 1
            target.player.cut()
            finishReply(target)
          }
        }
        socket.onclose = () => {
          if (speech === socket) speech = null
          // This connection's replies receive nothing more: they play what arrived and leave the queue.
          reply = null
          for (const item of [...queue]) {
            item.settled = true
            item.finals = item.sent
            item.player.finish()
          }
          if (running) later(() => running && !speech && openSpeech().catch(fail), REOPEN_MS)
        }
        socket.onerror = () => {}
      }

      /** The end of a reply: it spoke everything it was sent and the model finished. */
      function finishReply(target) {
        if (target.settled && target.finals >= target.sent) target.player.finish()
      }

      /** Removes the reply from the queue and releases the next one to play. */
      function done(target) {
        revoke(target.player.src)
        const index = queue.indexOf(target)
        if (index < 0) return
        queue.splice(index, 1)
        if (reply === target) reply = null
        quietAt = now()
        silentAt.set(target.context, quietAt)
        if (queue.length) {
          // News that waits for the person stays held while they talk: the end of their speech releases it.
          if (queue[0].waitsPerson && personTalking()) return set({ phase: idle() })
          queue[0].waitsPerson = false
          queue[0].player.release()
        } else if (waiting) think()
        else set({ phase: idle() })
      }

      /**
       * News and the person (plan MT-99; only in a voice conversation, where results come back from the bot's
       * chat by themselves). A reply nobody asked for by voice never talks over the person: it gathers its
       * audio while they talk and plays when they stop; and when the person cuts the bot, news they have not
       * heard yet is kept for after their line instead of being thrown away with the rest.
       */
      const polite = () => target !== sessionId
      const personTalking = () => Boolean(heard || state.caption)
      /** The person stopped talking: the news that waited for them plays (ahead of the answer to what they said). */
      function releaseHeld() {
        const first = queue[0]
        const waited = Boolean(first?.waitsPerson)
        for (const item of queue) item.waitsPerson = false
        if (waited) first.player.release()
      }

      function startReply(attemptId) {
        replies += 1
        const context = `r${replies}`
        // fromUser: reply to a user utterance; the others are turns opened by the Harness.
        const current = { attemptId, context, sent: 0, finals: 0, settled: false, fromUser: waiting, splitter: createSplitter({ tags: info.tags }) }
        // News that arrives while the person talks waits for them, but never forever (a caption that never closes).
        current.waitsPerson = polite() && !waiting && personTalking()
        if (current.waitsPerson) later(() => current.waitsPerson && queue.includes(current) && releaseHeld(), NEWS_WAIT_MS)
        // Streaming where the browser plays MP3 through MediaSource; otherwise segment by segment (older iPhone).
        current.player = (canStream() ? createMp3Stream : createMp3Clips)({
          audio: speakerOf(),
          makeAudio,
          makeMedia,
          mediaUrl,
          toUrl,
          revoke,
          speed: info.voice.speed,
          // With another reply playing, this one gathers the audio and waits its turn.
          held: queue.length > 0 || current.waitsPerson,
          onPlaying: () => set({ phase: 'falando', blocked: false }),
          onEnded: () => done(current),
          onError: () => done(current),
          onBlocked: () => set({ blocked: true }),
        })
        queue.push(current)
        reply = current
        sendSpeech({ voices: [info.voice.id], context_id: context })
        return current
      }

      function say(current, pieces) {
        for (const text of pieces) {
          sendSpeech({ inputs: [{ text, voice_id: info.voice.id, new_turn: current.sent === 0 }], flush: true, context_id: current.context })
          current.sent += 1
          spoken.push({ text, context: current.context, at: now() })
        }
        while (spoken.length && now() - spoken[0].at > ECHO_MEMORY_MS) silentAt.delete(spoken.shift().context)
      }

      /** What the microphone transcribed is the bot's voice: only while it speaks or has just gone quiet. */
      function echo(text) {
        if (!queue.length && now() - quietAt > ECHO_TAIL_MS) return false
        // Only what is playing or just played: what the bot said in old replies does not come back now.
        const live = (context) => queue.some((item) => item.context === context) || now() - (silentAt.get(context) ?? -Infinity) <= ECHO_TAIL_MS
        return isEcho(text, spoken.filter((item) => live(item.context)).map((item) => item.text))
      }

      /** Stops the speech: the queue's replies are silenced, and audio that still arrives for them is ignored. */
      function silence({ keepNews = false } = {}) {
        // Kept: news the person has not heard a word of. It waits, held, for the end of their line.
        const kept = keepNews ? queue.filter((item) => !item.fromUser && !item.player.started) : []
        for (const item of queue.splice(0)) {
          if (kept.includes(item)) continue
          dropped.add(item.context)
          dropped.add(item.attemptId)
          silentAt.set(item.context, now())
          item.player.stop()
          revoke(item.player.src)
          sendSpeech({ close_context: true, context_id: item.context })
        }
        for (const item of kept) {
          item.waitsPerson = true
          item.player.hold()
          queue.push(item)
          // Never forever: a line of the person that never closes does not keep the news.
          later(() => item.waitsPerson && queue.includes(item) && releaseHeld(), NEWS_WAIT_MS)
        }
        if (!kept.includes(reply)) reply = null
        quietAt = now()
        if (state.blocked) set({ blocked: false })
      }

      /**
       * Interrupt: the voice stops at once and the bot's turn is cancelled (same as the official stop button).
       * In a voice conversation, news not heard yet is kept (see releaseHeld), and the turn is not cancelled
       * while what it is writing is that news; `all` (the stop button) stops everything, as always.
       */
      function bargeIn({ all = false } = {}) {
        if (!queue.length) return
        silence({ keepNews: polite() && !all })
        if (!reply) {
          try {
            conversation().cancel()
          } catch {}
        }
        set({ phase: idle() })
      }

      // ---- The bot's reply, streamed, through the official conversation.
      function onFeed(snapshot) {
        const change = snapshot?.change
        if (!change) return
        if (change.kind === 'append') {
          for (const entry of change.entries ?? []) {
            if (entry?.type !== 'transient' || entry.event?.type !== 'assistant/live-chunk') continue
            const { attemptId, chunk } = entry.event.data ?? {}
            if (!chunk || dropped.has(attemptId)) continue
            let current = reply?.attemptId === attemptId ? reply : null
            if (chunk.type === 'text-delta' && chunk.text) {
              if (!current) {
                // A new reply (another step of the turn, or a turn opened by the Harness): the
                // previous one has already received everything and joins the queue before this one.
                if (reply) {
                  say(reply, reply.splitter.flush())
                  reply.settled = true
                  finishReply(reply)
                }
                current = startReply(attemptId)
              }
              waiting = false
              calm()
              say(current, current.splitter.push(chunk.text))
            } else if (current && chunk.type === 'block-start' && chunk.blockType !== 'text' && chunk.blockType !== 'reasoning') {
              // Before a tool, the warning sentence goes out at once, even without punctuation.
              say(current, current.splitter.flush())
            }
          }
        }
        // A model step ended with no text in progress: the bot is no longer just thinking up what to say.
        if (change.kind === 'settle-assistant' && !reply) {
          waiting = false
          calm()
        }
        if (change.kind === 'settle-assistant' && reply?.attemptId === change.attemptId) {
          const current = reply
          say(current, current.splitter.flush())
          current.settled = true
          reply = null
          finishReply(current)
        }
      }

      // ---- Listening: the microphone goes to the live transcription; the end of the speech becomes a message.
      async function openListen() {
        // The listening language comes from the Host part (that of the bot's voice, of dictation or of the
        // settings), not from the screen.
        const { url } = await live('token', { kind: 'escuta' })
        if (!running) return
        const socket = makeSocket(url)
        listen = socket
        socket.onmessage = (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (message.message_type === 'partial_transcript') {
            const text = String(message.text ?? '').trim()
            // The bot's own voice coming back through the microphone does not show, holds nothing and does not
            // interrupt.
            if (echo(text)) return
            // Still speaking: the already closed segment waits for this one, so they go together. The wait is
            // long, but it ends: if the new segment never closes, the previous one goes out anyway.
            if (text && heard) holdHeard(HOLD_MS)
            set({ caption: [heard, text].filter(Boolean).join(' ') })
            if (!personTalking()) releaseHeld()
            // Only interrupts the reply to a user utterance: a result that arrived on its own keeps speaking.
            if (queue.some((item) => item.fromUser) && state.phase === 'falando' && text.split(/\s+/).filter(Boolean).length >= BARGE_WORDS) bargeIn()
          } else if (message.message_type === 'committed_transcript') {
            // A short pause closes the segment, but the speech may continue: consecutive segments go
            // together in a single message (in a test session on 2026-11-01, two fragments of the same sentence
            // became separate messages, and the second interrupted the reply to the first). An empty
            // segment (noise) adds nothing, but releases what was already waiting. The echo is discarded.
            const text = String(message.text ?? '').trim()
            // With the bot speaking, only speech of 2 words or more counts, the same rule as interrupting: a
            // short "é" or "hum" (noise, or the echo that got through) neither cuts the reply nor becomes a message.
            // With the person's own speech waiting, a short segment is their continuation and goes along.
            const short = state.phase === 'falando' && !heard && text.split(/\s+/).filter(Boolean).length < BARGE_WORDS
            if (text && (short || echo(text))) {
              if (heard) holdHeard(JOIN_MS)
              else {
                set({ caption: '' })
                releaseHeld()
              }
              return
            }
            heard = [heard, text].filter(Boolean).join(' ')
            if (!heard) {
              if (!personTalking()) releaseHeld()
              return
            }
            set({ caption: heard })
            holdHeard(JOIN_MS)
          }
        }
        socket.onclose = () => {
          if (listen === socket) listen = null
          if (running) later(() => running && !listen && openListen().catch(fail), REOPEN_MS)
        }
        socket.onerror = () => {}
      }

      /** What the user said goes to the conversation: with the bot working silently, it enters the turn (steer). */
      function userSaid(text) {
        // News that only waited for the person to finish is not cut by their line: it plays now, ahead of the answer.
        if (queue.some((item) => !item.waitsPerson)) bargeIn()
        const busy = waiting
        waiting = true
        think()
        const content = [{ type: 'text', text }]
        const session = sessions.binding(target)?.session
        const enqueue = () => conversation().send(text)
        Promise.resolve()
          .then(() => (busy && typeof session?.prompt === 'function' ? session.prompt(content, 'steer') : enqueue()))
          .catch(() => (busy ? enqueue() : Promise.reject(new Error('A mensagem não foi enviada.'))))
          .catch(fail)
        releaseHeld()
      }

      /** The microphone error in simple words. */
      function micError(error) {
        const name = error?.name ?? ''
        if (/NotAllowed|Security|Permission/i.test(`${name} ${error?.message ?? ''}`)) return new Error('O microfone foi negado. Libere o microfone para o Harness e toque em "Tentar de novo".')
        if (/NotFound|Overconstrained/i.test(name)) return new Error('Nenhum microfone encontrado. Ligue um microfone e toque em "Tentar de novo".')
        if (/NotReadable|Abort/i.test(name)) return new Error('O microfone está em uso por outro programa. Feche-o e toque em "Tentar de novo".')
        return new Error(`O microfone não abriu: ${error?.message ?? error}`)
      }

      /**
       * Does the microphone piece go to the listening? Outside the bot's speech, always (and it measures the
       * person's voice). With the bot speaking, or just after, only sound as strong as the person's voice.
       */
      function passes(level) {
        // Speaking since play(), without waiting for the notice that it started playing.
        const speaking = state.phase === 'falando' || queue.some((item) => item.player.started)
        if (!speaking && now() - quietAt > GATE_TAIL_MS) {
          // The voice strength is only learned with the person speaking (the listening showing what they say),
          // not with noise.
          if (level > VOICE_FLOOR && state.caption) voiceLevel += (level - voiceLevel) * 0.05
          leakLevel *= 0.9
          return true
        }
        if (level >= Math.max(VOICE_FLOOR, voiceLevel * GATE_SHARE, leakLevel * LEAK_RATIO)) gateOpenUntil = now() + GATE_HOLD_MS
        // What did not pass is the leak: the barrier follows its strength, fast going up and slow coming down.
        else leakLevel += (level - leakLevel) * (level > leakLevel ? 0.5 : 0.05)
        return now() < gateOpenUntil
      }

      async function openMic() {
        const silence = new ArrayBuffer(MIC_CHUNK * 2)
        mic = await makeMic((data) => {
          if (listen?.readyState !== 1) return
          // Paused, silence goes out: the listening closes after 15 s with nothing.
          listen.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: toBase64(state.muted || !passes(data.level) ? silence : data.pcm), commit: false, sample_rate: 16000 }))
          const level = !state.muted && state.phase === 'ouvindo' ? Math.min(1, data.level * 6) : 0
          for (const listener of levels) listener(level)
        })
        // Ended while the microphone was opening: closes at once.
        if (!running) {
          mic.close()
          mic = null
        }
      }

      /** Error: closes microphone and connections ("Tentar de novo" starts clean) and shows the reason. */
      function fail(error) {
        if (!running) return
        closeAll()
        set({ phase: 'erro', message: error?.message ?? String(error), caption: '' })
      }

      function closeAll() {
        running = false
        clearRepeat(renewTimer)
        clearRepeat(aliveTimer)
        timers.forEach(clearTimer)
        timers.clear()
        heard = ''
        slowTimer = null
        // Restarting does not inherit the wait: the first utterance would go as a steer to a stopped bot.
        waiting = false
        feedOff?.()
        feedOff = null
        // The voice conversation is let go: the next call holds its own.
        try {
          held?.release()
        } catch {}
        held = null
        target = sessionId
        silence()
        outbox = []
        for (const socket of [speech, listen]) {
          if (!socket) continue
          socket.onclose = socket.onmessage = null
          try {
            socket.close()
          } catch {}
        }
        speech = listen = null
        mic?.close()
        mic = null
      }

      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => state,
        /** The microphone level every 100 ms, while listening; 0 in the other states. */
        onLevel(listener) {
          levels.add(listener)
          return () => levels.delete(listener)
        },
        async start() {
          if (running) return
          running = true
          set({ phase: 'iniciando', message: '', caption: '', blocked: false })
          try {
            // Before any wait: called by a tap ("Tentar de novo"), the sound is already unlocked.
            prime()
            info = await live('start')
            // The tab closed while it was turning on: turns off again in the Host part.
            if (!running) return void live('stop').catch(() => {})
            if (!running) return
            set({ voice: info.voice.name })
            renewTimer = setRepeat(() => live('renew').catch(() => {}), info.renewMs || 60000)
            if (info.conversa && info.conversa !== sessionId) {
              // Held under the plugin's own label, and opened before the first word is sent to it.
              held = sessions.retain(info.conversa, { source: 'openBotsVoice' })
              // With a deadline: a conversation that never opens would leave the screen in "iniciando" forever.
              await Promise.race([held.ready, new Promise((_, reject) => later(() => reject(new Error('A conversa de voz não abriu. Toque em "Tentar de novo".')), HELD_READY_MS))])
              if (!running) return
              target = info.conversa
            }
            const source = sessions.binding(target).eventSource
            feedOff = source.subscribe(() => onFeed(source.getSnapshot()))
            await Promise.all([openSpeech(), openListen(), openMic().catch((error) => Promise.reject(micError(error)))])
            // With the microphone open, the iPhone may unlock sound by itself: tries again before asking for the tap.
            if (running && state.blocked) prime()
            if (running) set({ phase: idle() })
          } catch (error) {
            fail(error)
          }
        },
        async stop() {
          const was = running || state.phase === 'erro'
          closeAll()
          set({ phase: 'parado', caption: '' })
          if (was) await live('stop').catch(() => {})
        },
        /** Silences the microphone without leaving the mode (silence goes to the listening). */
        mute(on) {
          set({ muted: on, phase: state.phase === 'ouvindo' || state.phase === 'pausado' ? (on ? 'pausado' : 'ouvindo') : state.phase })
        },
        /**
         * Written instead of spoken (the keyboard of the voice mode): the same path as speech, and the
         * bot answers in voice. Whatever was heard and not yet sent goes with it. False when the mode is off.
         */
        write(text) {
          const typed = String(text ?? '').trim()
          if (!running || !typed) return false
          cancel(heardTimer)
          const said = [heard, typed].filter(Boolean).join(' ')
          heard = ''
          set({ caption: '' })
          userSaid(said)
          return true
        },
        /** Stops the bot's speech (same as speaking over it). */
        interrupt: () => bargeIn({ all: true }),
        /** The sound the browser refused plays now: called on the person's tap on the screen button. */
        unblock() {
          set({ blocked: false })
          // Inside the tap: the reply that was waiting plays; without one, the silence unlocks the <audio> for
          // the next ones.
          if (queue[0]?.player.started) queue[0].player.retry()
          else prime()
        },
        // For the tests.
        onFeed,
        userSaid,
      }
    }

    // ---- Voice conversation mode: the screen ---------------------------------------------------------

    /** Conversations with the "Voz" tab open: the text box chain hides the box in them. */
    function createLiveViews() {
      const open = new Set()
      const listeners = new Set()
      let version = 0
      const emit = () => {
        version += 1
        for (const listener of [...listeners]) listener()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot: () => version,
        has: (sessionId) => open.has(sessionId),
        add(sessionId) {
          open.add(sessionId)
          emit()
        },
        delete(sessionId) {
          if (open.delete(sessionId)) emit()
        },
      }
    }

    const PHASE_LABELS = { iniciando: 'Conectando…', ouvindo: 'Ouvindo', pensando: 'Pensando…', falando: 'Falando', pausado: 'Microfone pausado', parado: 'Conversa encerrada' }

    const MicIcon = ({ off }) =>
      Icon({
        size: 18,
        path: [
          h('rect', { key: 'c', x: 5.5, y: 1.8, width: 5, height: 8, rx: 2.5 }),
          h('path', { key: 'b', d: 'M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v2' }),
          off ? h('path', { key: 'x', d: 'M2.5 2.5l11 11' }) : null,
        ],
      })

    const KeyboardIcon = () =>
      Icon({
        size: 18,
        path: [
          h('rect', { key: 'a', x: 1.5, y: 4, width: 13, height: 8.5, rx: 1.8 }),
          h('path', { key: 'b', d: 'M4 6.8h.01M6.7 6.8h.01M9.4 6.8h.01M12 6.8h.01M4.5 9.8h7' }),
        ],
      })
    const SendIcon = () => Icon({ size: 18, path: h('path', { d: 'M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2' }) })

    // Design direction (2026-11-01, made immersive on 2026-11-11): a face-to-face call. The bot's photo, in
    // good quality and uncropped, is as large as the area allows, over a blurred, darkened copy of itself;
    // the screen is dark in both themes, as a video call. Its frame glows with whoever speaks: when
    // listening, waves enter it and follow the microphone (neutral); when speaking, they leave it (accent);
    // when connecting and thinking, it breathes, because there is no volume to show. The photo does not
    // move. The volume goes in a CSS variable (--lvl), written outside React, with no invented number:
    // stopped, the frame stays still. The size comes from the call area itself (container units), so the
    // photo shrinks before the name, the state or the controls leave the screen, also with the phone
    // keyboard open.
    const LIVE_CSS = `
.dob-live-view{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;height:100%;min-height:0;padding:24px 16px max(20px,env(safe-area-inset-bottom));color:var(--dsw-alias-label-primary);overflow:auto}
.dob-live-stage{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;width:100%;max-width:560px;text-align:center}
.dob-live-note{max-width:420px;margin:0 0 8px;color:var(--dsw-alias-label-secondary);font-size:15px;line-height:22px;text-align:center}
.dob-call{--fg:#fff;--fg2:rgba(255,255,255,.76);--fg3:rgba(255,255,255,.58);--glass:rgba(255,255,255,.14);--glass-line:rgba(255,255,255,.24);--room:260px;position:relative;isolation:isolate;container-type:size;width:100%;overflow-x:hidden;overflow-y:auto;padding:20px 16px max(18px,env(safe-area-inset-bottom));background:#101114;color:var(--fg)}
.dob-call[data-typing="true"]{--room:330px}
.dob-call :focus-visible{outline:2px solid #fff;outline-offset:3px}
.dob-call-backdrop{position:absolute;inset:0;z-index:-1;overflow:hidden;background:radial-gradient(120% 90% at 50% 30%,var(--tint,#2a2d34),#0c0d10)}
.dob-call-backdrop img{width:100%;height:100%;object-fit:cover;filter:blur(44px) saturate(1.3);transform:scale(1.3);opacity:.8}
.dob-call-backdrop::after{content:'';position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.28),rgba(0,0,0,.42) 50%,rgba(0,0,0,.78))}
.dob-call .dob-live-stage{max-width:none;gap:6px}
.dob-call-portrait{--lvl:0;--ring:rgba(255,255,255,.6);position:relative;display:block;flex:none;margin:6px 0 14px;padding:0;border:0;border-radius:28px;background:transparent;cursor:pointer;-webkit-tap-highlight-color:transparent;box-shadow:0 0 0 calc(1.5px + var(--lvl) * 6px) var(--ring),0 28px 70px rgba(0,0,0,.5);transition:box-shadow .1s linear,opacity .3s}
.dob-call-portrait,.dob-call-portrait::after,.dob-call-photo{corner-shape:round}
.dob-call-portrait::after{content:'';position:absolute;inset:-10px;border:2px solid var(--ring);border-radius:36px;opacity:0;pointer-events:none}
.dob-call-portrait[data-shape="circulo"],.dob-call-portrait[data-shape="circulo"]::after{border-radius:50%}
.dob-call-photo{display:block;width:auto;height:auto;max-width:min(92vw,760px);max-height:50vh;border-radius:28px;object-fit:contain;background:rgba(0,0,0,.25)}
@supports (height:1cqh){.dob-call-photo{max-width:min(100cqw - 32px,760px);max-height:max(96px,100cqh - var(--room))}}
.dob-call-initials>span{width:clamp(120px,min(60vw,40vh),300px) !important;height:clamp(120px,min(60vw,40vh),300px) !important}
@supports (height:1cqh){.dob-call-initials>span{width:clamp(96px,min(60cqw,100cqh - var(--room)),300px) !important;height:clamp(96px,min(60cqw,100cqh - var(--room)),300px) !important}}
.dob-call-portrait[data-phase="ouvindo"]::after{opacity:calc(var(--lvl) * .8);animation:dob-call-in 1.4s ease-out infinite}
.dob-call-portrait[data-phase="falando"]{--ring:var(--dsw-alias-link,#6aa8ff)}
.dob-call-portrait[data-phase="falando"]::after{animation:dob-call-out 1.6s ease-out infinite}
.dob-call-portrait[data-phase="iniciando"],.dob-call-portrait[data-phase="pensando"]{--ring:var(--dsw-alias-link,#6aa8ff)}
.dob-call-portrait[data-phase="iniciando"]::after,.dob-call-portrait[data-phase="pensando"]::after{animation:dob-call-breathe 1.8s ease-in-out infinite}
.dob-call-portrait[data-phase="pausado"],.dob-call-portrait[data-phase="parado"]{--ring:rgba(255,255,255,.22);opacity:.62}
.dob-call-portrait[data-phase="erro"]{--ring:var(--dsw-alias-state-error-primary,#f05252)}
@keyframes dob-call-in{from{transform:scale(1.05)}to{transform:scale(1);opacity:0}}
@keyframes dob-call-out{from{transform:scale(1);opacity:.7}to{transform:scale(1.07);opacity:0}}
@keyframes dob-call-breathe{0%,100%{opacity:.15}50%{opacity:.75}}
.dob-call .dob-live-name{margin:0;font-size:24px;line-height:30px;font-weight:600;letter-spacing:-.01em;color:var(--fg);text-shadow:0 1px 12px rgba(0,0,0,.4)}
.dob-call .dob-live-phase{margin:0;font-size:15px;line-height:22px;color:var(--fg2)}
.dob-call .dob-live-phase.dob-error{color:#ffb4ab}
.dob-call .dob-live-caption{min-height:44px;margin:4px 0 0;max-width:520px;font-size:15px;line-height:22px;color:var(--fg3);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dob-call-type{position:relative;display:flex;width:min(100%,560px);margin-top:10px}
.dob-call-type input{box-sizing:border-box;flex:1;min-width:0;height:48px;padding:0 54px 0 18px;border:1px solid var(--glass-line);border-radius:24px;background:var(--glass);color:var(--fg);font:inherit;font-size:16px;-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}
.dob-call-type input::placeholder{color:var(--fg3)}
.dob-call-type input:focus{outline:none;border-color:rgba(255,255,255,.6)}
.dob-call-send{position:absolute;top:4px;right:4px;display:grid;place-items:center;width:40px;height:40px;border:0;border-radius:50%;background:#fff;color:#111;cursor:pointer}
.dob-call-send:disabled{opacity:.35;cursor:default}
.dob-call .dob-live-controls{display:flex;align-items:center;justify-content:center;gap:14px;padding-top:14px}
.dob-call-round{display:grid;place-items:center;width:52px;height:52px;border:1px solid var(--glass-line);border-radius:50%;background:var(--glass);color:var(--fg);cursor:pointer;-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);transition:background .15s}
.dob-call-round:hover{background:rgba(255,255,255,.22)}
.dob-call-round[aria-pressed="true"]{background:#fff;color:#111;border-color:transparent}
.dob-call-round:disabled{opacity:.4;cursor:default}
.dob-call .dob-live-end,.dob-call .dob-live-retry{height:52px;padding:0 26px;border:0;border-radius:26px;font:inherit;font-size:15px;font-weight:500;cursor:pointer;transition:filter .15s}
.dob-call .dob-live-end{background:var(--dsw-alias-state-error-primary,#e5484d);color:#fff}
.dob-call .dob-live-retry{background:#fff;color:#111}
.dob-call .dob-live-end:hover,.dob-call .dob-live-retry:hover{filter:brightness(1.08)}
@media (max-height:560px){.dob-call{padding-top:10px;--room:220px}.dob-call[data-typing="true"]{--room:270px}.dob-call .dob-live-caption{min-height:22px;-webkit-line-clamp:1}.dob-call .dob-live-name{font-size:19px;line-height:24px}.dob-call-portrait{margin:2px 0 8px}}
@media (prefers-reduced-motion:reduce){.dob-call-portrait,.dob-call-portrait::after{animation:none !important;transition:none}.dob-call-portrait::after{opacity:0 !important}}
`

    const PHASE_HINTS = { ouvindo: 'Pode falar.', pausado: 'Toque no microfone para voltar a falar.' }
    const SLOW_HINT = 'O modelo está demorando para responder.'
    const BLOCKED_HINT = 'O navegador pede um toque para tocar a voz do bot.'
    const TYPING_HINT = 'Escreva; o bot responde falando.'

    /**
     * The "Voz" tab of a bot's conversation: a call screen with the bot's photo in good quality, the state,
     * a short caption and the controls (microphone, keyboard, end), with no text box of the Harness.
     * Opening the tab turns the mode on; ending it (the button, tapping the photo or Esc) turns it off and
     * goes straight back to Chat. Leaving the tab also turns it off. The keyboard opens a field: what the
     * person writes goes the way speech goes, and the bot answers in voice; the microphone pauses while
     * the field is open and comes back as it was.
     */
    function VoiceView({ sessionId, store, liveViews, makeEngine, openView }) {
      const bot = React.useSyncExternalStore(store.subscribe, () => store.botBySession(sessionId))
      const speaks = React.useSyncExternalStore(store.subscribe, () => store.getSnapshot().speaks)
      const engine = React.useMemo(() => (bot && speaks ? makeEngine(sessionId) : null), [bot?.id, speaks, sessionId])
      const state = React.useSyncExternalStore(engine?.subscribe ?? noSubscribe, () => engine?.getSnapshot())
      const orbRef = React.useRef(null)
      const fieldRef = React.useRef(null)
      const keysRef = React.useRef(null)
      const [typing, setTyping] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      // Photo addresses that failed to load: the screen falls back to the thumbnail, then to the initial.
      const [broken, setBroken] = React.useState(() => new Set())
      /** The microphone paused by opening the keyboard (not by the person): closing it gives it back. */
      const pausedByKeys = React.useRef(false)
      React.useEffect(() => {
        liveViews.add(sessionId)
        return () => liveViews.delete(sessionId)
      }, [liveViews, sessionId])
      React.useEffect(() => {
        if (!engine) return undefined
        engine.start()
        return () => {
          engine.stop()
        }
      }, [engine])
      // The microphone volume goes straight to the frame's --lvl variable: rises fast and falls slowly.
      React.useEffect(() => {
        if (!engine || typeof requestAnimationFrame !== 'function') return undefined
        let target = 0
        let shown = 0
        let frame = 0
        const off = engine.onLevel((level) => {
          target = level
        })
        const tick = () => {
          shown += (target - shown) * (target > shown ? 0.5 : 0.12)
          orbRef.current?.style.setProperty('--lvl', shown < 0.01 ? '0' : shown.toFixed(3))
          frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
        return () => {
          off()
          cancelAnimationFrame(frame)
        }
      }, [engine])
      React.useEffect(() => {
        if (typing) fieldRef.current?.focus?.()
      }, [typing])
      const end = React.useCallback(() => {
        Promise.resolve(engine?.stop()).finally(() => openView?.('chat'))
      }, [engine, openView])
      React.useEffect(() => {
        // Esc ends it, except when it comes from a dialog or menu opened on top. In the text field, Esc
        // only closes the field (the field marks the event as handled).
        const onKey = (event) => event.key === 'Escape' && !event.defaultPrevented && !event.target?.closest?.('[role="dialog"],[role="menu"],[role="listbox"]') && end()
        window.addEventListener?.('keydown', onKey)
        return () => window.removeEventListener?.('keydown', onKey)
      }, [end])
      const openKeys = () => {
        if (engine && !engine.getSnapshot()?.muted) {
          engine.mute(true)
          pausedByKeys.current = true
        }
        setTyping(true)
      }
      const closeKeys = ({ refocus = true } = {}) => {
        setTyping(false)
        if (pausedByKeys.current) {
          pausedByKeys.current = false
          engine?.mute(false)
        }
        if (refocus) keysRef.current?.focus?.()
      }
      const send = (event) => {
        event?.preventDefault?.()
        if (engine?.write(draft)) setDraft('')
      }
      const back = h('button', { type: 'button', className: 'dob-secondary', onClick: () => openView?.('chat') }, 'Voltar ao chat')
      const note = (text) => h('div', { className: 'dob-live-view' }, h('div', { className: 'dob-live-stage' }, h('p', { className: 'dob-live-note' }, text), back))
      if (!bot) return note('A conversa por voz é com um bot. Abra um bot no painel Bots e escolha a aba "Voz" na conversa dele.')
      if (!speaks) return note('Para conversar por voz, cole a chave de um serviço de voz na seção "Voz" do plugin, no painel de Plugins.')
      const phase = state?.phase ?? 'iniciando'
      const failed = phase === 'erro'
      const restart = failed || phase === 'parado'
      const writing = typing && !restart
      // The caption is what the person says; when stopped, it gives the hint for the state, or warns that the
      // model is slow (the state becomes "Ainda pensando…", which the screen reader announces).
      const slow = Boolean(state?.slow && !state?.caption)
      const pausedForKeys = writing && phase === 'pausado'
      const caption = state?.caption ? `“${state.caption}”` : state?.blocked ? BLOCKED_HINT : slow ? SLOW_HINT : pausedForKeys ? TYPING_HINT : PHASE_HINTS[phase] ?? ''
      const label = failed ? state.message : state?.blocked ? 'Som desligado pelo navegador' : slow ? 'Ainda pensando…' : pausedForKeys ? 'Escrevendo' : PHASE_LABELS[phase] ?? ''
      // The large photo when there is one; the thumbnail for a photo saved before it; the initial when neither loads.
      const shown = [bot.photoLargeUrl, bot.photoUrl].find((url) => url && !broken.has(url)) ?? ''
      const tint = bot.appearance?.color || ''
      return h(
        'div',
        { className: 'dob-live-view dob-call', 'data-typing': writing ? 'true' : undefined, style: tint ? { '--tint': tint } : undefined },
        h('div', { className: 'dob-call-backdrop', 'aria-hidden': true }, shown ? h('img', { src: apiUrl(shown), alt: '', decoding: 'async' }) : null),
        h(
          'div',
          { className: 'dob-live-stage' },
          h(
            'button',
            {
              ref: orbRef,
              type: 'button',
              className: `dob-call-portrait${shown ? '' : ' dob-call-initials'}`,
              // Without a photo the frame follows the avatar shape (a circle stays a circle).
              'data-shape': shown ? undefined : bot.appearance?.shape || 'circulo',
              'data-phase': phase,
              'aria-label': restart ? 'Começar de novo' : 'Encerrar a conversa por voz',
              title: restart ? 'Começar de novo' : 'Encerrar',
              onClick: () => (restart ? engine.start() : end()),
            },
            shown
              ? h('img', { className: 'dob-call-photo', src: apiUrl(shown), alt: '', decoding: 'async', onError: () => setBroken((before) => new Set(before).add(shown)) })
              : h(Avatar, { bot: { ...bot, photoUrl: '' }, size: 240 }),
          ),
          h('h2', { className: 'dob-live-name' }, bot.name),
          h('p', { className: `dob-live-phase${failed ? ' dob-error' : ''}`, role: 'status', 'aria-live': 'polite' }, label),
          h('p', { className: 'dob-live-caption', 'aria-hidden': true }, caption),
          writing
            ? h(
                'form',
                { className: 'dob-call-type', onSubmit: send },
                h('input', {
                  ref: fieldRef,
                  type: 'text',
                  value: draft,
                  enterKeyHint: 'send',
                  autoComplete: 'off',
                  placeholder: `Mensagem para ${bot.name}`,
                  'aria-label': `Escrever para ${bot.name}; a resposta vem falada`,
                  disabled: phase === 'iniciando',
                  onChange: (event) => setDraft(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key !== 'Escape') return
                    // Only the field closes; the call goes on.
                    event.preventDefault()
                    closeKeys()
                  },
                }),
                h('button', { type: 'submit', className: 'dob-call-send', 'aria-label': 'Enviar', title: 'Enviar', disabled: !draft.trim() || phase === 'iniciando' }, h(SendIcon)),
              )
            : null,
        ),
        h(
          'div',
          { className: 'dob-live-controls' },
          restart
            ? h('button', { type: 'button', className: 'dob-live-retry', onClick: () => engine.start() }, 'Tentar de novo')
            : state?.blocked
              ? // The browser only plays sound after a tap (iPhone rule): this is the tap.
                h('button', { type: 'button', className: 'dob-live-retry', onClick: () => engine.unblock() }, 'Ligar o som')
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'dob-call-round',
                    'aria-label': 'Silenciar o microfone',
                    'aria-pressed': Boolean(state?.muted),
                    title: state?.muted ? 'Voltar a ouvir' : 'Silenciar o microfone',
                    disabled: phase === 'iniciando',
                    onClick: () => {
                      // The person decides the microphone now: closing the keyboard no longer touches it.
                      pausedByKeys.current = false
                      engine.mute(!state?.muted)
                    },
                  },
                  h(MicIcon, { off: Boolean(state?.muted) }),
                ),
          restart
            ? null
            : h(
                'button',
                {
                  ref: keysRef,
                  type: 'button',
                  className: 'dob-call-round',
                  'aria-label': 'Escrever em vez de falar',
                  'aria-pressed': writing,
                  title: writing ? 'Fechar o teclado' : 'Escrever em vez de falar',
                  disabled: phase === 'iniciando',
                  onClick: () => (writing ? closeKeys({ refocus: false }) : openKeys()),
                },
                h(KeyboardIcon),
              ),
          h('button', { type: 'button', className: 'dob-live-end', onClick: end }, 'Encerrar'),
        ),
      )
    }

    /** The text box disappears while the "Voz" tab is open (conversation.composer chain). */
    function VoiceComposer() {
      return null
    }

    /** Official dictation package: the voice section also appears on its details page. */
    const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle'
    const CAN_LABELS = { ditado: 'ditado', fala: 'fala', 'ao-vivo': 'voz ao vivo' }

    /** Where a voice service's key comes from, in simple words. */
    function keySourceLabel(row) {
      if (row.source === 'sem-chave') return 'Não usa chave'
      if (!row.configured) return 'Sem chave'
      if (row.source === 'file') return 'Chave no cofre do Harness'
      if (row.source === 'env') return 'Chave no ambiente'
      if (row.source === 'project-env' || row.source === 'user-env') return 'Chave num arquivo .env'
      return 'Chave guardada'
    }

    /** The sentence for the result of a pasted key, with the tone: '' (neutral), 'warn' or 'error'. */
    function keyResultMessage(result) {
      const name = result?.provider?.name ?? 'o serviço'
      const by = result?.provider ? ` com a ${name}` : ''
      switch (result?.outcome) {
        case 'pronto':
          return result.message
            ? { tone: 'warn', text: `Chave da ${name} guardada, e o ditado passou a usar ${name}. O serviço não deixou conferir tudo (${result.message}); se o ditado falhar, veja as permissões da chave.` }
            : { tone: '', text: `Chave da ${name} aceita. O ditado passou a usar ${name}.` }
        case 'invalida':
          return { tone: 'error', text: `A ${name} recusou a chave. Confira se copiou a chave inteira. Nada foi guardado.` }
        case 'erro':
          return { tone: 'error', text: `Não foi possível usar a chave${by}${result.message ? `: ${result.message}` : ''}. Nada foi guardado.` }
        case 'guardada':
          return { tone: 'warn', text: `Chave da ${name} guardada, mas o ditado não passou a usá-la${result.message ? ` (${result.message})` : ''}. Escolha ${name} na lista "Recognition service" do "Voice input".` }
        case 'recusada':
          return { tone: 'error', text: result.message || 'Cole só a chave, sem espaço nem aspas.' }
        case 'escolher':
          return { tone: '', text: 'Não reconheci o formato desta chave. Diga de qual serviço ela é.' }
        default:
          return { tone: 'error', text: result?.message || 'O plugin não respondeu. Tente de novo.' }
      }
    }

    const VOICE_CSS = `
.dob-voice{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dob-voice :focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-voice-head{display:flex;align-items:baseline;gap:10px}
.dob-voice-title{margin:0;font-size:14px;font-weight:500;line-height:20px}
.dob-voice-count{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dob-voice-intro{margin:0;color:var(--dsw-alias-label-secondary)}
.dob-voice-list{margin:0;padding:0;list-style:none;border-top:1px solid var(--dsw-alias-border-l1)}
.dob-voice-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dob-voice-name{min-width:96px;font-weight:500}
.dob-voice-state{color:var(--dsw-alias-label-tertiary)}
.dob-voice-state::before{content:'';display:inline-block;box-sizing:border-box;width:7px;height:7px;margin-right:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;vertical-align:0}
.dob-voice-on{color:var(--dsw-alias-label-secondary)}
.dob-voice-on::before{border-color:transparent;background:var(--dsw-alias-state-success-primary)}
.dob-voice-tag{height:18px;padding:0 7px;border-radius:9px;background:var(--dsw-alias-interactive-bg-active);font-size:11px;line-height:18px}
.dob-voice-can{margin-left:auto;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-voice-form{display:flex;flex-direction:column;gap:6px;margin-top:4px}
.dob-voice-label{color:var(--dsw-alias-label-secondary)}
.dob-voice-entry{display:flex;gap:8px;flex-wrap:wrap}
.dob-voice-entry .dob-input{flex:1;min-width:200px;max-width:420px}
.dob-voice-choices{display:flex;flex-wrap:wrap;gap:6px 16px;margin:4px 0 0;padding:0;border:0}
.dob-voice-choices legend{float:left;width:100%;margin-bottom:2px;padding:0}
.dob-voice-choice{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.dob-voice-result{margin:0;min-height:20px}
.dob-voice-result.dob-voice-warn{color:var(--dsw-alias-state-warn-label)}
.dob-voice-result.dob-voice-error{color:var(--dsw-alias-state-error-primary)}
.dob-voice-link{padding:0;border:0;background:none;color:inherit;font:inherit;text-decoration:underline;cursor:pointer}
@media (max-width:480px){.dob-voice-can{margin-left:0;width:100%}}
`

    /**
     * "Voz" section: the voice services with the status of each key and a field to paste a new key. The
     * Host recognizes the service by the format, tests the key only on it, stores it in the vault and
     * chooses the recognizer. The key stays only in the field (no React state) and leaves it when
     * accepted; no response brings it back.
     */
    /**
     * Default fetch, a single one: a new default on every render would change the load and request the
     * status non-stop.
     */
    const defaultFetch = (...args) => fetch(...args)
    const noSubscribe = () => () => {}

    function VoiceSection({ store, fetchImpl = defaultFetch }) {
      const [state, setState] = React.useState({ loading: true, error: '', off: false, providers: [] })
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState(null)
      const [choices, setChoices] = React.useState(null)
      const [choice, setChoice] = React.useState('')
      const keyRef = React.useRef(null)
      const load = React.useCallback(async () => {
        try {
          const response = await fetchImpl(apiUrl('api/open-bots/voice'), { cache: 'no-store' })
          const body = await response.json().catch(() => ({}))
          if (response.status === 503) return setState({ loading: false, error: '', off: true, providers: [] })
          if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
          setState({ loading: false, error: '', off: false, providers: body.providers ?? [] })
        } catch (failure) {
          setState((current) => ({ ...current, loading: false, error: failure.message }))
        }
      }, [fetchImpl])
      // The revision of the bot list changes when the Host changes something in the voice (a key added or
      // deleted, a recognizer registered or chosen): the section re-reads the status, without polling.
      const rev = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.getSnapshot().rev ?? '')
      React.useEffect(() => {
        load()
      }, [load, rev])

      async function send(provider) {
        setBusy(true)
        setResult(null)
        try {
          const key = keyRef.current?.value ?? ''
          const response = await fetchImpl(apiUrl('api/open-bots/voice'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(provider ? { key, provider } : { key }),
          })
          const body = await response.json().catch(() => ({ outcome: 'erro', message: `HTTP ${response.status}` }))
          setChoices(body.outcome === 'escolher' ? (body.choices ?? []) : null)
          // No service comes pre-selected: the key only goes to a service the person chose.
          setChoice('')
          setResult(keyResultMessage(body))
          if (body.outcome === 'pronto') {
            if (keyRef.current) keyRef.current.value = ''
            load()
          }
        } catch {
          setResult(keyResultMessage(undefined))
        } finally {
          setBusy(false)
        }
      }

      const withKey = state.providers.filter((row) => row.configured && row.source !== 'sem-chave').length
      const chosenName = choices?.find((item) => item.id === choice)?.name
      let body
      if (state.loading) body = h('p', { className: 'dob-help' }, 'Lendo os serviços de voz…')
      else if (state.off) body = h('p', { className: 'dob-help dob-warn' }, 'Ligue o “Voice input” no painel de Plugins para ditar com estes serviços.')
      else if (state.error) {
        body = h(
          'p',
          { className: 'dob-help dob-error' },
          `Não foi possível ler os serviços de voz: ${state.error}. `,
          h('button', { type: 'button', className: 'dob-voice-link', onClick: load }, 'Tentar de novo'),
        )
      } else {
        body = h(
          'ul',
          { className: 'dob-voice-list' },
          state.providers.map((row) =>
            h(
              'li',
              { key: row.id, className: 'dob-voice-row' },
              h('span', { className: 'dob-voice-name' }, row.name),
              h('span', { className: `dob-voice-state${row.configured ? ' dob-voice-on' : ''}` }, keySourceLabel(row)),
              row.selected ? h('span', { className: 'dob-voice-tag' }, 'em uso') : null,
              h('span', { className: 'dob-voice-can' }, (row.can ?? []).map((item) => CAN_LABELS[item] ?? item).join(' · ')),
            ),
          ),
        )
      }
      return h(
        'section',
        { className: 'dob-voice', 'aria-labelledby': 'dob-voz-titulo' },
        h('style', null, CSS + VOICE_CSS),
        h(
          'div',
          { className: 'dob-voice-head' },
          h('h2', { id: 'dob-voz-titulo', className: 'dob-voice-title' }, 'Voz do dsh-open-bots'),
          state.providers.length ? h('span', { className: 'dob-voice-count' }, withKey === 1 ? '1 serviço com chave' : `${withKey} serviços com chave`) : null,
        ),
        h('p', { className: 'dob-voice-intro' }, 'Cole a chave de um serviço de voz: o plugin reconhece o serviço, testa a chave, e o ditado passa a usá-lo, em português.'),
        body,
        state.off
          ? null
          : h(
              'form',
              {
                className: 'dob-voice-form',
                onSubmit: (event) => {
                  event.preventDefault()
                  if (choices && !choice) return
                  send(choices ? choice : undefined)
                },
              },
              h('label', { className: 'dob-voice-label', htmlFor: 'dob-voz-chave' }, 'Chave de API'),
              h(
                'div',
                { className: 'dob-voice-entry' },
                h('input', {
                  id: 'dob-voz-chave',
                  ref: keyRef,
                  type: 'password',
                  className: 'dob-input',
                  required: true,
                  autoComplete: 'off',
                  spellCheck: false,
                  placeholder: 'Cole aqui a chave',
                  'data-1p-ignore': true,
                  'aria-describedby': 'dob-voz-nota',
                  onInput: () => {
                    if (choices) {
                      setChoices(null)
                      setResult(null)
                    }
                  },
                }),
                h(
                  'button',
                  { type: 'submit', className: 'dob-primary', disabled: busy || Boolean(choices && !choice) },
                  busy ? 'Testando…' : chosenName ? `Testar com ${chosenName}` : choices ? 'Escolha o serviço' : 'Usar chave',
                ),
              ),
              choices
                ? h(
                    'fieldset',
                    { className: 'dob-voice-choices' },
                    h('legend', null, 'De qual serviço é esta chave?'),
                    choices.map((item) =>
                      h(
                        'label',
                        { key: item.id, className: 'dob-voice-choice' },
                        h('input', { type: 'radio', name: 'dob-voz-servico', value: item.id, checked: choice === item.id, onChange: () => setChoice(item.id) }),
                        item.name,
                      ),
                    ),
                  )
                : null,
              h('p', { id: 'dob-voz-nota', className: 'dob-help' }, 'A chave fica no cofre do Harness e não volta para esta tela. O áudio do microfone vai para o serviço da chave.'),
              h('p', { className: `dob-voice-result${result?.tone ? ` dob-voice-${result.tone}` : ''}`, role: 'status', 'aria-live': 'polite' }, result?.text ?? ''),
            ),
        h('p', { className: 'dob-help' }, 'Ditado sem internet: o reconhecedor local que vem com o Harness ainda não entende português. A opção local do plugin vem numa próxima versão.'),
      )
    }

    /** On the "Voice input" details page, the voice section; on other pages, nothing. */
    function VoiceDetailSection({ subject, store }) {
      return subject?.kind === 'bundle' && subject.pkg?.name === VOICE_BUNDLE ? h(VoiceSection, { store }) : null
    }

    /** On the plugin's own page, the voice section. */
    function VoiceConfigPage({ view, store }) {
      return view === 'page' ? h(VoiceSection, { store }) : null
    }

    /** Deadline for the dictated text to reach the box: the dictation request has 60 s, plus the recording stopping. */
    const DICTATION_WAIT_MS = 70000
    /** Labels of the stop button on the official screen (locale/en.json and zh.json of "Voice input"). */
    const STOP_LABELS = new Set(['Stop and transcribe', '停止并识别'])

    /**
     * Enter during official dictation ("Voice input"). The Harness voice button only stops through the stop
     * button or cancels with Esc. Here, Enter stops the recording, waits for the text to land in the box and
     * sends it, as Enter does in the box; Shift+Enter stops and leaves the text for review. It relies on two
     * markers of the official screen: data-voice-activity, on the recording row, and data-composer-input, on
     * the editor. If they disappear in a new version, Enter goes back to its usual behavior.
     */
    function createDictationEnter({ doc = document, setTimer = setTimeout, clearTimer = clearTimeout, step = 150, limit = DICTATION_WAIT_MS } = {}) {
      /** Waits in progress, one per box: Enter in one box does not cancel another's wait. */
      const waits = new Map()
      /** The message box around an element: the first ancestor that has the editor. */
      const composerOf = (node) => {
        let element = node
        while (element && !element.querySelector?.('[data-composer-input]')) element = element.parentElement
        return element ?? null
      }
      const isEditable = (node) => Boolean(node && (node.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName ?? '')))
      /** The element is inside this box (the wrapper closest to the editor is smaller than the whole box's). */
      const holds = (composer, node) => Boolean(composer && node && (composer === node || composer.contains?.(node)))
      function recordingRow() {
        const rows = [...doc.querySelectorAll('[data-voice-activity="recording"]')]
        if (rows.length <= 1) return rows[0]
        // More than one box recording: only acts on the focused one.
        return rows.find((row) => holds(composerOf(row), doc.activeElement))
      }
      /** The stop button: by the official screen's label; with no known label, only in today's two-button row. */
      function stopButton(row) {
        const buttons = [...row.querySelectorAll('button')]
        return buttons.find((button) => STOP_LABELS.has(button.getAttribute('aria-label'))) ?? (buttons.length === 2 ? buttons[1] : undefined)
      }
      function waitAndSend(composer, before) {
        let elapsed = 0
        const check = () => {
          waits.delete(composer)
          const row = composer.querySelector('[data-voice-activity]')
          const editor = composer.querySelector('[data-composer-input]')
          if (!row) {
            // New text in the box: sends it as the box's Enter does. With no new text (cancelled), it does not send.
            if (editor && editor.textContent !== before) {
              editor.focus()
              editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
            }
            return
          }
          // Failure, empty dictation or changed box: the official screen shows the warning, and nothing is sent.
          if (row.getAttribute('data-voice-activity') === 'feedback' || elapsed >= limit) return
          elapsed += step
          waits.set(composer, setTimer(check, step))
        }
        check()
      }
      const swallow = (event) => {
        event.preventDefault()
        event.stopPropagation()
      }
      return {
        onKeyDown(event) {
          if (!event.isTrusted || event.key !== 'Enter' || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return
          const active = doc.activeElement
          // Enter again in the box that is waiting for the text: the send is already coming, and the box does
          // not send the draft first.
          if ([...waits.keys()].some((composer) => holds(composer, active))) return swallow(event)
          const row = recordingRow()
          if (!row) return
          const composer = composerOf(row)
          // Enter in another field (bot name, key, dialog) belongs to that field, not to the dictation.
          if (isEditable(active) && !holds(composer, active)) return
          const stop = stopButton(row)
          if (!stop) return
          const before = composer?.querySelector('[data-composer-input]')?.textContent ?? ''
          swallow(event)
          stop.click()
          if (!event.shiftKey && composer) waitAndSend(composer, before)
        },
        dispose() {
          for (const timer of waits.values()) clearTimer(timer)
          waits.clear()
        },
      }
    }

    // ---------------------------------------------------------------------------------------------
    // Media in the conversation (docs/media.md): a strip at the end of each turn, in every
    // conversation, with the local images (a gallery and a large view) and videos (a player that
    // starts with one click) the turn mentioned or produced. The Host part lists them; the strip asks
    // for the list only when its turn comes near the screen, in batches per conversation. Right click
    // (or a long press on touch screens) opens the Harness's official file menu: copy the path, copy
    // the image, show in folder, open in the preview or in the app, download.

    const MEDIA_BATCH_MS = 40
    /** A running turn changes its sequence often: the strip asks again only after it settles. */
    const MEDIA_SETTLE_MS = 1200
    const MEDIA_MAX_TURNS = 200
    const MEDIA_MAX_ENTRIES = 600
    /** Gallery tiles before the "+N" tile. */
    const GALLERY_TILES = 4
    const LONG_PRESS_MS = 550
    const SWIPE_PX = 50
    const CLOSE_SWIPE_PX = 90
    /** Turn states that mean it is still running; any other state counts as finished. */
    const RUNNING_TURN = new Set(['open', 'running', 'active', 'pending', 'streaming'])
    /** How far an arrow key moves a zoomed image. */
    const PAN_STEP_PX = 60

    /**
     * The turn the end-of-turn slot hands over: its number, whether it finished (false while it runs,
     * undefined when the slot does not say) and the sequence that changes when it grows.
     */
    function turnOf(turn, seq) {
      if (typeof turn === 'number') return { number: turn, closed: undefined, version: seq }
      const number = turn?.turn ?? turn?.start?.data?.turn
      // Only a running turn waits; one that ended in any way (done, stopped, failed) is asked.
      const closed = turn?.status === undefined ? undefined : !RUNNING_TURN.has(turn.status)
      return { number, closed, version: turn?.end?.seq ?? seq }
    }

    /** How a gallery of `count` images is drawn: how many tiles, whether it is one large image, and the "+N". */
    function galleryLayout(count) {
      const tiles = Math.min(count, GALLERY_TILES)
      return { tiles, single: count === 1, more: count > GALLERY_TILES ? count - (GALLERY_TILES - 1) : 0 }
    }

    /** A video's length as m:ss or h:mm:ss; empty when unknown. */
    function formatDuration(seconds) {
      if (!Number.isFinite(seconds) || seconds < 0) return ''
      const total = Math.round(seconds)
      const h = Math.floor(total / 3600)
      const m = Math.floor((total % 3600) / 60)
      const s = String(total % 60).padStart(2, '0')
      return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
    }

    /**
     * Each turn's media list, asked in batches: the strips that appear together share one request per
     * conversation. An entry is { status: 'loading' | 'ready' | 'error', value?, error? }, keyed by
     * conversation, turn and sequence, so a turn that grows is asked again.
     */
    function createMediaStore(fetchImpl = (url, init) => fetch(url, init), schedule = (fn, ms) => setTimeout(fn, ms)) {
      const entries = new Map()
      const listeners = new Set()
      let pending = new Map()
      let timer
      const keyOf = (sessionId, turn, seq) => `${sessionId}|${turn}|${seq ?? ''}`
      const emit = () => listeners.forEach((listener) => listener())
      const put = (key, entry) => {
        entries.delete(key)
        entries.set(key, entry)
        if (entries.size > MEDIA_MAX_ENTRIES) entries.delete(entries.keys().next().value)
      }
      async function flush() {
        timer = undefined
        const batch = pending
        pending = new Map()
        for (const [sessionId, turns] of batch) {
          const list = [...turns.entries()]
          for (let at = 0; at < list.length; at += MEDIA_MAX_TURNS) {
            const part = list.slice(at, at + MEDIA_MAX_TURNS)
            const url = apiUrl(`/api/open-bots/media?session=${encodeURIComponent(sessionId)}&turns=${part.map(([turn]) => turn).join(',')}`)
            try {
              const response = await fetchImpl(url, { headers: { accept: 'application/json' } })
              const body = await readJson(response)
              if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
              const byTurn = new Map((body.turns ?? []).map((item) => [item.turn, item]))
              for (const [turn, key] of part) put(key, { status: 'ready', value: byTurn.get(turn) ?? { turn, items: [], more: 0, truncated: false } })
            } catch (error) {
              for (const [, key] of part) put(key, { status: 'error', error: error?.message ?? String(error) })
            }
            emit()
          }
        }
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        get: (sessionId, turn, seq) => entries.get(keyOf(sessionId, turn, seq)),
        request(sessionId, turn, seq) {
          if (!sessionId || !Number.isSafeInteger(turn) || turn < 1) return
          const key = keyOf(sessionId, turn, seq)
          if (entries.has(key)) return
          if (!pending.has(sessionId)) pending.set(sessionId, new Map())
          const turns = pending.get(sessionId)
          // An older sequence of the same turn still waiting is replaced: only the newest is asked.
          const older = turns.get(turn)
          if (older && older !== key) entries.delete(older)
          turns.set(turn, key)
          put(key, { status: 'loading' })
          timer ??= schedule(flush, MEDIA_BATCH_MS)
          emit()
        },
        /** Asks a turn again (a file changed or vanished after the list). */
        refresh(sessionId, turn, seq) {
          entries.delete(keyOf(sessionId, turn, seq))
          this.request(sessionId, turn, seq)
        },
      }
    }

    /** Puts an image on the clipboard as PNG, the one image type every browser clipboard accepts. */
    async function copyImageFrom(url) {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      let blob = await response.blob()
      if (blob.type !== 'image/png') {
        const bitmap = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext('2d').drawImage(bitmap, 0, 0)
        blob = await new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('png'))), 'image/png'))
      }
      await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })])
    }

    /**
     * Right click and long press open the official file menu for the file. Returns the handlers to
     * spread on a trigger; without the menu service (older Harness), the browser keeps its own.
     */
    function useFileMenu(menus, sessionId, path) {
      const press = React.useRef({ timer: undefined, start: undefined, opened: false })
      const open = (x, y) => {
        const service = menus.current
        if (!service?.open || !sessionId || !path) return false
        service.open({ kind: 'file', value: { sessionId, path } }, { x, y })
        return true
      }
      const cancel = () => {
        clearTimeout(press.current.timer)
        press.current.timer = undefined
      }
      return {
        onContextMenu: (event) => {
          // A long press already opened it (Android fires both): only keep the browser's menu away.
          if (press.current.opened) return event.preventDefault()
          cancel()
          if (open(event.clientX, event.clientY)) event.preventDefault()
        },
        onPointerDown: (event) => {
          if (event.pointerType !== 'touch') return
          press.current.opened = false
          press.current.start = { x: event.clientX, y: event.clientY }
          cancel()
          press.current.timer = setTimeout(() => {
            press.current.timer = undefined
            press.current.opened = open(press.current.start.x, press.current.start.y)
          }, LONG_PRESS_MS)
        },
        onPointerMove: (event) => {
          const start = press.current.start
          if (press.current.timer && start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel()
        },
        onPointerUp: cancel,
        onPointerCancel: cancel,
        onClickCapture: (event) => {
          // The click that ends a long press does not also open the image or play the video.
          if (!press.current.opened) return
          press.current.opened = false
          event.preventDefault()
          event.stopPropagation()
        },
      }
    }

    /** Asks the route whether a file that failed to show is gone (404): then the list is asked again. */
    async function checkGone(url, onGone) {
      try {
        const response = await fetch(url, { method: 'HEAD', cache: 'no-store' })
        if (response.status === 404) onGone()
      } catch {
        // Offline: the error state stays and says so.
      }
    }

    const PlayIcon = () => h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': true }, h('path', { d: 'M8 5.5v13a1 1 0 0 0 1.5.86l10.6-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z' }))
    const CloseIcon = () => Icon({ size: 16, path: h('path', { d: 'M4 4l8 8M12 4l-8 8' }) })
    const ChevronIcon = ({ left }) => Icon({ size: 18, path: h('path', { d: left ? 'M10 3.5L5.5 8l4.5 4.5' : 'M6 3.5L10.5 8 6 12.5' }) })
    const CopyIcon = () => Icon({ size: 16, path: [h('rect', { key: 'a', x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }), h('path', { key: 'b', d: 'M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2' })] })
    const PathIcon = () => Icon({ size: 16, path: [h('path', { key: 'a', d: 'M6.5 9.5l3-3' }), h('path', { key: 'b', d: 'M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1a2.5 2.5 0 0 1-3.5-3.5l1-1' })] })
    const PreviewIcon = () => Icon({ size: 16, path: [h('rect', { key: 'a', x: 2.5, y: 3, width: 11, height: 10, rx: 2 }), h('path', { key: 'b', d: 'M9.5 3v10' })] })
    const ZoomIcon = ({ out }) => Icon({ size: 16, path: [h('circle', { key: 'a', cx: 7, cy: 7, r: 4.5 }), h('path', { key: 'b', d: out ? 'M5 7h4M10.5 10.5l3 3' : 'M5 7h4M7 5v4M10.5 10.5l3 3' })] })
    const BrokenIcon = () => Icon({ size: 18, path: [h('rect', { key: 'a', x: 2.5, y: 2.5, width: 11, height: 11, rx: 2 }), h('path', { key: 'b', d: 'M2.5 10.5l3-3 2.5 2.5M9.5 9l1.5-1.5 2.5 2.5M5 5h.01' })] })

    /** One gallery tile: the image (cut to the tile, whole in the large view), or what went wrong. */
    function ImageTile({ item, single, more, onOpen, menus, sessionId, onGone }) {
      const [state, setState] = React.useState('loading')
      const menu = useFileMenu(menus, sessionId, item.path)
      const src = apiUrl(item.url)
      const label = more ? `Ver todas as imagens (mais ${more})` : `Abrir imagem ${item.name}`
      return h(
        'button',
        { type: 'button', className: `dob-tile${single ? ' dob-tile-single' : ''}`, 'data-state': state, 'aria-label': label, title: item.path, onClick: onOpen, ...menu },
        state === 'error'
          ? h('span', { className: 'dob-tile-error' }, h(BrokenIcon), h('span', null, 'Não deu para mostrar'), h('span', { className: 'dob-media-name' }, item.name))
          : h('img', {
              src,
              alt: '',
              loading: 'lazy',
              decoding: 'async',
              draggable: false,
              onLoad: () => setState('ready'),
              onError: () => {
                setState('error')
                checkGone(src, onGone)
              },
            }),
        more ? h('span', { className: 'dob-tile-more', 'aria-hidden': true }, `+${more}`) : null,
      )
    }

    /**
     * A video card: the first frame as cover and a large play button; one click plays it in place with
     * the native controls (full screen included). It pauses when it leaves the screen.
     */
    function VideoCard({ item, menus, sessionId, onGone }) {
      const ref = React.useRef(null)
      const [state, setState] = React.useState('idle')
      const [duration, setDuration] = React.useState(NaN)
      const menu = useFileMenu(menus, sessionId, item.path)
      const src = apiUrl(item.url)
      React.useEffect(() => {
        const video = ref.current
        if (state !== 'playing' || !video || typeof IntersectionObserver !== 'function') return undefined
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting && !video.paused) video.pause()
        })
        observer.observe(video)
        return () => observer.disconnect()
      }, [state])
      const play = () => {
        const video = ref.current
        if (!video) return
        setState('playing')
        video.controls = true
        const started = video.play()
        started?.catch?.((error) => {
          if (error?.name !== 'AbortError') setState('unplayable')
        })
        video.focus?.()
      }
      const failed = state === 'unplayable' || state === 'gone'
      return h(
        'figure',
        { className: 'dob-video', ...menu },
        h(
          'div',
          { className: 'dob-video-frame', 'data-state': state },
          h('video', {
            ref,
            // The media fragment makes the browser draw the first frame as the cover, with byte ranges.
            src: `${src}#t=0.1`,
            preload: 'metadata',
            playsInline: true,
            controls: state === 'playing',
            'aria-label': `Vídeo ${item.name}`,
            onLoadedMetadata: (event) => setDuration(event.currentTarget.duration),
            onError: () => {
              setState('unplayable')
              checkGone(src, () => {
                setState('gone')
                onGone()
              })
            },
          }),
          state === 'idle' ? h('button', { type: 'button', className: 'dob-play', 'aria-label': `Reproduzir vídeo ${item.name}`, onClick: play }, h(PlayIcon)) : null,
          failed
            ? h(
                'div',
                { className: 'dob-video-fail', role: 'status' },
                h('span', null, state === 'gone' ? 'O arquivo não está mais lá.' : 'Este formato não toca aqui.'),
                h('span', { className: 'dob-video-hint' }, 'Clique com o botão direito para abrir no app ou copiar o caminho.'),
              )
            : null,
        ),
        h('figcaption', { className: 'dob-media-caption' }, h('span', { className: 'dob-media-name', title: item.path }, item.name), Number.isFinite(duration) ? h('span', null, formatDuration(duration)) : null),
      )
    }

    /**
     * The large view of the turn's images: zoom with a click (and drag to move), arrows and swipe to
     * change, Esc or a swipe down to close. It takes the focus while open and gives it back.
     */
    function MediaViewer({ items, index, onIndex, onClose, menus, sessionId, openFile }) {
      const item = items[index]
      const dialog = React.useRef(null)
      const back = React.useRef(typeof document !== 'undefined' ? document.activeElement : null)
      const gesture = React.useRef(null)
      const [zoom, setZoom] = React.useState(false)
      const [offset, setOffset] = React.useState({ x: 0, y: 0 })
      const [note, setNote] = React.useState('')
      const menu = useFileMenu(menus, sessionId, item?.path)
      const close = React.useRef(onClose)
      close.current = onClose
      React.useEffect(() => {
        dialog.current?.focus()
        const before = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        // The window's title strip stays outside the view; a click there takes the focus away, and Esc
        // still closes it.
        const onEscape = (event) => {
          if (event.key === 'Escape' && !dialog.current?.contains(event.target)) close.current()
        }
        document.addEventListener('keydown', onEscape)
        return () => {
          document.removeEventListener('keydown', onEscape)
          document.body.style.overflow = before
          back.current?.focus?.()
        }
      }, [])
      React.useEffect(() => {
        setZoom(false)
        setOffset({ x: 0, y: 0 })
      }, [index])
      React.useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => setNote(''), 2400)
        return () => clearTimeout(timer)
      }, [note])
      if (!item) return null
      const many = items.length > 1
      const go = (step) => many && onIndex((index + step + items.length) % items.length)
      const run = async (job, done) => {
        try {
          await job()
          setNote(done)
        } catch {
          setNote('Não deu para copiar.')
        }
      }
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          return onClose()
        }
        if (event.key === 'z' || event.key === 'Z' || event.key === '+' || event.key === '-') {
          setZoom((value) => (event.key === '+' ? true : event.key === '-' ? false : !value))
          setOffset({ x: 0, y: 0 })
          return
        }
        const pan = { ArrowLeft: [PAN_STEP_PX, 0], ArrowRight: [-PAN_STEP_PX, 0], ArrowUp: [0, PAN_STEP_PX], ArrowDown: [0, -PAN_STEP_PX] }[event.key]
        if (zoom && pan) {
          event.preventDefault()
          return setOffset((value) => ({ x: value.x + pan[0], y: value.y + pan[1] }))
        }
        if (event.key === 'ArrowLeft') return go(-1)
        if (event.key === 'ArrowRight') return go(1)
        if (event.key !== 'Tab') return
        // The focus stays inside the view while it is open.
        const focusable = [...dialog.current.querySelectorAll('button:not([disabled])')]
        if (!focusable.length) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
      const onPointerDown = (event) => {
        if (event.button !== undefined && event.button !== 0) return
        // A press on the dark backdrop, not on the image, closes the view if it does not move.
        gesture.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y, moved: false, backdrop: event.target === event.currentTarget }
        event.currentTarget.setPointerCapture?.(event.pointerId)
      }
      const onPointerMove = (event) => {
        const start = gesture.current
        if (!start) return
        const dx = event.clientX - start.x
        const dy = event.clientY - start.y
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) start.moved = true
        if (zoom) setOffset({ x: start.ox + dx, y: start.oy + dy })
      }
      const onPointerUp = (event) => {
        const start = gesture.current
        gesture.current = null
        if (!start) return
        const dx = event.clientX - start.x
        const dy = event.clientY - start.y
        // The distance at the end counts too: a quick swipe may come without the moves in between.
        if (!start.moved && Math.abs(dx) <= 4 && Math.abs(dy) <= 4) {
          if (start.backdrop && !zoom) return onClose()
          setZoom((value) => !value)
          setOffset({ x: 0, y: 0 })
          return
        }
        if (zoom) return
        if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1)
        else if (dy > CLOSE_SWIPE_PX && Math.abs(dy) > Math.abs(dx)) onClose()
      }
      const src = apiUrl(item.url)
      const view = h(
        'div',
        {
          ref: dialog,
          className: 'dob-viewer',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': `Imagem ${index + 1} de ${items.length}: ${item.name}`,
          tabIndex: -1,
          onKeyDown,
        },
        h(
          'div',
          { className: 'dob-viewer-bar' },
          h('div', { className: 'dob-viewer-title' }, many ? h('span', { className: 'dob-viewer-count' }, `${index + 1} de ${items.length}`) : null, h('span', { className: 'dob-media-name', title: item.path }, item.name)),
          h('span', { className: 'dob-viewer-note', role: 'status', 'aria-live': 'polite' }, note),
          h('button', { type: 'button', 'aria-pressed': zoom, 'aria-label': zoom ? 'Ajustar à tela (Z)' : 'Ampliar (Z)', title: zoom ? 'Ajustar à tela (Z); setas movem a imagem' : 'Ampliar (Z)', onClick: () => { setZoom((value) => !value); setOffset({ x: 0, y: 0 }) } }, h(ZoomIcon, { out: zoom }), h('span', { className: 'dob-viewer-label' }, zoom ? 'Ajustar' : 'Ampliar')),
          h('button', { type: 'button', 'aria-label': 'Copiar imagem', title: 'Copiar imagem', onClick: () => run(() => copyImageFrom(src), 'Imagem copiada.') }, h(CopyIcon), h('span', { className: 'dob-viewer-label' }, 'Copiar imagem')),
          h('button', { type: 'button', 'aria-label': 'Copiar caminho', title: item.path, onClick: () => run(() => navigator.clipboard.writeText(item.path), 'Caminho copiado.') }, h(PathIcon), h('span', { className: 'dob-viewer-label' }, 'Copiar caminho')),
          openFile
            ? h(
                'button',
                {
                  type: 'button',
                  'aria-label': 'Abrir na prévia',
                  title: 'Abrir na prévia',
                  onClick: () => {
                    onClose()
                    Promise.resolve(openFile(item.path)).catch(() => {})
                  },
                },
                h(PreviewIcon),
                h('span', { className: 'dob-viewer-label' }, 'Abrir na prévia'),
              )
            : null,
          // Named, apart from the actions, so it is not mistaken for the window's own close button.
          h('button', { type: 'button', className: 'dob-viewer-close', 'aria-label': 'Fechar (Esc)', title: 'Fechar (Esc)', onClick: onClose }, h(CloseIcon), h('span', { className: 'dob-viewer-label' }, 'Fechar')),
        ),
        h(
          'div',
          // Here a press moves and zooms the image, so only the right click opens the file menu.
          { className: 'dob-viewer-stage', 'data-zoom': zoom || undefined, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: () => (gesture.current = null), onContextMenu: menu.onContextMenu },
          h('img', {
            key: item.id,
            src,
            alt: item.name,
            draggable: false,
            style: zoom ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined,
            title: zoom ? 'Clique para ajustar à tela; arraste para mover' : 'Clique para ampliar',
          }),
          many ? h('button', { type: 'button', className: 'dob-viewer-nav dob-viewer-prev', 'aria-label': 'Anterior (←)', onClick: () => go(-1), onPointerDown: (event) => event.stopPropagation() }, h(ChevronIcon, { left: true })) : null,
          many ? h('button', { type: 'button', className: 'dob-viewer-nav dob-viewer-next', 'aria-label': 'Próxima (→)', onClick: () => go(1), onPointerDown: (event) => event.stopPropagation() }, h(ChevronIcon)) : null,
        ),
      )
      // Over everything, outside the chat's scroll and stacking context, when the screen gives react-dom.
      return ReactDOM?.createPortal && typeof document !== 'undefined' ? ReactDOM.createPortal(view, document.body) : view
    }

    /**
     * The media strip at the end of one turn (official slot conversation.chat.turnTail, one per turn).
     * It asks for the turn's list only when the turn is near the screen, and shows nothing when the turn
     * has no media to add (an image the model already embedded is not repeated).
     */
    function MediaStrip({ sessionId, turn, seq, openFile, media, menus }) {
      // The slot hands the whole turn (number, start, end, steps, status); a bare number is accepted too.
      const { number, closed, version } = turnOf(turn, seq)
      const probe = React.useRef(null)
      const [near, setNear] = React.useState(false)
      const [settled, setSettled] = React.useState(version)
      const [viewer, setViewer] = React.useState(null)
      React.useEffect(() => {
        const node = probe.current
        if (near || !node) return undefined
        if (typeof IntersectionObserver !== 'function') {
          setNear(true)
          return undefined
        }
        const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setNear(true), { rootMargin: '600px 0px' })
        observer.observe(node)
        // Reserve: a container that clips the probe can keep the observer silent; the position decides.
        const frame = requestAnimationFrame(() => {
          const box = node.getBoundingClientRect()
          if (box.top < window.innerHeight + 600 && box.bottom > -600) setNear(true)
        })
        return () => {
          observer.disconnect()
          cancelAnimationFrame(frame)
        }
      }, [near])
      // A finished turn is asked at once; without a status, the strip waits for the sequence to settle.
      React.useEffect(() => {
        if (version === settled) return undefined
        if (closed) {
          setSettled(version)
          return undefined
        }
        const timer = setTimeout(() => setSettled(version), MEDIA_SETTLE_MS)
        return () => clearTimeout(timer)
      }, [version, settled, closed])
      const entry = React.useSyncExternalStore(media.subscribe, () => media.get(sessionId, number, settled))
      const missing = entry === undefined
      React.useEffect(() => {
        // A turn still running is asked when it ends: its files may not exist yet. An entry the store
        // dropped (it keeps the most recent ones) is asked again.
        if (near && closed !== false && missing) media.request(sessionId, number, settled)
      }, [near, media, sessionId, number, settled, closed, missing])
      const items = entry?.status === 'ready' ? entry.value.items.filter((item) => !item.rendersInline) : []
      const imageCount = items.filter((item) => item.kind === 'image').length
      React.useEffect(() => {
        if (viewer !== null && viewer >= imageCount) setViewer(null)
      }, [viewer, imageCount])
      if (!items.length) return h('span', { ref: probe, className: 'dob-media-probe', 'aria-hidden': true })
      const images = items.filter((item) => item.kind === 'image')
      const videos = items.filter((item) => item.kind === 'video')
      const layout = galleryLayout(images.length)
      const gone = () => media.refresh(sessionId, number, settled)
      // A refresh can leave the open view on an image that no longer exists: it closes.
      const shown = viewer !== null && viewer < images.length ? viewer : null
      return h(
        'div',
        { ref: probe, className: 'dob-media', role: 'group', 'aria-label': 'Mídia desta resposta' },
        images.length
          ? h(
              'div',
              { className: 'dob-gallery', 'data-count': layout.tiles, 'data-single': layout.single || undefined },
              images.slice(0, layout.tiles).map((item, i) =>
                h(ImageTile, { key: item.url, item, single: layout.single, more: i === layout.tiles - 1 ? layout.more : 0, onOpen: () => setViewer(i), menus, sessionId, onGone: gone }),
              ),
            )
          : null,
        videos.length ? h('div', { className: 'dob-videos', 'data-count': Math.min(videos.length, 2) }, videos.map((item) => h(VideoCard, { key: item.url, item, menus, sessionId, onGone: gone }))) : null,
        entry.value.more || entry.value.truncated ? h('p', { className: 'dob-media-note' }, 'Esta resposta cita mais arquivos do que cabem aqui.') : null,
        shown !== null ? h(MediaViewer, { items: images, index: shown, onIndex: setViewer, onClose: () => setViewer(null), menus, sessionId, openFile }) : null,
      )
    }

    /**
     * The conversation between bots in the chat and the header: a discreet event line, in the theme's
     * tokens, quieter than the answer and louder than nothing.
     */
    const EXCHANGE_CSS = `
.dob-xchg{display:flex;flex-direction:column;gap:2px;max-width:680px;margin:10px 0 2px}
.dob-xchg-call{margin:2px 0}
.dob-xchg-row{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-height:28px;padding:2px 8px 2px 4px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:18px;text-align:left;cursor:pointer}
.dob-xchg-row:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dob-xchg-row:focus-visible,.dob-xchg-chip:focus-visible,.dob-xchg-open:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-xchg-item[data-state="andamento"] .dob-xchg-text{color:var(--dsw-alias-label-secondary)}
.dob-xchg-item[data-state="falhou"] .dob-xchg-text,.dob-xchg-item[data-state="perdido"] .dob-xchg-text,.dob-xchg-item[data-state="interrompida"] .dob-xchg-text{color:var(--dsw-alias-state-warn-primary)}
.dob-xchg-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-xchg-num{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-xchg-chev{display:inline-flex;flex:none;transition:transform .15s ease}
.dob-xchg-chev svg{width:12px;height:12px}
.dob-xchg-chev-open{transform:rotate(90deg)}
.dob-xchg-panel{margin:4px 0 6px 30px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-markdown-code-block);font-size:13px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.dob-xchg-label{margin:0 0 2px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-xchg-body{margin:0 0 10px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;color:var(--dsw-alias-label-primary)}
.dob-xchg-wait{color:var(--dsw-alias-label-secondary)}
.dob-xchg-open{display:inline-flex;align-items:center;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
.dob-xchg-open:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-xchg .dob-dot,.dob-xchg-chip .dob-dot{flex:none;display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);animation:dob-xpulse 1.6s ease-in-out infinite}
@keyframes dob-xpulse{50%{opacity:.3}}
.dob-xchg-chip{display:inline-flex;align-items:center;gap:6px;max-width:240px;height:26px;margin-left:6px;padding:0 9px 0 5px;border:.5px solid var(--dsw-alias-border-l1);border-radius:13px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
span.dob-xchg-chip{cursor:default}
button.dob-xchg-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dob-xchg-chip-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (max-width:640px){.dob-xchg-chip{max-width:150px}}
@media (prefers-reduced-motion:reduce){.dob-xchg .dob-dot,.dob-xchg-chip .dob-dot{animation:none}.dob-xchg-chev{transition:none}}
`

    /** Rooms of bots: the column section and the room page, in the theme's tokens, like the Harness's chat. */
    const ROOM_CSS = `
.dob-stack{display:inline-flex;align-items:center;flex:none}
.dob-stack-face{display:inline-flex;border-radius:50%;box-shadow:0 0 0 2px var(--dsw-alias-bg-base)}
.dob-stack-more{margin-left:4px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dob-room-avatar{flex:none;display:inline-grid;grid-template-columns:repeat(2,1fr);gap:1px;place-items:center;border-radius:50%;overflow:hidden}
.dob-room-avatar[data-count="1"]{grid-template-columns:1fr}
.dob-room-avatar[data-count="2"]{display:inline-block;position:relative;overflow:visible;border-radius:0}
.dob-room-avatar[data-count="2"] .dob-room-avatar-cell{position:absolute;border-radius:50%;box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base)}
.dob-room-avatar[data-count="2"] .dob-room-avatar-cell:first-child{top:0;left:0}
.dob-room-avatar[data-count="2"] .dob-room-avatar-cell:last-child{right:0;bottom:0}
.dob-room-avatar-cell{display:inline-flex}
.dob-room{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base)}
.dob-room-empty{align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);font-size:14px}
.dob-room-head{position:absolute;top:10px;left:0;right:0;z-index:2;display:flex;justify-content:center;pointer-events:none}
.dob-room-pill{display:inline-flex;align-items:center;gap:2px;max-width:min(560px,calc(100% - 32px));padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base));box-shadow:var(--dsw-elevation-soft,0 1px 8px rgba(0,0,0,.08));pointer-events:auto}
.dob-room-pill-main{display:inline-flex;align-items:center;gap:8px;min-width:0;padding:3px 10px 3px 5px;border:0;border-radius:999px;background:transparent;font:inherit;color:inherit;cursor:pointer}
.dob-room-pill-main:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-room-pill-cue{display:grid;place-items:center;flex:none;color:var(--dsw-alias-label-tertiary)}
.dob-room-pill-main:hover .dob-room-pill-cue{color:var(--dsw-alias-label-primary)}
.dob-room-pill-remove{display:grid;place-items:center;flex:none;width:30px;height:30px;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dob-room-pill-remove:hover{background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary)}
.dob-room-pill-main:focus-visible,.dob-room-pill-remove:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:1px}
.dob-group-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.28)}
.dob-group-dialog{width:min(440px,100%);max-height:calc(100vh - 48px);display:flex;flex-direction:column;gap:14px;padding:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px rgba(0,0,0,.2)}
.dob-group-dialog h2{margin:0;font-size:16px;font-weight:600}
.dob-group-field{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dob-group-field input{height:36px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:10px;background:transparent;font:inherit;font-size:14px;color:var(--dsw-alias-label-primary);outline:none}
.dob-group-field input:focus{border-color:var(--dsw-alias-link)}
.dob-group-bots{min-height:0;display:flex;flex-direction:column;margin:0;padding:0;border:0}
.dob-group-bots legend{padding:0;margin-bottom:6px;font-size:13px;color:var(--dsw-alias-label-secondary)}
.dob-group-bots ul{list-style:none;margin:0;padding:0;overflow:auto;max-height:min(320px,45vh);display:flex;flex-direction:column;gap:2px}
.dob-group-bot{display:flex;align-items:center;gap:10px;min-height:40px;padding:4px 8px;border-radius:10px;cursor:pointer}
.dob-group-bot:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dob-group-bot input{width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-link)}
.dob-group-bot.dob-off{opacity:.45;cursor:default}
.dob-group-bot-text{display:flex;flex-direction:column;min-width:0}
.dob-group-bot-name{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-group-bot-title{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-group-note{margin:6px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-group-error{margin:0;font-size:13px;color:var(--dsw-alias-state-error-primary)}
.dob-group-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.dob-group-confirm{padding:12px 14px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:12px;background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 8%,transparent);font-size:13px;line-height:20px}
.dob-group-confirm p{margin:0}
.dob-group-danger{display:flex;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}
.dob-group-spacer{flex:1}
.dob-group-actions button{height:34px;padding:0 14px;border-radius:10px;font:inherit;font-size:13px;cursor:pointer}
.dob-group-cancel{border:.5px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary)}
.dob-group-save{border:0;background:var(--dsw-alias-link);color:#fff}
.dob-group-actions .dob-group-remove-solid{border:0;background:var(--dsw-alias-state-error-primary);color:#fff;font-weight:500}
.dob-group-danger .dob-group-remove{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border:0;border-radius:10px;background:transparent;color:var(--dsw-alias-state-error-primary);font:inherit;font-size:13px;cursor:pointer}
.dob-group-danger .dob-group-remove:hover{background:color-mix(in oklab,var(--dsw-alias-state-error-primary) 12%,transparent)}
.dob-group-danger .dob-group-remove:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary);outline-offset:1px}
.dob-group-danger .dob-group-remove:disabled{opacity:.45;cursor:default}
.dob-group-actions button:disabled{opacity:.45;cursor:default}
.dob-group-actions button:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:2px}
.dob-room-pill h1{margin:0;font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-room-thread{flex:1;min-height:0;overflow:auto;padding:64px 24px 16px;display:flex;flex-direction:column;gap:4px}
.dob-room-thread>*{width:100%;max-width:760px;margin-left:auto;margin-right:auto}
.dob-room-time{margin-top:18px;margin-bottom:4px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dob-room-msg{display:flex;flex-direction:column}
.dob-room-start{margin-top:12px}
.dob-room-time+.dob-room-msg{margin-top:6px}
.dob-room-mine{align-items:flex-end}
.dob-room-row-line{display:flex;align-items:flex-end;gap:8px;max-width:100%}
.dob-room-mine .dob-room-row-line{justify-content:flex-end}
.dob-room-gutter{flex:none;width:28px;display:inline-flex}
.dob-room-bubble{min-width:0;max-width:min(82%,680px);padding:10px 14px;border-radius:18px;background:var(--dsw-alias-markdown-code-block,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}
.dob-room-mine .dob-room-bubble{background:var(--dsw-alias-chat-user-bubble-bg,var(--dsw-alias-interactive-bg-active))}
.dob-room-name{align-self:flex-start;margin:0 0 3px 50px;padding:0;border:0;background:none;font:inherit;font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary)}
button.dob-room-name{cursor:pointer}
button.dob-room-name:hover{text-decoration:underline}
button.dob-room-name:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:2px;border-radius:4px}
.dob-room-text{font-size:14px;line-height:22px;white-space:pre-wrap;overflow-wrap:anywhere}
.dob-room-text.dob-room-md{white-space:normal}
.dob-room-md>[data-markdown-variant]{color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}
.dob-room-md>*>:first-child{margin-top:0}
.dob-room-md>*>:last-child{margin-bottom:0}
.dob-room-text.dob-room-md a{color:var(--dsw-alias-link);text-decoration:underline}
.dob-room-reply{margin:0 0 4px;font-size:12px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-room-note{margin:10px 0 0 36px;font-size:12px;color:var(--dsw-alias-state-warn-primary)}
.dob-room-hint{margin:auto;max-width:440px;text-align:center;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
.dob-room-hint p{margin:0}
.dob-room-cost{margin-top:6px!important;font-size:12px}
.dob-room-foot{padding:8px 24px 18px}
.dob-room-foot>*{max-width:760px;margin-left:auto;margin-right:auto}
.dob-room .dob-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dob-room-typing,.dob-room-queue{display:inline-flex;align-items:center;gap:6px}
.dob-room-queue{color:var(--dsw-alias-label-tertiary)}
.dob-room-live.dob-room-passed{gap:6px;color:var(--dsw-alias-label-tertiary)}
.dob-room-typing+.dob-room-queue{margin-left:10px;padding-left:10px;border-left:.5px solid var(--dsw-alias-border-l1)}
.dob-room-live,.dob-room-error{display:flex;align-items:center;gap:8px;margin-top:0;margin-bottom:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dob-room-error{color:var(--dsw-alias-state-error-primary)}
.dob-room-mention{font-weight:600}
.dob-room-mine .dob-room-mention{color:var(--dsw-alias-link)!important}
.dob-room-mentions{position:absolute;left:0;bottom:calc(100% + 6px);z-index:3;min-width:260px;max-width:min(420px,100%);margin:0;padding:6px;list-style:none;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base));box-shadow:0 4px 18px rgba(0,0,0,.12)}
.dob-room-mention-option{display:flex;align-items:center;gap:10px;min-height:36px;padding:4px 8px;border-radius:9px;cursor:pointer}
.dob-room-mention-option.dob-active{background:var(--dsw-alias-interactive-bg-hover)}
.dob-room-mention-all{width:24px;height:24px;flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:50%;background:var(--dsw-alias-interactive-bg-hover);font-size:13px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dob-room-mention-name{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}
.dob-room-mention-note{min-width:0;font-size:12px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-room-form{position:relative;display:flex;flex-direction:column;gap:4px;padding:8px 8px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel,22px);background:var(--dsw-specific-input-major,var(--dsw-alias-bg-base));box-shadow:var(--dsw-elevation-soft,0 1px 8px rgba(0,0,0,.08))}
.dob-room-form:focus-within{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-link))}
.dob-room-input{box-sizing:border-box;width:100%;min-height:48px;max-height:200px;resize:none;border:0;outline:none;background:transparent;font:inherit;font-size:var(--dsh-content-font-size,14px);line-height:24px;color:var(--dsw-alias-label-primary);caret-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-link));padding:4px 8px 0 14px}
.dob-room-input::placeholder{color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary))}
.dob-room-form-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 0 0 14px}
.dob-room-form-hint{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary))}
.dob-room-send{flex:none;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px;border:0;border-radius:999px;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-link));color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-primary-inverted,#fff));font:inherit;font-size:13px;font-weight:500;cursor:pointer}
.dob-room-send:disabled{opacity:.4;cursor:default}
.dob-room-send:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,var(--dsw-alias-link));outline-offset:2px}
@media (max-width:640px){.dob-room-form-hint{display:none}.dob-room-form-row{justify-content:flex-end}}
@media (max-width:640px){.dob-room-thread,.dob-room-foot{padding-left:12px;padding-right:12px}.dob-room-bubble{max-width:88%}}
@media (prefers-reduced-motion:reduce){.dob-room-pill{transition:none}}
`

    /** The strip's style: only the theme's tokens, except over media (dark scrim, white controls). */
    const MEDIA_CSS = `
.dob-media-probe{display:block;height:1px;pointer-events:none}
.dob-media{container-type:inline-size;display:flex;flex-direction:column;gap:8px;max-width:680px;margin:12px 0 4px}
.dob-gallery{display:grid;gap:6px;grid-template-columns:repeat(2,minmax(0,1fr))}
.dob-gallery[data-single]{display:block}
@container (min-width:520px){.dob-gallery[data-count="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}.dob-gallery[data-count="4"]{grid-template-columns:repeat(4,minmax(0,1fr))}}
.dob-tile{position:relative;display:block;box-sizing:border-box;width:100%;aspect-ratio:1/1;padding:0;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-skeleton);color:inherit;font:inherit;cursor:zoom-in;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
.dob-tile img{display:block;width:100%;height:100%;object-fit:cover;transition:transform .2s ease}
.dob-tile:hover img{transform:scale(1.02)}
.dob-tile[data-state="ready"]{background:transparent}
.dob-tile-single{display:inline-block;width:auto;max-width:100%;min-width:160px;min-height:120px;aspect-ratio:auto;vertical-align:top}
.dob-tile-single[data-state="ready"]{min-width:0;min-height:0}
.dob-tile-single img{width:auto;height:auto;max-width:100%;max-height:min(420px,60vh);object-fit:contain}
.dob-tile-single:hover img{transform:none}
.dob-tile-more{position:absolute;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.55);color:#fff;font-size:20px;font-weight:600;letter-spacing:.01em}
.dob-tile-error{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;width:100%;height:100%;padding:8px;box-sizing:border-box;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:center}
.dob-tile[data-state="error"]{cursor:default;background:var(--dsw-alias-interactive-bg-hover)}
.dob-videos{display:grid;gap:10px}
@container (min-width:640px){.dob-videos[data-count="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}}
.dob-video{display:flex;flex-direction:column;gap:4px;min-width:0;margin:0;-webkit-touch-callout:none}
.dob-video-frame{position:relative;aspect-ratio:16/9;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;overflow:hidden;background:#000}
.dob-video-frame video{display:block;width:100%;height:100%;object-fit:contain;background:#000}
.dob-play{position:absolute;inset:0;margin:auto;display:grid;place-items:center;width:56px;height:56px;border:0;border-radius:50%;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;transition:background .15s ease,transform .15s ease}
.dob-play:hover{background:rgba(0,0,0,.72);transform:scale(1.04)}
.dob-video-fail{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:12px;background:rgba(0,0,0,.72);color:#fff;font-size:13px;line-height:18px;text-align:center}
.dob-video-hint{font-size:12px;color:rgba(255,255,255,.75)}
.dob-media-caption{display:flex;gap:8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dob-media-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dob-media-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dob-tile:focus-visible,.dob-play:focus-visible{outline:2px solid var(--dsw-alias-link);outline-offset:2px}
.dob-viewer{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;box-sizing:border-box;padding:env(safe-area-inset-top,0) env(safe-area-inset-right,0) env(safe-area-inset-bottom,0) env(safe-area-inset-left,0);background:rgba(12,12,12,.94);color:#fff;outline:none}
.dob-viewer-bar{display:flex;align-items:center;gap:4px;min-height:52px;padding:6px 8px 6px 16px;box-sizing:border-box}
html:not([data-fullscreen]) .dob-viewer{top:var(--dsh-frame-top-clearance,0px)}
.dob-viewer .dob-viewer-close{position:relative;margin-left:9px}
.dob-viewer .dob-viewer-close::before{content:"";position:absolute;left:-7px;top:10px;bottom:10px;width:1px;background:rgba(255,255,255,.24)}
.dob-viewer-title{flex:1;display:flex;align-items:baseline;gap:10px;min-width:0;font-size:13px;line-height:20px}
.dob-viewer-count{flex:none;color:rgba(255,255,255,.7)}
.dob-viewer-note{flex:none;font-size:12px;color:rgba(255,255,255,.8)}
.dob-viewer button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:40px;height:40px;padding:0 10px;border:0;border-radius:10px;background:transparent;color:#fff;font:inherit;font-size:13px;cursor:pointer}
.dob-viewer button:hover{background:rgba(255,255,255,.12)}
.dob-viewer button:focus-visible{outline:2px solid #fff;outline-offset:1px}
.dob-viewer-stage{position:relative;flex:1;min-height:0;display:grid;place-items:center;overflow:hidden;touch-action:none;-webkit-touch-callout:none}
.dob-viewer-stage img{max-width:calc(100% - 32px);max-height:calc(100% - 24px);object-fit:contain;-webkit-user-select:none;user-select:none;cursor:zoom-in}
.dob-viewer-stage[data-zoom] img{max-width:none;max-height:none;cursor:grab}
.dob-viewer .dob-viewer-nav{position:absolute;top:50%;width:48px;height:48px;padding:0;border-radius:50%;background:rgba(0,0,0,.45);transform:translateY(-50%)}
.dob-viewer .dob-viewer-nav:hover{background:rgba(0,0,0,.65)}
.dob-viewer-prev{left:12px}
.dob-viewer-next{right:12px}
@media (max-width:560px){.dob-viewer-label{display:none}.dob-viewer-bar{padding-left:12px}}
@media (hover:none){.dob-tile:hover img,.dob-play:hover{transform:none}}
@media (prefers-reduced-motion:reduce){.dob-tile img,.dob-play{transition:none}}
`

    function apply(ctx) {
      React = require('react')
      h = React.createElement
      try {
        ReactDOM = require('react-dom')
      } catch {
        ReactDOM = undefined
      }
      // The chat's own Markdown renderer, for the group bubbles (2026-12-02: the bots' bold, lists and
      // tables showed as raw marks). Lent to plugins by the screen from 0.2.1 to 0.2.3, with the same
      // props; when it is missing, the bubbles keep the plain text.
      try {
        MarkdownText = require('@deepseek-ai/dsh-client-ui-primitives')?.MarkdownText
      } catch {
        MarkdownText = undefined
      }
      MarkdownGuard = MarkdownText && React.Component ? makeGuard() : undefined
      if (!MarkdownGuard) MarkdownText = undefined
      const store = createStore()
      const speaker = createSpeaker()
      store.speaker = speaker

      ctx.effect(() => {
        const abort = new AbortController()
        store.run(abort.signal)
        return () => abort.abort()
      }, 'dsh-open-bots: lista dos bots')
      // The "Ouvir" style goes to the page once: the button lives in the conversation, outside the plugin's screens.
      ctx.effect(() => {
        if (typeof document.createElement !== 'function') return () => speaker.stop()
        const style = document.createElement('style')
        style.dataset.plugin = PANEL_ID
        style.textContent = LISTEN_CSS + LIVE_CSS + HEAD_CSS + MEDIA_CSS + EXCHANGE_CSS + ROOM_CSS
        document.head.appendChild(style)
        return () => {
          speaker.stop()
          style.remove()
        }
      }, 'dsh-open-bots: estilo do Ouvir')

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: 'Bots' }, BotsIcon))
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          { name: 'main', key: PANEL_ID, inject: () => ({ store, openSession: (id) => ctx.uiWorkspace.openSession(id) }) },
          BotsPage,
        ),
      )
      // Bots only: the bots column in the seat of the Harness's conversation list. A single slot shows
      // its lowest priority; the Harness's list sits at 0, and an installed plugin registers at the
      // priority it passes (without one it collides at 0 and is refused: "already has a registration at
      // priority 0", seen on dsh web 0.2.2-rc.1, 2026-11-11).
      // Rooms of bots: a main panel of the plugin, opened from the column through the layout service.
      const roomSelection = createRoomSelection()
      const layout = { current: undefined }
      ctx.inject?.(['layout'], (scoped) => {
        layout.current = scoped.layout
        scoped.effect(
          () => () => {
            if (layout.current === scoped.layout) layout.current = undefined
          },
          'dsh-open-bots: abrir o grupo',
        )
      })
      const openRoom = (id) => {
        roomSelection.set(id)
        layout.current?.selectPanel(ROOM_PANEL)
      }
      // A deleted group leaves its page: back to the conversation.
      const closeRoom = () => {
        roomSelection.set('')
        layout.current?.selectPanel(null)
      }
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: ROOM_PANEL, inject: () => ({ store, selection: roomSelection, openSession: (id) => ctx.uiWorkspace.openSession(id), closeRoom }) }, RoomPage),
      )
      ctx.slots.inject('sidebar.workspaces', () =>
        ctx.slots.register(
          { name: 'sidebar.workspaces', priority: COLUMN_PRIORITY, inject: () => ({ store, openSession: (id) => ctx.uiWorkspace.openSession(id), openRoom, closeRoom, roomSelection }) },
          BotsColumn,
        ),
      )
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register({ name: 'conversation.session.header.actions', id: 'dsh-open-bots-bot', order: -30, inject: () => ({ store }) }, HeaderBadge),
      )
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'dsh-open-bots-nova-conversa', order: -29, inject: () => ({ store, openSession: (id) => ctx.uiWorkspace.openSession(id) }) },
          HeaderNewChat,
        ),
      )
      // The conversation between bots: a mark in the header of the bot that answered, and a line at the
      // end of the turn that asked (outside the turn's folded steps, before the media).
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'dsh-open-bots-pedido', order: -28, inject: () => ({ store, openSession: (id) => ctx.uiWorkspace.openSession(id) }) },
          ExchangeChip,
        ),
      )
      // Working in a group: a mark in the header of the bot's own conversation, opening the group.
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register({ name: 'conversation.session.header.actions', id: 'dsh-open-bots-grupo', order: -27, inject: () => ({ store, openRoom }) }, GroupChip),
      )
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: 'dsh-open-bots-conversa-entre-bots', order: 40, inject: (sessionId) => ({ store, sessionId, openSession: (id) => ctx.uiWorkspace.openSession(id) }) },
          ExchangeLine,
        ),
      )
      // What the bot did in other conversations and came to know here, at the end of the turn it entered in.
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: 'dsh-open-bots-registro-de-fora', order: 41, inject: (sessionId) => ({ store, sessionId, openSession: (id) => ctx.uiWorkspace.openSession(id) }) },
          RecordLine,
        ),
      )
      // The bot_send call among the turn's steps, in words (keyed: replaces the generic row for this tool only).
      ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'bot_send', inject: () => ({ store }) }, BotSendRow))
      // The folder of a bot's conversation, in the composer's tool row, after the access mode. The
      // native picker is the Harness's; a host without one leaves the typed path.
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-open-bots-pasta',
            order: 10,
            inject: (sessionId) => ({
              store,
              sessionId,
              pickDirectory: typeof ctx.uiWorkspace.pickDirectory === 'function' ? () => ctx.uiWorkspace.pickDirectory() : undefined,
              openSession: (id) => ctx.uiWorkspace.openSession(id),
            }),
          },
          FolderControl,
        ),
      )
      // "Ouvir" on each reply of bot conversations; the slot hands the conversation to inject.
      ctx.slots.inject('conversation.chat.assistant-actions', () =>
        ctx.slots.register({ name: 'conversation.chat.assistant-actions', id: 'dsh-open-bots-ouvir', order: 20, inject: (sessionId) => ({ store, speaker, sessionId }) }, ListenAction),
      )
      // Media in the conversation (docs/media.md): the strip at the end of each turn, in every
      // conversation. The official file menu (copy the path or the image, show in folder, open) comes
      // from the contextMenus service when the screen has it (since 0.2.2); without it, nothing breaks.
      const media = createMediaStore()
      const menus = { current: undefined }
      ctx.inject?.(['contextMenus'], (scoped) => {
        menus.current = scoped.contextMenus
        scoped.effect(
          () => () => {
            if (menus.current === scoped.contextMenus) menus.current = undefined
          },
          'dsh-open-bots: menu de arquivo na mídia',
        )
      })
      ctx.slots.inject('conversation.chat.turnTail', () =>
        ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'dsh-open-bots-midia', order: 50, inject: (sessionId) => ({ media, menus, sessionId }) }, MediaStrip),
      )
      // Voice mode: the "Voz" tab next to Chat and, while it is open, the text box disappears through the
      // conversation.composer chain (priority 5: Harness approvals and questions, with priority 1, keep
      // showing). Proven on a test Harness on 2026-11-01.
      const liveViews = createLiveViews()
      const makeEngine = (sessionId) => createLiveEngine({ sessionId, sessions: ctx.sessions })
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register({ name: 'conversation.view', id: 'dsh-open-bots-voz', order: 50, label: 'Voz', inject: (sessionId) => ({ store, liveViews, makeEngine, sessionId }) }, VoiceView),
      )
      // The chain only chooses again when its records change (the slot's version): each time the "Voz" tab
      // is opened or closed, the entry is registered again, and the box disappears or returns at once.
      ctx.slots.inject('conversation.composer', () => {
        const register = () => ctx.slots.register({ name: 'conversation.composer', id: 'dsh-open-bots-voz', priority: 5, select: ({ sessionId }) => (liveViews.has(sessionId) ? sessionId : null) }, VoiceComposer)
        let dispose = register()
        const off = liveViews.subscribe(() => {
          dispose()
          dispose = register()
        })
        return () => {
          off()
          dispose()
        }
      })
      // Enter during official dictation: stops, waits for the text and sends (before the editor sees the key).
      ctx.effect(() => {
        if (typeof window.addEventListener !== 'function') return () => {}
        const dictation = createDictationEnter()
        window.addEventListener('keydown', dictation.onKeyDown, true)
        return () => {
          window.removeEventListener('keydown', dictation.onKeyDown, true)
          dictation.dispose()
        }
      }, 'dsh-open-bots: Enter no ditado')
      // Voice: section on the "Voice input" page and on the plugin's own page (Plugins panel).
      ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({ name: 'plugins.detail.section', id: 'dsh-open-bots-voz', order: 10, inject: () => ({ store }) }, VoiceDetailSection))
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key: PANEL_ID, inject: () => ({ store }) }, VoiceConfigPage))
    }

    exports.name = 'dsh-open-bots-client'
    exports.inject = ['slots', 'sessions', 'uiWorkspace']
    exports.apply = apply
    // Pure pieces, exposed for the tests.
    exports.internals = { createStore, NewChatButton, HeaderNewChat, HeaderBadge, ExchangeLine, ExchangeChip, activityOf, exchangeText, BotSendRow, sendRowText, callArg, RoomPage, RoomRow, GroupDialog, ROOM_PANEL, RoomAvatar, namesSentence, roomMeta, roomTimeLabel, createRoomSelection, mentionOptions, liveSentence, GroupChip, RoomText, boldMentions, passersOf, previewText, bubbleText, FolderControl, folderName, VoiceView, BotsColumn, botMatches, COLUMN_PRIORITY, BotSettings, PersonaField, inkFor, initialOf, permissionLabel, apiUrl, metaOf, keySourceLabel, keyResultMessage, VoiceSection, createDictationEnter, createSpeaker, ListenAction, createSplitter, spokenText, withoutEmoji, createLiveEngine, createLiveViews, streamingSource, isEcho, galleryLayout, formatDuration, turnOf, createMediaStore, MediaStrip, MediaViewer, VideoCard, ImageTile }
    return exports
  },
})

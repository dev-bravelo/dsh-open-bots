// dsh-open-bots: long-lived bots, each with its own name, photo, persona, memory and model.
// The entry point mounts one sub-plugin per module, each with its own inject, in the format of
// the Harness's official sub-plugins (ctx.plugin({ inject, apply })). If a service is missing or
// changes in a Harness update, only that module waits, and the status says what is missing.
import { dataRoot } from './src/shared/paths.js'
import * as api from './src/host/api.js'
import * as appearance from './src/host/appearance.js'
import * as archive from './src/host/archive.js'
import * as brain from './src/host/brain.js'
import { createFiles } from './src/host/files.js'
import { createIdentity } from './src/host/identity.js'
import { createJournal } from './src/host/journal.js'
import * as memory from './src/host/memory.js'
import * as failures from './src/host/failures.js'
import * as media from './src/host/media.js'
import * as messages from './src/host/messages.js'
import * as model from './src/host/model.js'
import * as permission from './src/host/permission.js'
import * as preview from './src/host/preview.js'
import * as prompt from './src/host/prompt.js'
import { createPulse } from './src/host/pulse.js'
import * as roster from './src/host/roster.js'
import * as sessionLog from './src/host/sessionlog.js'
import * as speech from './src/host/speech.js'
import * as voiceMode from './src/host/voicemode.js'
import { createScopes } from './src/host/scopes.js'
import { createStatus } from './src/host/status.js'
import * as streamErrors from './src/host/stream-errors.js'
import * as tools from './src/host/tools.js'
import * as voice from './src/host/voice.js'

export const name = 'dsh-open-bots'
export const inject = []

/** Phase 1 modules, in the order they are mounted. */
export const MODULES = [roster, archive, sessionLog, model, prompt, memory, tools, messages, failures, streamErrors, permission, appearance, preview, voice, speech, voiceMode, brain, media, api]

export function apply(ctx, config = {}) {
  mount(ctx, config)
}

/**
 * Mounts the modules and returns what they share; kept apart from apply for the tests. Each
 * module receives (the sub-plugin ctx, the configuration, shared), where shared holds the module
 * state (status), the bot conversation scopes (scopes) and, once the roster is open, the
 * roster itself (roster).
 */
export function mount(ctx, config = {}) {
  const status = createStatus(ctx)
  const notices = []
  // The UI waits for changes on this signal: roster, notices and module state.
  const pulse = createPulse()
  // Notices for the user: they go to the Harness log, and the last 20 are kept for the UI to show.
  // { user: true } marks a notice that matters to the user: it also goes to the leader bot, who tells them.
  const warn = (message, { user = false } = {}) => {
    notices.push({ at: new Date().toISOString(), message, ...(user ? { user: true } : {}) })
    if (notices.length > 20) notices.shift()
    ctx.logger?.warn?.(`dsh-open-bots: ${message}`)
    pulse.bump()
  }
  const files = createFiles()
  const shared = { status, notices, warn, pulse, files, scopes: createScopes(warn), roster: undefined }
  shared.identity = createIdentity({ root: dataRoot(config), files, shared })
  // What each bot's brain did, for the "Cérebro" tab; a new entry wakes the interface.
  shared.journal = createJournal({ root: dataRoot(config), files, onChange: () => pulse.bump() })
  shared.memory = undefined
  shared.messages = undefined
  shared.photos = undefined
  shared.permission = undefined
  shared.failures = undefined
  shared.voice = undefined
  shared.speech = undefined
  shared.voiceMode = undefined
  shared.brain = undefined
  shared.media = undefined
  for (const module of MODULES) {
    status.declare(module.name, module.inject)
    ctx.plugin({
      name: `${name}/${module.name}`,
      inject: module.inject,
      apply(scoped) {
        status.mark(module.name, 'ativo')
        pulse.bump()
        scoped.effect(
          () => () => {
            status.mark(module.name, 'inativo')
            pulse.bump()
          },
          `${name}: estado de ${module.name}`,
        )
        module.apply(scoped, config, shared)
      },
    })
  }
  return shared
}

// "Something changed" signal for the UI: the roster, the notices or the module state. The UI asks
// for the list saying the last revision it saw, and the response waits for the next change or the
// deadline, whichever comes first. The revision carries a process mark, so restarting the
// Harness also counts as a change.
import { randomUUID } from 'node:crypto'

export function createPulse() {
  const boot = randomUUID().slice(0, 8)
  let seq = 0
  const waiters = new Set()
  const pulse = {
    get rev() {
      return `${boot}.${seq}`
    },
    bump() {
      seq += 1
      for (const wake of [...waiters]) wake()
    },
    /** Waits for the revision to leave `since`, up to `ms`; returns at once if it has already changed. */
    wait(since, ms, signal) {
      if (since !== pulse.rev || !(ms > 0) || signal?.aborted) return Promise.resolve()
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer)
          waiters.delete(done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        waiters.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    },
  }
  return pulse
}

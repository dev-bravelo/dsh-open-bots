// Runs an external command the same way on Windows and Mac. On Windows, npm and the Harness CLI
// are .cmd files, which only run through the shell; there, arguments with spaces go in quotes.
import { spawn, spawnSync } from 'node:child_process'

const windows = process.platform === 'win32'

/** The system's npm: npm.cmd on Windows, npm on Mac. */
export const npm = windows ? 'npm.cmd' : 'npm'

const needsShell = (cmd) => windows && /\.(cmd|bat)$/i.test(cmd)
const quote = (arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg)

function prepare(cmd, args) {
  if (!needsShell(cmd)) return [cmd, args, false]
  // cmd.exe expands %NAME% even inside quotes, and there is no reliable escape for that.
  const unsafe = [cmd, ...args].find((arg) => arg.includes('%'))
  if (unsafe) throw new Error(`argument with % does not pass safely through cmd.exe: ${unsafe}`)
  return [quote(cmd), args.map(quote), true]
}

/** Runs and waits; the output goes to the terminal, unless options.stdio says otherwise. */
export function runSync(cmd, args, options = {}) {
  const [file, list, shell] = prepare(cmd, args)
  return spawnSync(file, list, { stdio: 'inherit', ...options, shell })
}

/** Starts and returns the process, for commands that keep running (like dsh web). */
export function start(cmd, args, options = {}) {
  const [file, list, shell] = prepare(cmd, args)
  return spawn(file, list, { stdio: 'inherit', ...options, shell })
}

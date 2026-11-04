// Version comparison in the Harness format (0.2.1-rc.3), only what the scripts need.

function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version)
  if (!match) throw new Error(`invalid version: ${version}`)
  return { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] }
}

/** Negative if a < b, zero if equal, positive if a > b (semver rules for pre-releases). */
export function compare(a, b) {
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i]
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) - Number(q)
    if (pn !== qn) return pn ? -1 : 1
    return p < q ? -1 : 1
  }
  return 0
}

/** Whether the version fits a ">=minimum <limit" range, like the one in engines.dsh. */
export function inRange(version, range) {
  const match = /^>=(\S+)\s+<(\S+)$/.exec(range.trim())
  if (!match) throw new Error(`unsupported range: ${range}`)
  return compare(version, match[1]) >= 0 && compare(version, match[2]) < 0
}

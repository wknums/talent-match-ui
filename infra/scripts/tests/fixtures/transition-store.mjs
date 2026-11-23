/** Synthetic storage service, not a local lock implementation or production adapter. */
export function syntheticJournalStore() {
  let time = Date.now(), text, version = 0, active, expires = 0
  const error = statusCode => Object.assign(new Error('Synthetic conditional storage rejection'), { statusCode })
  const check = id => { if (!active || active !== id || expires <= time) throw error(412) }
  return { get store() {
    const leaseId = Symbol('lease')
    return {
      async initialize(value, resumeOnly) {
        if (text === undefined && !resumeOnly) { text = value; version++ }
      },
      async acquire() {
        if (active && expires > time) throw error(409)
        if (text === undefined) throw error(404)
        active = leaseId; expires = time + 60_000
      },
      async read() { check(leaseId); return { version: String(version), text } },
      async write(value, expected) {
        check(leaseId)
        if (expected !== String(version)) throw error(412)
        text = value; version++; return { version: String(version) }
      },
      async renew() { check(leaseId); expires = time + 60_000 },
      async release() { if (active === leaseId) active = undefined },
    }
  }, now: () => time, advance: ms => { time += ms }, contents: () => JSON.parse(text), corrupt: mutate => {
    const state = JSON.parse(text); mutate(state); text = JSON.stringify(state); version++
  } }
}

// The limits Orca 1.4.279 puts between a plugin's pages and its worker, for tests: orca/testing has none. In each 10 s,
// 120 messages from all the pages of a plugin; 64 KiB in a message, and 1 MiB in an answer, counted in UTF-8 bytes.
import { hostError } from 'orca/testing'

export const MESSAGE = 65536, ANSWER = 1024 * 1024, MESSAGES = 120, PER_MS = 10000
// As Orca counts a message: the text in it, plus a little for everything else.
const bytes = (v) => typeof v === 'string' ? Buffer.byteLength(v) : typeof v !== 'object' || v === null ? 8
  : Array.isArray(v) ? v.reduce((n, x) => n + 4 + bytes(x), 8) : Object.entries(v).reduce((n, [k, x]) => n + 4 + bytes(k) + bytes(x), 8)

/** The worker with those limits on every request a page makes. `now` is the clock. */
export function limited(worker, now = Date.now) {
  const at = []
  const request = async (name, input, caller) => {
    while (at.length && at[0] <= now() - PER_MS) at.shift()
    if (at.length >= MESSAGES) throw hostError('rate_limited', 'too many panel requests')
    at.push(now())
    if (bytes({ sessionToken: 'x'.repeat(43), action: 'plugin.request', params: { name, input, timeoutMs: 20000 } }) > MESSAGE) throw hostError('too_large', 'panel message exceeds the size limit')
    const answer = await worker.request(name, input, caller)
    if (bytes(answer) > ANSWER) throw hostError('too_large', `${name} answered with more than 1 MiB`)
    return answer
  }
  return new Proxy(worker, { get: (w, key) => (key === 'request' ? request : typeof w[key] === 'function' ? w[key].bind(w) : w[key]) })
}

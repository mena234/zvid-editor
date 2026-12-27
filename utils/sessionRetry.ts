/** Accept both HTTP Retry-After formats and the API's numeric JSON fallback. */
export function sessionRetrySeconds(error: any): number {
  const raw = error?.response?.headers?.get?.('retry-after') ??
    error?.data?.retryAfter ?? error?.data?.data?.retryAfter
  const value = String(raw ?? '').trim()
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000
  if (!Number.isFinite(seconds)) return 5
  return Math.min(86400, Math.max(1, Math.ceil(seconds)))
}

// Keep promises outside Pinia's serialized state. A server-side request has its
// own store, so concurrent visitors cannot share a profile response.
const reads = new WeakMap<object, Promise<void>>()

export function invalidateSessionRead(owner: object) {
  reads.delete(owner)
}

export function readSessionOnce(owner: object, read: (current: () => boolean) => Promise<void>) {
  const pending = reads.get(owner)
  if (pending) return pending
  const current = (): boolean => reads.get(owner) === task
  const task: Promise<void> = Promise.resolve().then(() => read(current)).finally(() => {
    if (current()) reads.delete(owner)
  })
  reads.set(owner, task)
  return task
}

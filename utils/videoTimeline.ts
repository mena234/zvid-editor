/** Round normal seeks up to a browser microsecond for frame stepping.
 * MP4 keyframe seeks can snap forward to an excluded frame even when
 * currentTime reports a value one microsecond before it. Leave a millisecond
 * at the end without backing up before a very short selection's start. */
export function videoSeekTime(time: number, end = Infinity, begin = 0): number {
  const target = Math.ceil(time * 1_000_000)
  const start = Math.ceil(begin * 1_000_000)
  const boundary = Math.floor(end * 1_000_000)
  const last = Math.min(boundary - 1, Math.max(start, boundary - 1_000))
  return Math.max(0, Math.min(target, last)) / 1_000_000
}

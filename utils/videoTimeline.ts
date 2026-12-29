/** Round the requested position up to a browser microsecond so frame stepping
 * reaches the intended frame. The excluded end frame can itself have a PTS
 * rounded down (16/30 -> .533333). Stay one tick before that timestamp,
 * without assuming the source uses the same frame rate as the project. */
export function videoSeekTime(time: number, end = Infinity): number {
  const target = Math.ceil(time * 1_000_000)
  const last = Math.floor(end * 1_000_000) - 1
  return Math.max(0, Math.min(target, last)) / 1_000_000
}

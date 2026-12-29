import { describe, expect, it } from 'vitest'
import { videoSeekTime } from '../../utils/videoTimeline'
import { videoLoop, videoPhase } from '../../shared/schema/timing'

it('uses the trim or loaded duration and wraps even sub-frame playback offsets', () => {
  expect(videoLoop({ videoEnd: 3 })).toBeUndefined()
  expect(videoLoop({ loop: false, videoEnd: 3 })).toBeUndefined()
  expect(videoLoop({ loop: true, videoBegin: 2 }, 2)).toBeUndefined()
  const loop = videoLoop({ loop: true, videoBegin: 0.4, speed: 1.5 }, 1.05)!
  expect(videoPhase(loop, 13 / 30)).toEqual({ cycle: 1, offset: 0 })
  expect(videoPhase(loop, 27 / 30)).toEqual({ cycle: 2, offset: 0.05 })
  expect(videoPhase(loop, 1300 / 30)).toEqual({ cycle: 100, offset: 0 })
})

describe('browser video seek precision', () => {
  it('rounds fractional boundaries upward by less than a microsecond', () => {
    for (const fps of [24, 25, 30, 60, 30000 / 1001]) {
      for (let frame = 0; frame < 100; frame++) {
        const time = frame / fps
        expect(videoSeekTime(time)).toBeGreaterThanOrEqual(time)
        expect(videoSeekTime(time) - time).toBeLessThan(0.00000101)
      }
    }
    expect(videoSeekTime(14 / 30)).toBe(0.466667)
  })
  it('preserves exact timestamps and clamps negative seeks', () => {
    expect(videoSeekTime(0.5)).toBe(0.5)
    expect(videoSeekTime(1.25)).toBe(1.25)
    expect(videoSeekTime(-1)).toBe(0)
  })
  it('keeps trimmed seeks before the excluded frame even when its timestamp rounds down', () => {
    expect(videoSeekTime(1.3, 1.3)).toBe(1.299)
    expect(videoSeekTime(2, 16 / 30)).toBe(0.532333)
    expect(videoSeekTime(1.3 - 1e-9, 1.3)).toBe(1.299)
    expect(videoSeekTime(2, 1.3, 1.2995)).toBe(1.2995)
    expect(videoSeekTime(14 / 30, 16 / 30)).toBe(0.466667)
    expect(videoSeekTime(0, 0)).toBe(0)
  })
})

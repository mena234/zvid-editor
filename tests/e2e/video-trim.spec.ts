import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { fx, loadProject, openEditor, resetMockOrch } from './helpers/app'

const project = { width: 320, height: 180, duration: 4, frameRate: 60 }
// The 30 fps fixture contains burned-in frame numbers and a continuous tone.
// Amplified volume makes the video CORS-readable for the canvas check.
const video = { type: 'VIDEO', src: fx('clip.mp4'), width: 320, height: 180, volume: 1.2 }

async function seek(page: Page, time: number, playing = false) {
  await page.evaluate(({ time, playing }) => {
    const { editor } = (window as any).__zvidTest
    editor.muted = false
    editor.playbackRate = 0.25
    editor.seek(time)
    editor.playing = playing
  }, { time, playing })
}

async function frame(page: Page) {
  return page.locator('.stage-frame video').evaluate((v: HTMLVideoElement) => {
    if (v.seeking || v.readyState < 2) return null
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(v, 0, 0)
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    const hash = pixels.reduce((h, n) => (h * 31 + n) >>> 0, 0)
    const [red, green, blue] = ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
    return { hash, red, green, blue, time: v.currentTime, paused: v.paused, muted: v.muted }
  })
}

test.beforeEach(async ({ page }) => {
  await resetMockOrch()
  await page.route(/^https:\/\//, route => route.abort())
  await openEditor(page)
})

test('all-keyframe MP4 holds green and never seeks to the excluded blue frame', async ({ page }, info) => {
  // With this encoding Chromium can display the keyframe at 1.3 s even when
  // currentTime says 1.299999. Check the actual colors of the decoded frame.
  const path = info.outputPath('trim.mp4')
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i',
    "color=c=blue:s=320x180:r=30:d=1.6,drawbox=color=red:t=fill:enable='between(n,9,23)',drawbox=color=lime:t=fill:enable='between(n,24,38)'",
    '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '1', path,
  ])
  const data = readFileSync(path)
  const src = new URL('/qa-trim.mp4', page.url()).href
  await page.route(src, route => {
    const offset = Number(route.request().headers().range?.match(/^bytes=(\d+)/)?.[1] ?? 0)
    return route.fulfill({
      status: 206, contentType: 'video/mp4', body: data.subarray(offset),
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${offset}-${data.length - 1}/${data.length}` },
    })
  })
  await loadProject(page, {
    ...project, duration: 2, frameRate: 30,
    visuals: [{ ...video, src, volume: 0, videoBegin: 0.3, videoEnd: 1.3, videoDuration: 1.6, exitEnd: 2 }],
  })
  await seek(page, 0.2)
  await expect.poll(async () => (await frame(page))?.red).toBeGreaterThan(200)
  for (const playing of [false, true]) {
    await seek(page, 1.19, playing)
    if (playing) await page.waitForFunction(() => (window as any).__zvidTest.editor.playhead > 1.3)
    await expect.poll(async () => {
      const picture = await frame(page)
      return picture && picture.green > 200 && picture.blue < 40 && picture.paused
    }).toBe(true)
  }
})

for (const trim of [
  { videoBegin: 0.3, videoEnd: 1.3, speed: 1, enterBegin: 0 },
  { videoBegin: 0.2, videoEnd: 16 / 30, speed: 2, enterBegin: 0.4, loop: false },
]) {
  test(`single pass holds only the included frame and stops sound at ${trim.videoEnd}s`, async ({ page }) => {
    await loadProject(page, { ...project, visuals: [{ ...video, ...trim }] })
    const end = trim.enterBegin + (trim.videoEnd - trim.videoBegin) / trim.speed
    await seek(page, end - 1 / project.frameRate)
    await expect.poll(async () => (await frame(page))?.time).toBeCloseTo(trim.videoEnd - trim.speed / project.frameRate, 4)
    const last = (await frame(page))!.hash

    await seek(page, end)
    await expect.poll(async () => (await frame(page))?.hash).toBe(last)
    await seek(page, end + 0.2, true)
    await expect.poll(() => frame(page)).toMatchObject({ hash: last, paused: true, muted: true })
    expect((await frame(page))!.time).toBeLessThan(trim.videoEnd)

    // A short backwards seek must restart from inside the trim, even if
    // it is smaller than the normal video drift tolerance.
    await seek(page, end - 0.15 / trim.speed, true)
    await expect.poll(() => frame(page), { intervals: [10] }).toMatchObject({ paused: false, muted: false })
    await expect.poll(() => frame(page)).toMatchObject({ hash: last, paused: true, muted: true })
  })
}

test('explicit loops wrap and untrimmed videos keep playing past the same instant', async ({ page }) => {
  await loadProject(page, { ...project, visuals: [
    { ...video, loop: true, videoBegin: 0.3, videoEnd: 1.3 },
    { ...video, track: 1 },
  ] })
  await seek(page, 1.2)
  const state = () => page.locator('.stage-frame video').evaluateAll(nodes =>
    nodes.map(node => {
      const v = node as HTMLVideoElement
      return v.seeking || v.readyState < 2 ? null : [Math.round(v.currentTime * 10), v.paused, v.muted]
    })
  )
  await expect.poll(state).toEqual([[5, true, false], [12, true, false]])
  await seek(page, 1.2, true)
  await expect.poll(async () => (await state()).map(s => s?.slice(1))).toEqual([[false, false], [false, false]])
})

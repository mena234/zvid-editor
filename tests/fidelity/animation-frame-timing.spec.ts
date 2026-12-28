import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { fx, openEditor } from '../e2e/helpers/app'
import { caseDir, renderWithPackage, extractFrame, captureStage, ssim } from './helpers/fidelity'

const require = createRequire(import.meta.url)
const sharp = require('../../../package/node_modules/sharp')

test('incoming text stays hidden on the first smoothright frame inside a scene transition', async ({ page }) => {
  const name = 'scene-text-entrance-boundary'
  const config = {
    width: 480, height: 270, frameRate: 30, backgroundColor: '#101010',
    scenes: [
      { id: 'title', duration: 3.6, transition: 'smoothleft', transitionDuration: 0.5,
        backgroundColor: '#101010', visuals: [
          { type: 'TEXT', text: 'FIXTURES', x: 10, y: 12, style: { fontSize: 36, color: '#ffffff' } },
        ] },
      { id: 'match', duration: 1.2, backgroundColor: '#101010', visuals: [
        { type: 'TEXT', text: 'Sevilla', x: 180, y: 100, width: 260,
          style: { fontSize: 48, color: '#ffffff' },
          enterBegin: 0.3, enterEnd: 0.75, enterAnimation: 'smoothright' },
      ] },
    ],
  }
  const video = await renderWithPackage(name, config)
  const dir = caseDir(name)
  await openEditor(page)
  // Frame 102 is exactly 0.3s into the second scene, even though
  // 102 / 30 - 3.1 is slightly below 0.3 in floating point.
  for (const frame of [101, 102, 117, 102]) {
    const t = frame / 30
    const rendered = await extractFrame(video, t, 30, join(dir, `render-${frame}.png`))
    const preview = await captureStage(page, config, t, join(dir, `editor-${frame}.png`))
    for (const file of [rendered, preview]) {
      const pixels: Buffer = await sharp(file)
        .extract({ left: 160, top: 90, width: 310, height: 160 }).greyscale().raw().toBuffer()
      const ink = pixels.filter(v => v > 80).length
      if (frame === 117) expect(ink, file).toBeGreaterThan(100)
      else expect(ink, file).toBe(0)
    }
  }
})

test('fractional item timings use the renderer animation frame clock', async ({ page }) => {
  const name = 'fractional-animation-frame-clock'
  const config = {
    width: 640, height: 360, duration: 4.8, frameRate: 30, backgroundColor: '#204080',
    visuals: [
      { type: 'IMAGE', src: fx('image.png'), x: 40, y: 30, width: 240, height: 140,
        enterBegin: 3.16, enterEnd: 3.41, enterAnimation: 'slideleft',
        exitBegin: 4.16, exitEnd: 4.41, exitAnimation: 'slideright' },
      { type: 'IMAGE', src: fx('image.png'), x: 330, y: 190, width: 240, height: 140,
        enterBegin: 3.16, enterEnd: 3.41, enterAnimation: 'slideup',
        exitBegin: 4.16, exitEnd: 4.41, exitAnimation: 'slidedown' },
    ],
  }
  const dir = caseDir(name)
  const video = await renderWithPackage(name, config)
  await openEditor(page)
  // Forward, backward and exit seeks catch both the integer PTS shift and
  // the half-frame duration rounding that moved the production pizza slide.
  for (const frame of [98, 96, 101, 128, 126, 131]) {
    const t = frame / 30
    const rendered = await extractFrame(video, t, 30, join(dir, `render-${frame}.png`))
    const editor = await captureStage(page, config, t, join(dir, `editor-${frame}.png`))
    const score = await ssim(editor, rendered, join(dir, `diff-${frame}.png`))
    expect(score, `animation frame ${frame}`).toBeGreaterThan(0.98)
  }
})

test('countdown cut and finite CSS follow the playhead in both directions', async ({ page }) => {
  const name = 'countdown-and-finite-css'
  const config = {
    width: 320, height: 180, duration: 3, frameRate: 30, backgroundColor: '#202030',
    visuals: [
      { type: 'TEXT', text: ' ', x: 8, y: 20, width: 128, height: 120, exitEnd: 1,
        style: { backgroundColor: '#ed4455' } },
      { type: 'TEXT', text: ' ', x: 160, y: 20, width: 128, height: 120, enterBegin: 1,
        style: { backgroundColor: '#46e256' },
        customCode: { css: '.container{animation:intro .4s linear 1 forwards}@keyframes intro{from{opacity:.2}to{opacity:1}}' } },
    ],
  }
  const dir = caseDir(name)
  const video = await renderWithPackage(name, config)
  await openEditor(page)
  for (const frame of [29, 30, 36, 72, 31]) {
    const t = frame / 30
    const rendered = await extractFrame(video, t, 30, join(dir, 'render-' + frame + '.png'))
    const preview = await captureStage(page, config, t, join(dir, 'editor-' + frame + '.png'))
    expect(await ssim(preview, rendered, join(dir, 'diff-' + frame + '.png')),
      'countdown and CSS frame ' + frame).toBeGreaterThan(.98)
  }
})

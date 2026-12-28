<script setup lang="ts">
import { computed, watch, onBeforeUnmount } from 'vue'
import { useEditorContext } from '~/composables/useEditorContext'
import { useTemplateVars } from '~/composables/useTemplateVars'
import { resolveAudioTiming } from '~/shared/schema/defaults'
import { useMediaProbe } from '~/composables/useMediaProbe'
import { clamp } from '~/utils/time'
import type { AudioDoc } from '~/shared/schema/types'
import {
  setPreviewVolume,
  releasePreviewVolume,
  supportsAmplifiedVolume,
} from '~/utils/previewVolume'

/**
 * Invisible audio playback engine (M5): one HTMLAudioElement per audio item,
 * honoring enter/exit windows, source trim, volume, speed and explicit repetition.
 * Video items' own audio plays through their stage <video> elements.
 */
const { project, editor, contextAudios, contextDuration, scenePlan, activeScene } =
  useEditorContext()
const { probe } = useMediaProbe()
const tvars = useTemplateVars()

interface ActiveAudio {
  doc: AudioDoc
  /** timeline offset of the owning scene (0 in flat/scene-local mode) */
  offset: number
  contextDuration: number
}

/* root context of a scenes project plays the whole movie's audio — the stage
   shows the scenes in both the overlay-editing mode and the full preview */
const isFullMovie = computed(
  () => !!project.doc.scenes?.length && editor.context === 'root'
)

/** display copies with {{placeholders}} resolved so previewed srcs play */
function displayAudios(items: AudioDoc[], scene?: Record<string, any>): AudioDoc[] {
  const scope = scene ? tvars.scenePreviewScope(scene) : tvars.projectScope.value
  return tvars.displayVisuals(items as any, scope) as unknown as AudioDoc[]
}

const audioSet = computed<ActiveAudio[]>(() => {
  if (isFullMovie.value && scenePlan.value) {
    // The preview scene plan is already resolved/expanded/pruned when the
    // variables preview is on — its audios are used verbatim.
    const out: ActiveAudio[] = []
    for (const entry of scenePlan.value.entries) {
      for (const a of entry.scene.audios)
        out.push({ doc: a, offset: entry.start, contextDuration: entry.duration })
    }
    const rootAudios = tvars.previewOn.value
      ? project.resolvedPreviewDoc.audios
      : project.doc.audios
    for (const a of rootAudios)
      out.push({ doc: a, offset: 0, contextDuration: contextDuration.value })
    return out
  }
  return displayAudios(contextAudios.value, activeScene.value ?? undefined).map((a) => ({
    doc: a,
    offset: 0,
    contextDuration: contextDuration.value,
  }))
})

const elements = new Map<string, HTMLAudioElement>()

function elementFor(doc: AudioDoc): HTMLAudioElement {
  let el = elements.get(doc._id)
  const amplified = Number(doc.volume) > 1 && supportsAmplifiedVolume()
  // Reload once in CORS mode when a clip first needs Web Audio. Keeping this
  // element routed afterwards avoids interruptions while adjusting volume.
  if (el && amplified && !el.crossOrigin) {
    el.pause()
    releasePreviewVolume(el)
    el.onerror = null
    el.src = ''
    elements.delete(doc._id)
    el = undefined
  }
  if (!el) {
    el = new Audio()
    el.preload = 'auto'
    if (amplified) {
      el.crossOrigin = 'anonymous'
      el.onerror = () => {
        if (
          !el?.error || elements.get(doc._id) !== el || el.dataset.proxy ||
          !/^https?:\/\//i.test(el.dataset.src ?? '')
        )
          return
        el.dataset.proxy = 'true'
        el.src = `/api/filter-media?src=${encodeURIComponent(el.dataset.src!)}`
      }
    }
    el.src = doc.src
    elements.set(doc._id, el)
  } else if (el.dataset.src !== doc.src) {
    delete el.dataset.proxy
    el.src = doc.src
  }
  el.dataset.src = doc.src
  return el
}

function sync() {
  const t = editor.playhead
  const seen = new Set<string>()

  for (const { doc, offset, contextDuration: ctxDur } of audioSet.value) {
    if (!doc.src) continue
    seen.add(doc._id)
    const el = elementFor(doc)
    const probed = probe('audio', doc.src)
    const timing = resolveAudioTiming(doc, ctxDur, Number.isFinite(el.duration) ? el.duration : probed.duration)
    const local = t - offset - timing.enter
    const windowDur = timing.stop - timing.enter
    const active = editor.playing && local >= 0 && local < windowDur

    setPreviewVolume(el, timing.volume, editor.muted, active)
    const rate = timing.speed * editor.playbackRate
    try { el.playbackRate = rate } catch { el.playbackRate = clamp(rate, 0.25, 4) }

    if (active) {
      const elapsed = timing.loop ? local % timing.pass : local
      const srcT = timing.audioBegin + elapsed * timing.speed
      if (el.ended && !timing.loop && srcT >= el.duration - 0.04) continue
      if (el.paused || Math.abs(el.currentTime - srcT) > 0.075) {
        try {
          el.currentTime = srcT
        } catch {
          /* metadata not ready yet */
        }
      }
      if (el.paused) el.play().catch(() => {})
    } else if (!el.paused) {
      el.pause()
    }
  }

  // pause & drop elements for removed items
  for (const [id, el] of elements) {
    if (!seen.has(id)) {
      el.pause()
      releasePreviewVolume(el)
      el.onerror = null
      el.src = ''
      elements.delete(id)
    }
  }
}

watch(
  [
    () => editor.playhead,
    () => editor.playing,
    () => editor.muted,
    () => editor.playbackRate,
    audioSet,
  ],
  sync,
  // immediate: elements exist (and preload) from mount, not from the first
  // playhead tick — pressing play never races the initial buffer
  { deep: false, immediate: true }
)

onBeforeUnmount(() => {
  for (const el of elements.values()) {
    el.pause()
    releasePreviewVolume(el)
    el.onerror = null
    el.src = ''
  }
  elements.clear()
})
</script>

<template>
  <span hidden />
</template>

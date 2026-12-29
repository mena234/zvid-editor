<script setup lang="ts">
import { activeAt, seconds, videoLoop, videoPhase } from '~/shared/schema/timing'
import StageTimelineGif from './TimelineGif.vue'
import { computed, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import type { VisualDoc } from '~/shared/schema/types'
import { canonicalVisualType } from '~/shared/schema/types'
import { resolveVisualTiming } from '~/utils/itemGeometry'
import { filterToCss, tintOverlayColor } from '~/utils/cssFilter'
import { hasMediaFilter } from '~/utils/ffmpegFilterGraph'
import { useEditorStore } from '~/stores/editor'
import { useProjectStore } from '~/stores/project'
import { useMediaProbe } from '~/composables/useMediaProbe'
import { useMeasuredDims } from '~/composables/useMeasuredDims'
import { extractFontFamilies, extractSvgFontFamilies, loadGoogleFonts, textFontStack } from '~/utils/fonts'
import { fontSample, textFontHtml } from '~/shared/textFontPolicy'
import {
  applyFitFactor,
  applyRendererWhiteSpace,
  fitActiveFor,
  fitBoxOf,
  measureFitFactor,
  rendererWhiteSpaceFor,
} from '~/utils/fitTextToBox'
import {
  buildIframeDoc,
  styleValueToCss,
  escapeHtml,
  isAutoHugText,
} from '~/utils/textTemplate'
import {
  TEXT_DEFAULT_FONT_FAMILY,
  TEXT_DEFAULT_FONT_SIZE,
} from '~/shared/schema/constants'
import { clamp } from '~/utils/time'
import { videoSeekTime } from '~/utils/videoTimeline'
import {
  setPreviewVolume,
  releasePreviewVolume,
  supportsAmplifiedVolume,
} from '~/utils/previewVolume'

const props = defineProps<{
  item: VisualDoc
  time: number
  contextDuration: number
  width: number
  height: number
  interactive: boolean
  /** radius is clipped by the item wrapper instead (zoom parity) */
  suppressRadius?: boolean
}>()

const editor = useEditorStore()
const project = useProjectStore()
const { probe, intrinsicOf } = useMediaProbe()
const { setMeasured } = useMeasuredDims()

const type = computed(() => canonicalVisualType(props.item.type))
const timing = computed(() => resolveVisualTiming(props.item, props.contextDuration))

/* ---------------- media (video/image/gif) ---------------- */
const probeEntry = computed(() => {
  if (type.value === 'VIDEO') return props.item.src ? probe('video', props.item.src) : null
  if (type.value === 'IMAGE' || type.value === 'GIF')
    return props.item.src ? probe('image', props.item.src) : null
  return null
})

/* error overlay tracks the displayed element itself — the probe cache can
   fail (CORS metadata, codecs) while the element still plays fine */
const mediaFailed = ref(false)
/* skeleton placeholder until the element can render a frame — the playback
   clock holds for buffering media (usePlayback), so the stage must show
   "loading" rather than looking hung */
const mediaReady = ref(false)
watch(
  () => props.item.src,
  () => {
    mediaFailed.value = false
    mediaReady.value = false
  }
)

const cssFilter = computed(() =>
  filterToCss(props.item.filter, props.width, props.height)
)
const tint = computed(() => tintOverlayColor(props.item.filter))
const filteredMedia = computed(
  () =>
    ['VIDEO', 'IMAGE', 'GIF'].includes(type.value ?? '') &&
    hasMediaFilter(props.item.filter)
)
const amplifiedVideo = ref(false)
watch(
  () => props.item.volume,
  (volume) => {
    if (Number(volume) > 1 && supportsAmplifiedVolume()) amplifiedVideo.value = true
  },
  { immediate: true }
)
const corsReadableMedia = computed(() => filteredMedia.value || amplifiedVideo.value)
const proxyMedia = ref(false)
const mediaSrc = computed(() =>
  proxyMedia.value && props.item.src
    ? `/api/filter-media?src=${encodeURIComponent(props.item.src)}`
    : props.item.src
)
watch(
  () => props.item.src,
  () => {
    proxyMedia.value = false
  }
)
function onMediaError(event: Event) {
  // A removed/replaced element may still have a queued load failure.
  if (event.target !== videoEl.value && event.target !== imgEl.value) return
  // A canvas needs CORS permission. Public hosts without CORS are retried
  // through a restricted same-origin media relay, without forwarding cookies.
  if (
    corsReadableMedia.value &&
    !proxyMedia.value &&
    /^https?:\/\//i.test(props.item.src ?? '')
  ) {
    proxyMedia.value = true
    mediaReady.value = false
    return
  }
  mediaFailed.value = true
}

const radiusStyle = computed(() => {
  const r = props.item.radius
  if (!r || props.suppressRadius) return undefined
  return `${r.tl ?? 0}px ${r.tr ?? 0}px ${r.br ?? 0}px ${r.bl ?? 0}px`
})

/* package parity for aspect-mismatched media: resize on an explicit box
   object-fits INTO the box (cover/contain); plain images are screenshot by
   the renderer with object-fit cover; videos/GIFs are scale-stretched.
   cropParams bypass this — the crop math below owns the geometry. */
const mediaFit = computed(() => {
  if (props.item.cropParams) return undefined
  const boxed =
    typeof props.item.width === 'number' &&
    typeof props.item.height === 'number'
  if (
    boxed &&
    (props.item.resize === 'cover' || props.item.resize === 'contain')
  )
    return props.item.resize
  if (type.value === 'IMAGE') return 'cover'
  return undefined /* .media default: fill */
})
const mediaFitStyle = computed(() =>
  mediaFit.value ? { objectFit: mediaFit.value } : undefined
)

/** crop math: map cropParams source rect onto the item box */
const cropInnerStyle = computed(() => {
  const crop = props.item.cropParams
  if (!crop) return null
  const natural =
    type.value === 'VIDEO'
      ? intrinsicOf('video', props.item.src)
      : intrinsicOf('image', props.item.src)
  if (!natural) return null
  const sx = props.width / crop.width
  const sy = props.height / crop.height
  return {
    position: 'absolute' as const,
    left: `${-crop.x * sx}px`,
    top: `${-crop.y * sy}px`,
    width: `${natural.width * sx}px`,
    height: `${natural.height * sy}px`,
    maxWidth: 'none',
  }
})

/* ---------------- video playback sync ---------------- */
const videoEl = ref<HTMLVideoElement>()
const mediaLength = ref<number>()
watch(() => props.item.src, () => { mediaLength.value = undefined })
function onVideoMetadata() {
  mediaFailed.value = false
  mediaLength.value = videoEl.value?.duration
  syncVideo()
}
const imgEl = ref<HTMLImageElement>()
const gifCanvas = ref<HTMLCanvasElement>()
const gifRevision = ref(0)
const gifFallback = ref(false)
const gifResampled = computed(() => {
  const item = props.item
  const t = timing.value
  return !!(item.zoom ||
    (item.enterAnimation && t.enterEnd > t.enterBegin) ||
    (item.exitAnimation && t.exitEnd > t.exitBegin &&
      (!item.transition || !item.transitionId || item.transitionId === 'none')))
})
const gifFps = computed(() => props.item.frameRate ?? (props.item.zoom ? project.defaults.frameRate : 30))
const gifTime = computed(() => {
  if (!gifResampled.value) {
    // Untransitioned GIFs retain their native centisecond timebase. The
    // compositor selects the preceding source timestamp, without fps rounding.
    const fps = project.defaults.frameRate
    const clock = Math.floor(props.time * fps + 1e-7) / fps
    return Math.max(0, clock - Math.trunc(timing.value.enterBegin * 100) / 100)
  }
  const rate = gifFps.value
  const frame = Math.floor(props.time * rate + 1e-7)
  const start = Math.trunc(timing.value.enterBegin / (1 / rate))
  return Math.max(0, (frame - start) / rate)
})
watch(() => props.item.src, () => {
  gifFallback.value = false
  gifCanvas.value = undefined
  gifRevision.value++
})
function onGifFrame(canvas: HTMLCanvasElement) {
  gifCanvas.value = canvas
  gifRevision.value++
  mediaReady.value = true
  mediaFailed.value = false
}

const loop = computed(() => type.value === 'VIDEO'
  ? videoLoop(props.item, mediaLength.value ?? probeEntry.value?.duration)
  : undefined)
const phase = computed(() => {
  if (!loop.value) return undefined
  // A paused seek displays the output frame covering the playhead. During
  // playback use continuous time so the video's audio follows that clock.
  const fps = project.defaults.frameRate
  const clock = editor.playing ? props.time : Math.floor(props.time * fps + 1e-7) / fps
  return videoPhase(loop.value, clock - timing.value.enterBegin)
})
const sourceEnd = computed(() => {
  if (loop.value) return loop.value.end
  const duration = mediaLength.value ?? probeEntry.value?.duration
  return Math.min(props.item.videoEnd ?? Infinity, duration && duration > 0 ? duration : Infinity)
})
const sourceTime = computed(() => {
  if (loop.value && phase.value) return loop.value.begin + phase.value.offset
  const elapsed = Math.max(0, props.time - timing.value.enterBegin)
  return (props.item.videoBegin ?? 0) + elapsed * (props.item.speed ?? 1)
})
const exhausted = computed(() => !loop.value && seconds(sourceTime.value) >= seconds(sourceEnd.value))
const targetMediaTime = computed(() =>
  videoSeekTime(sourceTime.value, sourceEnd.value, props.item.videoBegin)
)

const isItemVisible = computed(
  () => activeAt(props.time, timing.value.enterBegin, timing.value.exitEnd)
)

/* offscreen videos hold at preload=metadata so they never contend with the
   media that must render right now; a 3s lookahead flips them to auto just
   before they enter (data is usually already in the HTTP cache thanks to
   MediaPreload, so the flip is a cheap cache read) */
const shouldBufferVideo = computed(
  () =>
    props.time >= timing.value.enterBegin - 3 && props.time <= timing.value.exitEnd
)

let lastCycle: number | undefined
function syncVideo() {
  const v = videoEl.value
  if (!v || type.value !== 'VIDEO') return
  // The volume watcher runs before Vue replaces the plain source with its
  // CORS-enabled element. Wait for that ref before attaching a Web Audio node.
  if (amplifiedVideo.value && v.crossOrigin !== 'anonymous') return
  // The slot may outlast the source. Hold its last included picture silently
  // until the slot ends or the user seeks back inside the selected range.
  const shouldPlay = editor.playing && isItemVisible.value && !exhausted.value
  const wrapped = phase.value && phase.value.cycle !== lastCycle
  lastCycle = shouldPlay ? phase.value?.cycle : undefined
  v.playbackRate = clamp((props.item.speed ?? 1) * editor.playbackRate, 0.07, 16)
  setPreviewVolume(v, props.item.volume ?? 1, editor.muted || exhausted.value, shouldPlay)
  const drift = Math.abs(v.currentTime - targetMediaTime.value)
  // Frame stepping and restarting from a held frame must seek even one
  // adjacent frame. Only allow the browser's timestamp rounding tolerance.
  const tolerance = !shouldPlay || v.paused ? 0.000002 : loop.value ? 0.06 : 0.25

  if (!shouldPlay && !v.paused) v.pause()
  // Neither a wrap nor a seek back from the excluded end may be skipped,
  // even if the distance is smaller than the drift tolerance.
  if (drift > tolerance || (exhausted.value && v.currentTime > targetMediaTime.value) ||
      (shouldPlay && (wrapped || v.ended || v.currentTime >= sourceEnd.value))) {
    v.currentTime = targetMediaTime.value
  }
  if (shouldPlay && v.paused) v.play().catch(() => {})
}

watch([() => props.time, () => editor.playing, () => editor.muted, isItemVisible], () =>
  syncVideo()
)
watch(
  () => [props.item.volume, props.item.speed, props.item.loop, props.item.videoBegin,
    props.item.videoEnd, props.item.videoDuration, timing.value.enterBegin, editor.playbackRate],
  () => syncVideo()
)
watch(videoEl, (current, previous) => {
  if (previous) {
    previous.pause()
    releasePreviewVolume(previous)
  }
  if (current) syncVideo()
})
onBeforeUnmount(() => {
  if (videoEl.value) {
    videoEl.value.pause()
    releasePreviewVolume(videoEl.value)
  }
})

/* ---------------- TEXT ---------------- */
const fontFamily = computed(
  () => props.item.style?.fontFamily ?? TEXT_DEFAULT_FONT_FAMILY
)
/* The renderer loads every family the element references — style.fontFamily
   plus every font-family declared in its inline html and its customCode css
   (all stack families plus deterministic script fallbacks). Loading only
   style.fontFamily left the rest in whatever fallback the container had. */
const textFontFamilies = computed(() => {
  if (type.value === 'SVG') return extractSvgFontFamilies(props.item.svg ?? '', props.item.customCode?.css)
  if (type.value !== 'TEXT') return []
  return extractFontFamilies({
    style: { ...(props.item.style ?? {}), fontFamily: fontFamily.value },
    html: props.item.html,
    text: props.item.text,
    css: props.item.customCode?.css,
  })
})
watch(
  textFontFamilies,
  (families) => {
    if (type.value === 'TEXT') loadGoogleFonts(families, fontSample(props.item.text, props.item.html), { weight: props.item.style?.fontWeight, italic: props.item.style?.fontStyle === 'italic' })
    else if (type.value === 'SVG') loadGoogleFonts(families, fontSample(undefined, props.item.svg))
  },
  { immediate: true }
)

const textInnerStyle = computed(() => {
  // The capture page spreads style after the declared capture dimensions.
  const style = { width: props.item.width, height: props.item.height, ...(props.item.style ?? {}) }
  const css: Record<string, string> = { whiteSpace: rendererWhiteSpaceFor(props.item) }
  for (const [k, v] of Object.entries(style)) {
    if (v === undefined || v === null || k === 'fontFamily') continue
    css[k] = styleValueToCss(k, v)
  }
  css.fontFamily = textFontStack(fontFamily.value, fontSample(props.item.text, props.item.html))
  if (!css.fontSize) css.fontSize = TEXT_DEFAULT_FONT_SIZE
  if (!style.width) {
    css.width = 'max-content'
    css.maxWidth = 'none'
  }
  return css
})

const textHtml = computed(() => {
  if (props.item.html) return textFontHtml(props.item.html)
  return escapeHtml(props.item.text ?? '')
})

/* ---------------- fitToBox (plain DOM path) ----------------
   Mirrors package/src/lib/texts/fitTextToBox.ts: one factor in [0.5, 1] over
   font-size / line-height / letter-spacing / word-spacing, judged on painted
   ink. Factor 1 touches nothing, so an item that fits previews unchanged. */
const fitActive = computed(() => type.value === 'TEXT' && fitActiveFor(props.item))
const fitFactor = ref(1)

function runTextFit() {
  const el = textMeasureEl.value
  if (!el || type.value !== 'TEXT') return
  // restore first: a re-run must start from the author's typography, never
  // compound on top of the previous factor
  applyFitFactor(el, 1)
  fitFactor.value = 1
  if (!fitActive.value) return
  const factor = measureFitFactor((host) => {
    // measured on a transform-free copy — the stage's scale/rotation would
    // distort client rects (a rotated box reports its axis-aligned bounds)
    const clone = el.cloneNode(true) as HTMLElement
    host.appendChild(clone)
    // Plain text preserves authored newlines in both paths. HTML and explicit
    // whiteSpace declarations keep their own policy during fitting as well.
    applyRendererWhiteSpace(clone, props.item)
    return clone
  }, fitBoxOf(props.item))
  fitFactor.value = factor
  if (factor < 1) applyFitFactor(el, factor)
}

/**
 * A fit-scaled size must never reach useMeasuredDims: it feeds effectiveLayout,
 * which feeds the item box. With both axes declared the measurement is unused
 * for layout anyway.
 */
function skipTextMeasure() {
  if (!fitActive.value) return false
  const box = fitBoxOf(props.item)
  if (box.width && box.height) return true
  return fitFactor.value < 1
}

/* measurement for auto-sized TEXT (plain DOM path) */
const textMeasureEl = ref<HTMLElement>()
let ro: ResizeObserver | null = null
watch(
  textMeasureEl,
  (el) => {
    ro?.disconnect()
    ro = null
    if (el && type.value === 'TEXT') {
      ro = new ResizeObserver(() => {
        if (skipTextMeasure()) return
        // a v-show'd scene layer reports 0×0 (display:none) — writing that
        // would collapse the box of every visible instance sharing the cache
        // entry; the observer re-fires with real dims when the layer shows
        if (!el.offsetParent) return
        // offsetWidth/Height are unscaled layout px (stage scale is a transform)
        setMeasured(props.item._id, el.offsetWidth, el.offsetHeight)
      })
      ro.observe(el)
      if (!skipTextMeasure() && el.offsetParent)
        setMeasured(props.item._id, el.offsetWidth, el.offsetHeight)
    }
  },
  { immediate: true }
)

/* re-fit whenever the box, the copy or the typography changes — after the DOM
   patch, since v-html replaces the children the factor was applied to */
watch(
  () => [
    fitActive.value,
    props.item.width,
    props.item.height,
    textHtml.value,
    JSON.stringify(props.item.style ?? {}),
    textMeasureEl.value,
  ],
  () => runTextFit(),
  { flush: 'post' }
)

/* ---------------- in-place text editing ----------------
   The plain-DOM text div becomes a contenteditable while this item is the
   store's editingTextId. During the edit the v-html binding is frozen (Vue
   only rewrites innerHTML when the bound value changes — a rewrite would
   reset the caret), every input patches the doc without committing, and one
   history entry lands when editing ends. */
const isEditing = computed(
  () =>
    props.interactive &&
    editor.editingTextId === props.item._id &&
    type.value === 'TEXT' &&
    !hasCustomCode.value
)

/** what the editable shows: the RAW doc content — with variables preview on,
 *  the stage otherwise displays resolved copies, and committing a resolved
 *  string back would destroy the {{placeholders}} */
const editFrozenHtml = ref('')
const editAsHtml = ref(false)
let editSnapshot: {
  text: string | null
  html: string | null
  /** declared height to drop on the first change (box re-hugs the copy) */
  height: number | null
} | null = null
let editHeightCleared = false

let ptoSupport: boolean | null = null
function plaintextOnlySupported(): boolean {
  if (ptoSupport === null) {
    const d = document.createElement('div')
    try {
      d.contentEditable = 'plaintext-only'
      ptoSupport = d.contentEditable === 'plaintext-only'
    } catch {
      ptoSupport = false
    }
  }
  return ptoSupport
}

const editableAttr = computed<boolean | 'plaintext-only'>(() => {
  if (!isEditing.value) return false
  if (editAsHtml.value) return true
  // plain text stays plain while typing; falls back to rich CE where
  // unsupported (innerText still reads back plain)
  return plaintextOnlySupported() ? 'plaintext-only' : true
})

function selectAllIn(el: HTMLElement) {
  const sel = window.getSelection()
  if (!sel) return
  const range = document.createRange()
  range.selectNodeContents(el)
  sel.removeAllRanges()
  sel.addRange(range)
}

function beginEdit() {
  const raw = project.visualById(props.item._id)
  if (!raw) {
    // display-only clones (iterate) have no doc entry to edit
    editor.stopTextEdit(props.item._id)
    return
  }
  editAsHtml.value = raw.html != null
  editSnapshot = {
    text: raw.text ?? null,
    html: raw.html ?? null,
    height:
      isAutoHugText(raw) && typeof raw.height === 'number' ? raw.height : null,
  }
  editHeightCleared = false
  editFrozenHtml.value = raw.html ?? escapeHtml(raw.text ?? '')
  nextTick(() => {
    const el = textMeasureEl.value
    if (!el || !isEditing.value) return
    el.focus()
    selectAllIn(el)
    const seed = editor.editingTextSeed
    if (seed) {
      // type-to-edit: the key that started the edit replaces the content
      editor.editingTextSeed = null
      try {
        document.execCommand('insertText', false, seed)
      } catch {
        el.textContent = seed
      }
      onEditInput()
    }
  })
}

/** one undo step per edit session — inputs patched without committing */
function finishEdit() {
  const snap = editSnapshot
  editSnapshot = null
  if (!snap) return
  const raw = project.visualById(props.item._id)
  if (!raw) return
  if ((raw.text ?? null) !== snap.text || (raw.html ?? null) !== snap.html) {
    project.commit()
  } else if (editHeightCleared && snap.height != null) {
    // typed and typed it back — restore the box so the session is a no-op
    project.patchVisual(props.item._id, { height: snap.height }, false)
  }
  editHeightCleared = false
}

watch(isEditing, (on) => (on ? beginEdit() : finishEdit()))

function onEditInput() {
  const el = textMeasureEl.value
  if (!el || !editSnapshot) return
  const patch: Record<string, any> = editAsHtml.value
    ? { html: el.innerHTML }
    : // the trailing \n is the CE's placeholder break, not typed content
      { text: el.innerText.replace(/\n$/, '') }
  if (editSnapshot.height != null && !editHeightCleared) {
    // first change drops the declared height: the box hugs the copy while
    // typing (measured dims take over) instead of overflowing a stale box
    patch.height = undefined
    editHeightCleared = true
  }
  project.patchVisual(props.item._id, patch, false)
}

function onEditBlur() {
  editor.stopTextEdit(props.item._id)
}

function onEditKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    ;(e.target as HTMLElement).blur()
  }
}

onBeforeUnmount(() => {
  // item unmounting mid-edit (scene switch, undo) — land the pending commit
  // The store may already have cleared editingTextId before Vue unmounts us;
  // the snapshot, rather than the current selection, owns the pending edit.
  if (editSnapshot) {
    finishEdit()
    editor.stopTextEdit(props.item._id)
  }
})

/* a font swapping in changes the glyph metrics the fit was measured against */
function onFontsLoaded() {
  runTextFit()
}
onMounted(() => {
  if (type.value === 'SVG') measureSvg()
  // cached media can be renderable before Vue attaches the event listeners
  if (videoEl.value && videoEl.value.readyState >= 2) mediaReady.value = true
  if (imgEl.value?.complete && imgEl.value.naturalWidth > 0) mediaReady.value = true
  runTextFit()
  try {
    document.fonts?.ready.then(onFontsLoaded).catch(() => {})
    document.fonts?.addEventListener?.('loadingdone', onFontsLoaded)
  } catch {
    /* no FontFaceSet — the fit just uses the metrics it has */
  }
})
onBeforeUnmount(() => {
  ro?.disconnect()
  try {
    document.fonts?.removeEventListener?.('loadingdone', onFontsLoaded)
  } catch {
    /* ignore */
  }
})

/* ---------------- SVG ---------------- */
const svgMarkup = computed(() => props.item.svg ?? '')

function measureSvg() {
  if (props.item.width !== undefined && props.item.height !== undefined) return
  try {
    const doc = new DOMParser().parseFromString(svgMarkup.value, 'image/svg+xml')
    const svg = doc.documentElement
    if (svg.tagName.toLowerCase() !== 'svg') return
    let w = parseFloat(svg.getAttribute('width') ?? '')
    let h = parseFloat(svg.getAttribute('height') ?? '')
    if (!w || !h) {
      const vb = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number)
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
        w = w || vb[2]
        h = h || vb[3]
      }
    }
    if (w && h) setMeasured(props.item._id, w, h)
  } catch {
    /* invalid svg — ignore */
  }
}
watch(svgMarkup, () => {
  if (type.value === 'SVG') measureSvg()
})

/* ---------------- customCode rendering ----------------
   CSS-only code runs live in a Shadow DOM (document fonts, exact metrics);
   JS code needs script execution → sandboxed iframe. */
const hasCustomCode = computed(
  () =>
    (type.value === 'TEXT' || type.value === 'SVG') &&
    !!(props.item.customCode?.css || props.item.customCode?.js)
)
const needsIframe = computed(() => hasCustomCode.value && !!props.item.customCode?.js)
const cssOnlyCode = computed(() => hasCustomCode.value && !needsIframe.value)

const animationMs = computed(() => project.isImage || !isItemVisible.value ? undefined
  : Math.max(0, props.time - timing.value.enterBegin) * 1000)
const codeFrame = ref<HTMLIFrameElement>()
function seekFrame() {
  if (animationMs.value === undefined) return
  codeFrame.value?.contentWindow?.postMessage({ type: 'zvid-time', ms: animationMs.value }, '*')
}
watch(animationMs, seekFrame)

const iframeDoc = computed(() => {
  if (!hasCustomCode.value) return ''
  return buildIframeDoc({
    html: type.value === 'TEXT' ? (props.item.html ?? undefined) : undefined,
    text: type.value === 'TEXT' ? (props.item.text ?? undefined) : undefined,
    svg: type.value === 'SVG' ? svgMarkup.value : undefined,
    style: props.item.style,
    customCss: props.item.customCode?.css,
    customJs: props.item.customCode?.js,
    width: props.item.width,
    height: props.item.height,
    // the iframe owns its document, so it fits itself (same routine)
    fitToBox: type.value === 'TEXT' && props.item.fitToBox === true,
  })
})
</script>

<template>
  <!-- VIDEO -->
  <div v-if="type === 'VIDEO'" class="media-box" :style="{ borderRadius: radiusStyle }">
    <video
      :key="`${corsReadableMedia}:${mediaSrc}`"
      ref="videoEl"
      class="media"
      :crossorigin="corsReadableMedia ? 'anonymous' : undefined"
      :src="mediaSrc"
      :class="{ 'filter-source': filteredMedia }"
      :style="cropInnerStyle ?? mediaFitStyle"
      :preload="shouldBufferVideo ? 'auto' : 'metadata'"
      playsinline
      @loadedmetadata="onVideoMetadata"
      @loadeddata="mediaReady = true"
      @error="onMediaError"
    />
    <StageFilteredMedia
      v-if="filteredMedia && !mediaFailed"
      :media="videoEl"
      :filter="item.filter!"
      :width="width"
      :height="height"
      :fit="mediaFit"
      :crop="item.cropParams"
      :radius="suppressRadius ? undefined : item.radius"
      :time="time"
      :playing="editor.playing"
      :visible="isItemVisible"
    />
    <div v-if="!mediaReady && !mediaFailed" class="media-loading">
      <UiIcon name="video" :size="20" />
    </div>
    <div v-if="mediaFailed" class="media-error">
      <UiIcon name="warning" :size="18" />
      <span>video failed to load</span>
    </div>
  </div>

  <!-- IMAGE / GIF -->
  <div
    v-else-if="type === 'IMAGE' || type === 'GIF'"
    class="media-box"
    :style="{ borderRadius: radiusStyle }"
  >
    <StageTimelineGif
      v-if="type === 'GIF' && !gifFallback && item.src"
      :src="item.src"
      :time="gifTime"
      :fps="gifFps"
      :round-to-frame="gifResampled"
      :class="{ 'filter-source': filteredMedia }"
      :style="cropInnerStyle ?? mediaFitStyle"
      @frame="onGifFrame"
      @fallback="gifFallback = true; gifCanvas = undefined"
    />
    <img
      v-else
      :key="`${filteredMedia}:${mediaSrc}`"
      ref="imgEl"
      class="media"
      :crossorigin="filteredMedia ? 'anonymous' : undefined"
      :src="mediaSrc"
      :class="{ 'filter-source': filteredMedia }"
      :style="cropInnerStyle ?? mediaFitStyle"
      :fetchpriority="isItemVisible ? 'high' : 'low'"
      draggable="false"
      @load="mediaFailed = false; mediaReady = true"
      @error="onMediaError"
    />
    <StageFilteredMedia
      v-if="filteredMedia && !mediaFailed"
      :media="gifCanvas ?? imgEl"
      :frame-revision="gifRevision"
      :filter="item.filter!"
      :width="width"
      :height="height"
      :fit="mediaFit"
      :crop="item.cropParams"
      :radius="suppressRadius ? undefined : item.radius"
      :time="time"
      :playing="editor.playing"
      :visible="isItemVisible"
      :animated="type === 'GIF'"
    />
    <div v-if="!mediaReady && !mediaFailed" class="media-loading">
      <UiIcon name="image" :size="20" />
    </div>
    <div v-if="mediaFailed" class="media-error">
      <UiIcon name="warning" :size="18" />
      <span>image failed to load</span>
    </div>
  </div>

  <!-- TEXT -->
  <div v-else-if="type === 'TEXT'" class="text-box">
    <iframe
      v-if="needsIframe"
      class="code-frame"
      ref="codeFrame"
      @load="seekFrame"
      :srcdoc="iframeDoc"
      sandbox="allow-scripts"
      scrolling="no"
      title="animated element preview"
    />
    <StageShadowContent
      v-else-if="cssOnlyCode"
      :time-ms="animationMs"
      :item-id="item._id"
      :html="textHtml"
      :plain-text="!item.html"
      :style-object="item.style"
      :custom-css="item.customCode?.css"
      :explicit-width="item.width"
      :explicit-height="item.height"
      :fit-to-box="item.fitToBox === true"
    />
    <div
      v-else
      ref="textMeasureEl"
      class="text-inner"
      dir="auto"
      :class="{ editing: isEditing }"
      :style="textInnerStyle"
      :contenteditable="editableAttr"
      spellcheck="false"
      @input="onEditInput"
      @blur="onEditBlur"
      @keydown="onEditKeydown"
      v-html="isEditing ? editFrozenHtml : textHtml"
    />
    <!-- shadow-DOM measurer for the iframe path -->
    <StageMeasureGhost
      v-if="needsIframe"
      :item-id="item._id"
      :html="textHtml"
      :plain-text="!item.html"
      :style-object="item.style"
      :custom-css="item.customCode?.css"
      :explicit-width="item.width"
      :explicit-height="item.height"
    />
  </div>

  <!-- SVG -->
  <div
    v-else-if="type === 'SVG'"
    class="svg-box"
    :style="{ filter: cssFilter || undefined }"
  >
    <iframe
      v-if="needsIframe"
      class="code-frame"
      ref="codeFrame"
      @load="seekFrame"
      :srcdoc="iframeDoc"
      sandbox="allow-scripts"
      scrolling="no"
      title="animated svg preview"
    />
    <StageShadowContent
      v-else
      :item-id="item._id"
      :time-ms="animationMs"
      :svg="svgMarkup"
      :style-object="item.style"
      :custom-css="item.customCode?.css"
      :explicit-width="item.width ?? Math.round(width)"
      :explicit-height="item.height ?? Math.round(height)"
    />
    <div v-if="tint" class="tint" :style="{ background: tint }" />
  </div>

  <div v-else class="unknown-box">
    <UiIcon name="warning" :size="16" />
    {{ item.type }}
  </div>
</template>

<style>
/* Match the capture document's universal reset without overriding authored
   inline HTML rules. :where keeps the reset at universal-selector specificity. */
:where(.text-inner, .text-inner *) {
  margin: 0;
  padding: 0;
  box-sizing: content-box;
  background: transparent;
}
</style>

<style scoped>
.media-box {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
.media {
  width: 100%;
  height: 100%;
  object-fit: fill; /* videos/GIFs are scale-stretched by the package;
                       images and boxed resize override via mediaFitStyle */
  display: block;
}
.tint {
  position: absolute;
  inset: 0;
  mix-blend-mode: multiply;
  pointer-events: none;
}
.filter-source {
  opacity: 0;
}
/* skeleton shown while the media element buffers — a placeholder, not a
   spinner: neutral panel + shimmer sweep + faint media-type icon */
.media-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-2);
  color: var(--text-3);
  overflow: hidden;
  pointer-events: none;
}
.media-loading::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    100deg,
    transparent 32%,
    color-mix(in srgb, var(--text-3) 14%, transparent) 50%,
    transparent 68%
  );
  transform: translateX(-100%);
  animation: media-shimmer 1.3s ease-in-out infinite;
}
@keyframes media-shimmer {
  to {
    transform: translateX(100%);
  }
}
.media-error {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: color-mix(in srgb, var(--bg-1) 88%, transparent);
  color: var(--red);
  font-size: 12px;
  border: 1px dashed var(--red);
}
.text-box {
  position: relative;
  width: 100%;
  height: 100%;
}
.text-inner {
  position: absolute;
  top: 0;
  left: 0;
}
.text-inner.ghost {
  visibility: hidden;
  pointer-events: none;
}
.text-inner.editing {
  cursor: text;
  user-select: text;
  outline: none;
  caret-color: currentColor;
  /* an emptied text still needs a visible caret slot */
  min-width: 4px;
  min-height: 1em;
}
.svg-box {
  position: relative;
  width: 100%;
  height: 100%;
}
.code-frame {
  width: 100%;
  height: 100%;
  border: none;
  background: transparent;
  pointer-events: none;
  overflow: hidden;
}
.unknown-box {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 100%;
  background: color-mix(in srgb, var(--red) 14%, transparent);
  border: 1px dashed var(--red);
  color: var(--red);
  font-size: 11px;
}
</style>

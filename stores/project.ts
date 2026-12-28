import { defineStore } from 'pinia'
import type {
  ProjectDoc,
  VisualDoc,
  AudioDoc,
  SceneDoc,
  RawSubtitle,
} from '~/shared/schema/types'
import { canonicalVisualType } from '~/shared/schema/types'
import {
  importProject,
  exportProject,
  exportProjectString,
  newProjectDoc,
  makeId,
} from '~/shared/schema/normalize'
import {
  resolveProjectDefaults,
  resolveVisualTiming,
  clampDesignTiming,
} from '~/shared/schema/defaults'
import { projectTotalDuration } from '~/shared/schema/scenePlan'
import {
  resolveDocPreview,
  hasTemplateMarkers,
  isValidPath,
} from '~/shared/template/engine'
import { useEditorStore } from '~/stores/editor'
import { normalizeLibraryRectangle, stretchSvgToBox } from '~/utils/svgMarkup'

const STORAGE_KEY = 'zvid-editor:autosave'
const HISTORY_LIMIT = 100

/** Time-domain item fields never allowed in image projects (plan D2). */
const IMAGE_STRIPPED_ITEM_FIELDS = [
  'enterBegin',
  'enterEnd',
  'exitBegin',
  'exitEnd',
  'enterAnimation',
  'exitAnimation',
  'transition',
  'transitionId',
  'transitionDuration',
  'videoBegin',
  'videoEnd',
  'videoDuration',
  'loop',
  'volume',
  'speed',
] as const

interface HistoryState {
  stack: string[]
  index: number
}

interface AddMediaOptions {
  /**
   * Grow the destination timeline to this absolute end time before adding the
   * item. The growth and insertion are captured by the add action's one
   * history commit, so a single undo removes both.
   */
  extendDurationTo?: number
  /** Reactive/probe-derived duration of the editing context, when available. */
  currentDuration?: number
  /** Known audio source duration, used to make room for endpoint insertion. */
  sourceDuration?: number
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v))
}

/** Migrate the legacy rectangle before history/autosave captures the document. */
function normalizeLibraryShapes(doc: ProjectDoc) {
  for (const visuals of [doc.visuals, ...(doc.scenes ?? []).map((scene) => scene.visuals)]) {
    for (const item of visuals) {
      if (
        canonicalVisualType(item.type) === 'SVG' && typeof item.svg === 'string' &&
        !item.customCode && !item.style
      ) {
        item.svg = normalizeLibraryRectangle(item.svg)
      }
    }
  }
}

/** Keep a naturally sized media window attached to source trim/speed edits.
 * Deliberately longer/shorter windows keep their authored length. */
function mediaTimingPatch(item: Record<string, any>, patch: Record<string, any>, audio = false) {
  if (!audio && (patch.loop ?? item.loop) === true) return patch
  const beginKey = audio ? 'audioBegin' : 'videoBegin'
  const endKey = audio ? 'audioEnd' : 'videoEnd'
  const enterKey = audio ? 'enter' : 'enterBegin'
  const exitKey = audio ? 'exit' : 'exitEnd'
  if (exitKey in patch || !['speed', beginKey, endKey].some((key) => key in patch)) return patch
  if (typeof item[endKey] !== 'number' || typeof item[exitKey] !== 'number') return patch
  const oldEnd = (item[enterKey] ?? 0) + (item[endKey] - (item[beginKey] ?? 0)) / (item.speed ?? 1)
  if (Math.abs(oldEnd - item[exitKey]) > 0.002) return patch
  const next = { ...item, ...patch }
  const end = (next[enterKey] ?? 0) + (next[endKey] - (next[beginKey] ?? 0)) / (next.speed ?? 1)
  if (!Number.isFinite(end) || end <= (next[enterKey] ?? 0)) return patch
  return { ...patch, [exitKey]: round3(end), ...(!audio && item.exitBegin === item.exitEnd ? { exitBegin: round3(end) } : {}) }
}

const EXACT_DURATION_PLACEHOLDER = /^\{\{\s*([^{}]+?)\s*\}\}$/

/**
 * Raise the numeric default addressed by an exact duration placeholder while
 * keeping the document's template binding intact. The scope order mirrors the
 * template engine: a scene variable shadows a project variable with the same
 * root name, including for nested dot paths.
 */
function raiseTemplateDurationDefault(
  rawDuration: unknown,
  requiredEnd: number,
  scopes: unknown[]
): boolean {
  if (typeof rawDuration !== 'string') return false
  const match = EXACT_DURATION_PLACEHOLDER.exec(rawDuration)
  const path = match?.[1]?.trim()
  if (!path || !isValidPath(path)) return false

  const segments = path.split('.')
  const root = segments[0]
  const scope = scopes.find(
    (candidate) =>
      !!candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Object.prototype.hasOwnProperty.call(candidate, root)
  ) as Record<string, unknown> | undefined
  if (!scope) return false

  let parent: any = scope
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]
    if (
      !parent ||
      typeof parent !== 'object' ||
      !Object.prototype.hasOwnProperty.call(parent, segment)
    ) {
      return false
    }
    parent = parent[segment]
  }

  const leaf = segments[segments.length - 1]
  if (
    !parent ||
    typeof parent !== 'object' ||
    !Object.prototype.hasOwnProperty.call(parent, leaf)
  ) {
    return false
  }
  const previous = parent[leaf]
  if (
    typeof previous !== 'number' ||
    !Number.isFinite(previous) ||
    previous >= requiredEnd
  ) {
    return false
  }
  parent[leaf] = requiredEnd
  return true
}

export const useProjectStore = defineStore('project', {
  state: () => ({
    doc: newProjectDoc() as ProjectDoc,
    history: { stack: [], index: -1 } as HistoryState,
    dirty: false,
    lastSavedAt: 0,
    importWarnings: [] as string[],
  }),

  getters: {
    defaults(state) {
      return resolveProjectDefaults(state.doc)
    },
    /** Still-image project (D6): timeline/audio/subtitle UI collapses away. */
    isImage(state): boolean {
      return state.doc.type === 'image'
    },
    hasScenes(state): boolean {
      return !!state.doc.scenes?.length
    },
    canUndo(state): boolean {
      return state.history.index > 0
    },
    canRedo(state): boolean {
      return state.history.index < state.history.stack.length - 1
    },
    /** All visuals of the current editing context (root or a scene). */
    visualById(state) {
      return (id: string): VisualDoc | undefined => {
        const inRoot = state.doc.visuals.find((v) => v._id === id)
        if (inRoot) return inRoot
        for (const s of state.doc.scenes ?? []) {
          const hit = s.visuals.find((v) => v._id === id)
          if (hit) return hit
        }
        return undefined
      }
    },
    audioById(state) {
      return (id: string): AudioDoc | undefined => {
        const inRoot = state.doc.audios.find((a) => a._id === id)
        if (inRoot) return inRoot
        for (const s of state.doc.scenes ?? []) {
          const hit = s.audios.find((a) => a._id === id)
          if (hit) return hit
        }
        return undefined
      }
    },
    sceneByEditorId(state) {
      return (id: string): SceneDoc | undefined =>
        state.doc.scenes?.find((s) => s._id === id)
    },
    /** Editing context ('root' or scene _id) a visual lives in. */
    contextOfVisual(state) {
      return (id: string): string => {
        for (const s of state.doc.scenes ?? [])
          if (s.visuals.some((v) => v._id === id)) return s._id
        return 'root'
      }
    },
    /**
     * Store-side duration of an editing context — static fields only (no
     * media probes), for edit-time invariants like the design-element cap.
     * Returns -1 for scenes whose duration is only knowable from probes
     * (auto "-1" / placeholder); the root of a scenes project approximates
     * the total movie length.
     */
    contextDurationOf(state) {
      const sceneDuration = (s: SceneDoc) =>
        typeof s.duration === 'number' && s.duration > 0 ? s.duration : -1
      return (context: string): number => {
        if (context !== 'root') {
          const s = state.doc.scenes?.find((x) => x._id === context)
          if (s) return sceneDuration(s)
        }
        return projectTotalDuration(state.doc, () => undefined)
      }
    },
    /** Template variable defaults (live in the export-passthrough `extra`). */
    variables(state): Record<string, unknown> {
      const v = state.doc.extra?.variables
      return v && typeof v === 'object' && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {}
    },
    /**
     * WYSIWYG preview document: iterate expanded, condition-falsy content
     * pruned, placeholders substituted — what orch renders with the current
     * defaults. Identical to `doc` when the preview toggle is off or the
     * project uses no template features. Display-only; never persisted.
     */
    resolvedPreviewDoc(state): ProjectDoc {
      const editor = useEditorStore()
      if (!editor.variablesPreview) return state.doc
      const vars = this.variables
      if (!Object.keys(vars).length && !hasTemplateMarkers(state.doc)) {
        return state.doc
      }
      return resolveDocPreview(state.doc, vars)
    },
  },

  actions: {
    /* ---------------- history ---------------- */
    commit() {
      normalizeLibraryShapes(this.doc)
      const snapshot = JSON.stringify(this.doc)
      const h = this.history
      if (h.stack[h.index] === snapshot) return
      h.stack = h.stack.slice(0, h.index + 1)
      h.stack.push(snapshot)
      if (h.stack.length > HISTORY_LIMIT) h.stack.shift()
      h.index = h.stack.length - 1
      this.dirty = true
      this.autosaveSoon()
    },
    undo() {
      if (!this.canUndo) return
      this.history.index -= 1
      this.doc = JSON.parse(this.history.stack[this.history.index])
      this.dirty = true
      this.autosaveSoon()
    },
    redo() {
      if (!this.canRedo) return
      this.history.index += 1
      this.doc = JSON.parse(this.history.stack[this.history.index])
      this.dirty = true
      this.autosaveSoon()
    },
    resetHistory() {
      normalizeLibraryShapes(this.doc)
      this.history = { stack: [JSON.stringify(this.doc)], index: 0 }
    },

    /* ---------------- persistence ---------------- */
    autosaveSoon() {
      if (typeof window === 'undefined') return
      const w = window as any
      clearTimeout(w.__zvidAutosaveTimer)
      w.__zvidAutosaveTimer = setTimeout(() => this.autosaveNow(), 600)
    },
    autosaveNow() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.doc))
        this.lastSavedAt = Date.now()
      } catch {
        /* storage full/blocked — non-fatal */
      }
    },
    loadAutosave(): boolean {
      try {
        const raw = localStorage.getItem(STORAGE_KEY)
        if (!raw) return false
        this.doc = JSON.parse(raw)
        this.resetHistory()
        return true
      } catch {
        return false
      }
    },

    /* ---------------- project lifecycle ---------------- */
    newProject(type: 'video' | 'image' = 'video') {
      this.doc = newProjectDoc(type)
      this.importWarnings = []
      this.resetHistory()
      this.autosaveNow()
    },
    loadRaw(raw: unknown, { undoable = false }: { undoable?: boolean } = {}) {
      const { doc, warnings } = importProject(raw)
      // Validate first, then preserve even edits that have not yet committed.
      // Opening an existing project still starts a fresh history by default.
      if (undoable) this.commit()
      this.doc = doc
      this.importWarnings = warnings
      if (undoable) this.commit()
      else this.resetHistory()
      this.autosaveNow()
    },
    exportRaw(): Record<string, any> {
      return exportProject(this.doc)
    },
    exportString(): string {
      return exportProjectString(this.doc)
    },

    /* ---------------- project settings ---------------- */
    patchProject(patch: Partial<ProjectDoc>) {
      Object.assign(this.doc, patch)
      if (!this.isImage && 'duration' in patch) {
        // a longer timeline must not stretch design elements past their cap
        const ctx = this.contextDurationOf('root')
        for (const v of this.doc.visuals) clampDesignTiming(v, ctx)
      }
      this.commit()
    },

    /* ---------------- template variables ---------------- */
    setVariable(name: string, value: unknown) {
      const extra = (this.doc.extra ??= {})
      const vars =
        extra.variables &&
        typeof extra.variables === 'object' &&
        !Array.isArray(extra.variables)
          ? (extra.variables as Record<string, unknown>)
          : (extra.variables = {})
      vars[name] = value
      this.commit()
    },
    renameVariable(oldName: string, newName: string) {
      const vars = this.doc.extra?.variables as Record<string, unknown> | undefined
      if (!vars || !(oldName in vars) || oldName === newName || newName in vars) return
      // rebuild to keep declaration order (orch declares variables in order)
      const next: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(vars)) next[k === oldName ? newName : k] = v
      this.doc.extra!.variables = next
      this.commit()
    },
    removeVariable(name: string) {
      const vars = this.doc.extra?.variables as Record<string, unknown> | undefined
      if (!vars || !(name in vars)) return
      delete vars[name]
      if (!Object.keys(vars).length) {
        delete this.doc.extra!.variables
        if (!Object.keys(this.doc.extra!).length) delete this.doc.extra
      }
      this.commit()
    },

    /* ---------------- collections (context-aware) ---------------- */
    /** context: 'root' or a scene _id */
    visualsOf(context: string): VisualDoc[] {
      if (context === 'root') return this.doc.visuals
      return this.sceneByEditorId(context)?.visuals ?? []
    },
    audiosOf(context: string): AudioDoc[] {
      if (context === 'root') return this.doc.audios
      return this.sceneByEditorId(context)?.audios ?? []
    },

    addVisual(
      context: string,
      item: Record<string, any>,
      options: AddMediaOptions = {}
    ): VisualDoc {
      const doc: VisualDoc = { ...item, _id: makeId('vis') } as VisualDoc
      if (this.isImage) {
        // image projects: everything is "always on" — timing/transition
        // fields are rejected by orch/package, so never let them in
        for (const k of IMAGE_STRIPPED_ITEM_FIELDS) delete (doc as any)[k]
      } else {
        if (options.extendDurationTo !== undefined) {
          this.extendContextDuration(
            context,
            options.extendDurationTo,
            options.currentDuration,
            false
          )
        }
        if (doc.track === undefined) {
          const editor = useEditorStore()
          const track = nextFreeTrack(
            this.visualsOf(context).map((v) =>
              typeof v.track === 'number' ? v.track : 0
            ),
            editor.extraVisualTracks
          )
          if (track > 0) doc.track = track
        }
      }
      if (!this.isImage) clampDesignTiming(doc, this.contextDurationOf(context))
      this.visualsOf(context).push(doc)
      if (context !== 'root' && options.extendDurationTo !== undefined) {
        // Auto scenes grow from the inserted item's explicit end. Re-evaluate
        // root overlays after insertion so that duration change is captured in
        // the same undo snapshot as the media add.
        this.clampRootDesignVisuals()
      }
      this.commit()
      return doc
    },
    isAutomaticContext(context: string): boolean {
      return context === 'root' ? this.doc.durationMode === 'auto'
        : !(Number(this.sceneByEditorId(context)?.duration) > 0)
    },
    addAudio(
      context: string,
      item: Record<string, any>,
      options: AddMediaOptions = {}
    ): AudioDoc {
      const doc: AudioDoc = { ...item, _id: makeId('aud') } as AudioDoc
      // image projects have no audio — the panels are hidden, this is the
      // backstop (returned doc is simply not attached to the document)
      if (this.isImage) return doc
      if (!doc.matchDuration && this.isAutomaticContext(context) && doc.audioEnd === undefined &&
        typeof options.sourceDuration === 'number' && Number.isFinite(options.sourceDuration)) {
        doc.audioEnd = options.sourceDuration
      }
      // Library / URL additions follow the cursor in the active timeline.
      // Preserve explicit placement from pasted JSON or duration-aware uploads.
      const editor = useEditorStore()
      let extendDurationTo = doc.matchDuration ? undefined : options.extendDurationTo
      if (doc.enter === undefined) {
        const playhead = Number.isFinite(editor.playhead) ? editor.playhead : 0
        const enter = round3(Math.max(0, playhead))
        doc.enter = enter || undefined
        const currentDuration =
          typeof options.currentDuration === 'number' &&
          Number.isFinite(options.currentDuration)
            ? options.currentDuration
            : this.contextDurationOf(context)
        if (doc.matchDuration && enter >= currentDuration) doc.enter = undefined
        if (
          !doc.matchDuration && doc.exit === undefined && extendDurationTo === undefined &&
          currentDuration >= 0 && enter >= round3(currentDuration)
        ) {
          // A new clip at the endpoint needs a visible, playable window. Use
          // metadata when known; otherwise reserve five seconds while the URL
          // loads. Existing in-timeline and explicitly timed items keep their
          // natural-length / looping semantics.
          const sourceEnd = typeof doc.audioEnd === 'number'
            ? doc.audioEnd : options.sourceDuration
          const sourceBegin = typeof doc.audioBegin === 'number' ? doc.audioBegin : 0
          const speed = typeof doc.speed === 'number' && doc.speed > 0 ? doc.speed : 1
          const span = typeof sourceEnd === 'number' && Number.isFinite(sourceEnd) && sourceEnd > sourceBegin
            ? (sourceEnd - sourceBegin) / speed : 5
          extendDurationTo = round3(enter + Math.max(0.001, span))
          if (context !== 'root' && this.sceneByEditorId(context)?.duration === -1) {
            // An auto scene grows from its items rather than its -1 duration.
            doc.exit = extendDurationTo
          }
        }
      }
      if (extendDurationTo !== undefined) {
        this.extendContextDuration(
          context,
          extendDurationTo,
          options.currentDuration,
          false
        )
      }
      if (doc.track === undefined) {
        const track = nextFreeTrack(
          this.audiosOf(context).map((a) =>
            typeof a.track === 'number' ? a.track : 0
          ),
          editor.extraAudioTracks
        )
        if (track > 0) doc.track = track
      }
      this.audiosOf(context).push(doc)
      if (context !== 'root' && extendDurationTo !== undefined) {
        this.clampRootDesignVisuals()
      }
      this.commit()
      return doc
    },

    /**
     * Extend a flat project or an explicit-duration scene without ever
     * shortening it. `currentDuration` lets callers supply the probe-derived
     * duration shown by the timeline (important for scene projects). Auto
     * scenes remain auto. For an exact {{duration}} placeholder, its scoped
     * numeric default is raised instead of replacing the template binding.
     */
    extendContextDuration(
      context: string,
      requiredEnd: number,
      currentDuration?: number,
      commit = true
    ): boolean {
      if (this.isImage || !Number.isFinite(requiredEnd) || requiredEnd <= 0)
        return false
      // Auto project duration is derived, never written back as a sticky floor.
      // Explicit scenes in these projects keep the length the user chose.
      if (this.doc.durationMode === 'auto') return false

      const end = round3(requiredEnd)
      const suppliedCurrent =
        typeof currentDuration === 'number' &&
        Number.isFinite(currentDuration) &&
        currentDuration > 0
          ? currentDuration
          : undefined

      if (context === 'root') {
        if (typeof this.doc.duration === 'string') {
          if (
            !raiseTemplateDurationDefault(this.doc.duration, end, [
              this.doc.extra?.variables,
            ])
          ) {
            return false
          }
        } else {
          const current = Math.max(
            suppliedCurrent ?? this.contextDurationOf(context),
            typeof this.doc.duration === 'number' ? this.doc.duration : 0
          )
          if (end <= current) return false
          this.doc.duration = end
        }
        for (const v of this.doc.visuals) clampDesignTiming(v, end)
      } else {
        const scene = this.sceneByEditorId(context)
        if (!scene) return false
        // The media item itself carries an explicit end, so an auto scene's
        // planner expands after insertion without replacing its -1 sentinel.
        if (scene.duration === -1) return false
        if (typeof scene.duration === 'string') {
          if (
            !raiseTemplateDurationDefault(scene.duration, end, [
              (scene as any).variables,
              this.doc.extra?.variables,
            ])
          ) {
            return false
          }
        } else if (typeof scene.duration === 'number' && scene.duration > 0) {
          const current = Math.max(
            suppliedCurrent ?? this.contextDurationOf(context),
            scene.duration
          )
          if (end <= current) return false
          scene.duration = end
        } else {
          return false
        }
        for (const v of scene.visuals) clampDesignTiming(v, end)
        this.clampRootDesignVisuals()
      }

      if (commit) this.commit()
      return true
    },

    patchVisual(id: string, patch: Record<string, any>, commit = true) {
      const v = this.visualById(id)
      if (!v) return
      if (canonicalVisualType(v.type) === 'VIDEO') patch = mediaTimingPatch(v, patch)
      for (const [k, val] of Object.entries(patch)) {
        if (val === undefined) delete (v as any)[k]
        else (v as any)[k] = val
      }
      const hasNumericSizePatch =
        (typeof patch.width === 'number' && Number.isFinite(patch.width)) ||
        (typeof patch.height === 'number' && Number.isFinite(patch.height))
      if (
        hasNumericSizePatch &&
        canonicalVisualType(v.type) === 'SVG' &&
        typeof v.svg === 'string'
      ) {
        // Persist the viewport mode as part of the same resize transaction so
        // package rendering matches the editor preview and undo stays atomic.
        v.svg = stretchSvgToBox(v.svg)
      }
      if (!this.isImage) {
        // when only the start edge moved, keep the (user-set) end and pull
        // the start instead of silently moving the edge they didn't touch
        const prefer =
          'enterBegin' in patch && !('exitEnd' in patch) ? 'start' : 'end'
        clampDesignTiming(v, this.contextDurationOf(this.contextOfVisual(id)), prefer)
      }
      if (commit) this.commit()
    },
    patchAudio(id: string, patch: Record<string, any>, commit = true) {
      const a = this.audioById(id)
      if (!a) return
      if (patch.matchDuration === true) delete a.exit
      if (!a.matchDuration) patch = mediaTimingPatch(a, patch, true)
      if ('exit' in patch && !('matchDuration' in patch)) delete a.matchDuration
      for (const [k, val] of Object.entries(patch)) {
        if (val === undefined) delete (a as any)[k]
        else (a as any)[k] = val
      }
      if (commit) this.commit()
    },
    /** Replace a visual's raw content wholesale (raw JSON tab). */
    replaceVisual(id: string, next: Record<string, any>) {
      const replaceIn = (arr: VisualDoc[]) => {
        const i = arr.findIndex((v) => v._id === id)
        if (i >= 0) {
          arr[i] = { ...clone(next), _id: id } as VisualDoc
          return true
        }
        return false
      }
      if (!replaceIn(this.doc.visuals)) {
        for (const s of this.doc.scenes ?? []) if (replaceIn(s.visuals)) break
      }
      const replaced = this.visualById(id)
      if (replaced && !this.isImage)
        clampDesignTiming(replaced, this.contextDurationOf(this.contextOfVisual(id)))
      this.commit()
    },

    removeVisual(id: string) {
      const rm = (arr: VisualDoc[]) => {
        const i = arr.findIndex((v) => v._id === id)
        if (i >= 0) arr.splice(i, 1)
        return i >= 0
      }
      if (!rm(this.doc.visuals)) {
        for (const s of this.doc.scenes ?? []) if (rm(s.visuals)) break
      }
      this.commit()
    },
    removeAudio(id: string) {
      const rm = (arr: AudioDoc[]) => {
        const i = arr.findIndex((a) => a._id === id)
        if (i >= 0) arr.splice(i, 1)
        return i >= 0
      }
      if (!rm(this.doc.audios)) {
        for (const s of this.doc.scenes ?? []) if (rm(s.audios)) break
      }
      this.commit()
    },

    duplicateVisual(id: string): VisualDoc | undefined {
      const find = (arr: VisualDoc[]) => arr.find((v) => v._id === id)
      let src = find(this.doc.visuals)
      let arr: VisualDoc[] = this.doc.visuals
      if (!src) {
        for (const s of this.doc.scenes ?? []) {
          const hit = find(s.visuals)
          if (hit) {
            src = hit
            arr = s.visuals
            break
          }
        }
      }
      if (!src) return
      const copy = { ...clone(src), _id: makeId('vis') } as VisualDoc
      if (copy.id) copy.id = `${copy.id}-copy`
      // offset slightly so the duplicate is visible
      copy.x = (copy.x ?? 0) + 24
      copy.y = (copy.y ?? 0) + 24
      if (copy.position && copy.position !== 'custom') {
        copy.anchor = copy.anchor ?? (copy.position as any)
        copy.position = 'custom'
      }
      if (!this.isImage)
        clampDesignTiming(copy, this.contextDurationOf(this.contextOfVisual(id)))
      arr.push(copy)
      this.commit()
      return copy
    },
    duplicateAudio(id: string): AudioDoc | undefined {
      const src = this.audioById(id)
      if (!src) return
      const copy = { ...clone(src), _id: makeId('aud') } as AudioDoc
      const arr = this.doc.audios.includes(src as any)
        ? this.doc.audios
        : (this.doc.scenes ?? []).find((s) => s.audios.includes(src as any))?.audios
      arr?.push(copy)
      this.commit()
      return copy
    },

    bumpTrack(id: string, delta: number) {
      const v = this.visualById(id)
      if (!v) return
      v.track = Math.max(0, (v.track ?? 0) + delta)
      this.commit()
    },

    /* ---------------- image-mode layer order ---------------- */
    /** Visuals of a context in paint order (bottom → top) — the same stable
     *  track-then-start sort the stage and the renderer apply. */
    zOrderOf(context: string): VisualDoc[] {
      return [...this.visualsOf(context)].sort(
        (a, b) =>
          (a.track ?? 0) - (b.track ?? 0) ||
          ((a as any).enterBegin ?? 0) - ((b as any).enterBegin ?? 0)
      )
    },

    /** Image projects: set the paint order outright (bottom → top).
     *  The array order becomes the z-order and per-item `track` is dropped,
     *  so the array alone drives stacking in the stage and the renderer
     *  (both sort stably). Video projects keep track/timeline semantics. */
    applyLayerOrder(context: string, orderedIds: string[]) {
      if (!this.isImage) return
      const arr = this.visualsOf(context)
      if (orderedIds.length !== arr.length) return
      const byId = new Map(arr.map((v) => [v._id, v]))
      if (orderedIds.some((id, i) => !byId.has(id) || orderedIds.indexOf(id) !== i))
        return
      const next = orderedIds.map((id) => byId.get(id)!)
      for (const v of next) delete (v as any).track
      arr.splice(0, arr.length, ...next)
      this.commit()
    },

    /** Image projects: move one layer a step toward the front (dir 1) or
     *  the back (dir -1) of the stack. */
    moveLayer(id: string, dir: 1 | -1) {
      if (!this.isImage) return
      const context = this.contextOfVisual(id)
      const order = this.zOrderOf(context).map((v) => v._id)
      const i = order.indexOf(id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= order.length) return
      ;[order[i], order[j]] = [order[j], order[i]]
      this.applyLayerOrder(context, order)
    },

    /* ---------------- split at playhead ---------------- */
    splitVisualAt(id: string, t: number): VisualDoc | undefined {
      const v = this.visualById(id)
      if (!v) return
      const ctx = this.contextDurationOf(this.contextOfVisual(id))
      // open-ended timing resolves against the visual's own context — the
      // project default would refuse splits past 10s inside longer scenes
      const timing = resolveVisualTiming(v, ctx > 0 ? ctx : this.defaults.duration)
      if (t <= timing.enterBegin + 0.01 || t >= timing.exitEnd - 0.01) return

      const right = { ...clone(v), _id: makeId('vis') } as VisualDoc
      // left keeps enter*, gets cut at t; when the design cap has to shrink
      // an over-long half, pull the far edge so the cut stays where the user
      // split — patchVisual's clamp would move the cut edge instead
      v.exitEnd = round3(t)
      v.exitBegin = Math.min(timing.exitBegin, round3(t))
      if (!this.isImage) clampDesignTiming(v, ctx, 'start')
      // right starts at t
      right.enterBegin = round3(t)
      right.enterEnd = round3(t)
      delete (right as any).enterAnimation
      if (canonicalVisualType(v.type) === 'VIDEO') {
        const speed = v.speed ?? 1
        const vb = v.videoBegin ?? 0
        // Each looped piece owns the same trim. Rebasing past the first
        // pass could invert it or turn the entire cycle into a suffix.
        if (v.loop !== true) right.videoBegin = round3(vb + (t - timing.enterBegin) * speed)
        if (right.id) right.id = `${right.id}-b`
      }
      if (!this.isImage) clampDesignTiming(right, ctx, 'end')
      const arr = this.doc.visuals.find((x) => x._id === id)
        ? this.doc.visuals
        : (this.doc.scenes ?? []).find((s) => s.visuals.some((x) => x._id === id))
            ?.visuals
      arr?.push(right)
      this.commit()
      return right
    },

    splitAudioAt(id: string, t: number): AudioDoc | undefined {
      const a = this.audioById(id)
      if (!a) return
      // Splitting requires a concrete source offset and playback window.
      // Leave template expressions intact until the author resolves them.
      if (typeof a.enter === 'string' || typeof a.exit === 'string' ||
          typeof a.speed === 'string' || typeof a.audioBegin === 'string') return
      const enter = a.enter ?? 0
      const exit = a.exit ?? this.defaults.duration
      if (t <= enter + 0.01 || t >= exit - 0.01) return
      const right = { ...clone(a), _id: makeId('aud') } as AudioDoc
      this.patchAudio(id, { exit: round3(t) }, false)
      right.enter = round3(t)
      const speed = a.speed ?? 1
      right.audioBegin = round3((a.audioBegin ?? 0) + (t - enter) * speed)
      const arr = this.doc.audios.find((x) => x._id === id)
        ? this.doc.audios
        : (this.doc.scenes ?? []).find((s) => s.audios.some((x) => x._id === id))
            ?.audios
      arr?.push(right)
      this.commit()
      return right
    },

    /* ---------------- subtitle ---------------- */
    ensureSubtitle(): RawSubtitle {
      if (!this.doc.subtitle) this.doc.subtitle = { captions: [] }
      if (!this.doc.subtitle.captions) this.doc.subtitle.captions = []
      return this.doc.subtitle
    },
    patchSubtitleStyles(patch: Record<string, any>) {
      const sub = this.ensureSubtitle()
      sub.styles = { ...(sub.styles ?? {}) }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete (sub.styles as any)[k]
        else (sub.styles as any)[k] = v
      }
      this.commit()
    },

    /* ---------------- scenes ---------------- */
    /** Root overlays span the whole movie — re-pin design elements whenever
     *  an action changes the movie's total length. */
    clampRootDesignVisuals() {
      if (this.isImage) return
      const ctx = this.contextDurationOf('root')
      for (const v of this.doc.visuals) clampDesignTiming(v, ctx)
    },
    addScene(afterIndex?: number): SceneDoc {
      if (!this.doc.scenes) this.doc.scenes = []
      const scenes = this.doc.scenes
      const scene: SceneDoc = {
        _id: makeId('scn'),
        id: uniqueSceneId(scenes),
        duration: -1,
        visuals: [],
        audios: [],
      }
      const at = afterIndex === undefined ? scenes.length : afterIndex + 1
      scenes.splice(at, 0, scene)
      this.reconcileSceneTransitions()
      this.clampRootDesignVisuals()
      this.commit()
      return scene
    },
    removeScene(editorId: string) {
      const scenes = this.doc.scenes
      if (!scenes) return
      const i = scenes.findIndex((s) => s._id === editorId)
      if (i >= 0) scenes.splice(i, 1)
      if (!scenes.length) delete this.doc.scenes
      else this.reconcileSceneTransitions()
      this.clampRootDesignVisuals()
      this.commit()
    },
    moveScene(editorId: string, delta: number) {
      const scenes = this.doc.scenes
      if (!scenes) return
      const i = scenes.findIndex((s) => s._id === editorId)
      const j = i + delta
      if (i < 0 || j < 0 || j >= scenes.length) return
      const [s] = scenes.splice(i, 1)
      scenes.splice(j, 0, s)
      this.reconcileSceneTransitions()
      this.commit()
    },
    patchScene(editorId: string, patch: Record<string, any>, commit = true) {
      const s = this.sceneByEditorId(editorId)
      if (!s) return
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete (s as any)[k]
        else (s as any)[k] = v
      }
      if (patch.transition !== undefined || patch.id !== undefined)
        this.reconcileSceneTransitions()
      if (!this.isImage && 'duration' in patch) {
        // a longer scene must not stretch design elements past their cap —
        // neither inside the scene nor for root overlays spanning the movie
        const ctx = this.contextDurationOf(editorId)
        for (const v of s.visuals) clampDesignTiming(v, ctx)
        this.clampRootDesignVisuals()
      }
      if (commit) this.commit()
    },
    /** Keep every scene's transitionId pointing at the next scene. */
    reconcileSceneTransitions() {
      const scenes = this.doc.scenes ?? []
      scenes.forEach((s, i) => {
        const next = scenes[i + 1]
        if (s.transition && next) s.transitionId = next.id
        else if (s.transition && !next) {
          delete (s as any).transition
          delete (s as any).transitionId
          delete (s as any).transitionDuration
        } else {
          delete (s as any).transitionId
        }
      })
    },
    /** Convert a flat project into a single scene. */
    convertToScenes() {
      if (this.doc.scenes?.length) return
      const scene: SceneDoc = {
        _id: makeId('scn'),
        id: 'scene-1',
        duration: this.doc.durationMode === 'auto' ? -1 : this.doc.duration ?? 10,
        visuals: this.doc.visuals,
        audios: this.doc.audios,
      }
      this.doc.scenes = [scene]
      this.doc.visuals = []
      this.doc.audios = []
      this.commit()
    },
    /** Flatten scenes into the root timeline using scene start offsets. */
    flattenScenes(startsBySceneId: Record<string, number>, durationsBySceneId: Record<string, number> = {}) {
      const scenes = this.doc.scenes
      if (!scenes?.length) return
      for (const s of scenes) {
        const offset = startsBySceneId[s._id] ?? 0
        const localDuration = durationsBySceneId[s._id] ?? (typeof s.duration === 'number' && s.duration > 0 ? s.duration : undefined)
        // a scene-bounded design window must stay pinned to ITS scene's end
        // once it resolves against the whole movie (-1 = unknowable → ceiling)
        const sceneEnd =
          typeof s.duration === 'number' && s.duration > 0
            ? offset + s.duration
            : -1
        for (const v of s.visuals) {
          // template-string timing ("{{var}}") resolves at render — shifting
          // would corrupt it to NaN, so placeholders are left alone
          const shift = (k: string) => {
            if (typeof (v as any)[k] === 'number')
              (v as any)[k] = round3((v as any)[k] + offset)
          }
          if (typeof v.enterBegin !== 'string')
            v.enterBegin = round3(((v.enterBegin as number) ?? 0) + offset)
          shift('enterEnd')
          shift('exitBegin')
          shift('exitEnd')
          if (!this.isImage) clampDesignTiming(v, sceneEnd)
          this.doc.visuals.push(v)
        }
        for (const a of s.audios) {
          if (a.matchDuration === true && localDuration !== undefined) {
            a.exit = localDuration
            delete a.matchDuration
          }
          if (typeof a.enter !== 'string') a.enter = round3((a.enter ?? 0) + offset)
          if (typeof a.exit === 'number') a.exit = round3(a.exit + offset)
          this.doc.audios.push(a)
        }
      }
      delete this.doc.scenes
      this.commit()
    },
  },
})

function round3(v: number) {
  return Math.round(v * 1000) / 1000
}

/**
 * Lane for a newly added clip: the lowest empty lane visible in the timeline
 * (lane 0 fallback + manually added extra lanes), or a fresh lane above the
 * topmost occupied one when every lane already has a clip.
 */
function nextFreeTrack(used: number[], extraLanes: number[]): number {
  const occupied = new Set(used)
  const empty = [0, ...extraLanes].filter((t) => !occupied.has(t))
  if (empty.length) return Math.min(...empty)
  return used.length ? Math.max(...used) + 1 : 0
}

function uniqueSceneId(scenes: SceneDoc[]): string {
  // human-facing numbering starts at 1: scene-1, scene-2, …
  let i = scenes.length + 1
  let id = `scene-${i}`
  const ids = new Set(scenes.map((s) => s.id))
  while (ids.has(id)) {
    i += 1
    id = `scene-${i}`
  }
  return id
}

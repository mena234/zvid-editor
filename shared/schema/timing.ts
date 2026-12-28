// AUTO-GENERATED — DO NOT EDIT.
// Vendored from zvid-integrations/schema/src/zvidSchema.ts by
// `npm run sync` in zvid-integrations/schema. Edit the source there,
// then re-run the sync (backend validation in orch/middleware/validation.js
// is the ultimate source of truth).

// BEGIN SHARED TIMING
/** Pure timeline rules. No file access, media probing, editor state or billing. */
type Item = Record<string, any>;
export type LengthLookup = (src: string) => number | undefined;
const records = (v: unknown): Item[] => Array.isArray(v)
  ? v.filter((x) => x !== null && typeof x === 'object') : [];
const numeric = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;
export const DEFAULT_LENGTH = 10;

// Remove arithmetic noise, not fractional frame times. Quantize absolute
// boundaries only, never round each scene length or each transition to frames.
export const seconds = (t: number) => Math.round(t * 1e9) / 1e9;
export const frameAtOrAfter = (t: number, fps: number) => Math.ceil(t * fps - 1e-8);
export const activeAt = (t: number, start: number, end: number) =>
  seconds(t) >= seconds(start) && seconds(t) < seconds(end);

export function transitionOverlap(scene: Item, i: number, scenes: Item[]): number {
  const next = scenes[i + 1];
  if (!scene.transition || !next) return 0;
  const id = scene.transitionId;
  if (id != null && id !== 'none' && id !== (next.id ?? `scene-${i + 1}`)) return 0;
  return numeric(scene.transitionDuration, 0.5);
}

export function sequence(scenes: Item[], lengths?: number[]) {
  const starts: number[] = [], durations: number[] = [], overlaps: number[] = [];
  let elapsed = 0;
  for (let i = 0; i < scenes.length; i++) {
    const duration = lengths?.[i] ?? numeric(scenes[i].duration);
    const overlap = transitionOverlap(scenes[i], i, scenes);
    starts.push(seconds(elapsed));
    durations.push(duration);
    overlaps.push(overlap);
    elapsed += duration - overlap;
  }
  return { starts, durations, overlaps, totalScenesDuration: seconds(elapsed) };
}

export function naturalEnd(item: Item, audio: boolean, lookup?: LengthLookup) {
  const begin = numeric(audio ? item.audioBegin : item.videoBegin);
  const end = audio ? item.audioEnd : item.videoEnd;
  const source = Number.isFinite(end) ? end : item.src && lookup?.(item.src);
  if (!Number.isFinite(source)) return undefined;
  const rate = numeric(item.speed, 1);
  return seconds(numeric(audio ? item.enter : item.enterBegin) +
    Math.max(0, source - begin) / (rate > 0 ? rate : 1));
}

export function contentLength(container: Item, lookup?: LengthLookup, requireBounds = false) {
  let end = 0, unknown = false;
  for (const audio of [false, true]) {
    for (const item of records(audio ? container.audios : container.visuals)) {
      if (audio && item.matchDuration) continue;
      const exit = audio ? item.exit : item.exitEnd;
      if (Number.isFinite(exit)) end = Math.max(end, exit);
      else if (audio || String(item.type).toUpperCase() === 'VIDEO') {
        const value = naturalEnd(item, audio, lookup);
        if (value !== undefined) end = Math.max(end, value);
        else {
          unknown = true;
          if (requireBounds) throw new Error(audio
            ? 'Automatic duration needs audioEnd or exit for each audio clip, or matchDuration: true.'
            : 'Automatic duration needs videoEnd or exitEnd for each video. Set an end time before submitting.');
        }
      }
    }
  }
  return { end, unknown };
}

export function timeline(project: Item, lookup?: LengthLookup, requireBounds = false) {
  const scenes = records(project.scenes);
  let unknown = false;
  const lengths = scenes.map(scene => {
    if (numeric(scene.duration) > 0) return scene.duration as number;
    const result = contentLength(scene, lookup, requireBounds);
    unknown ||= result.unknown;
    return result.end || DEFAULT_LENGTH;
  });
  const plan = sequence(scenes, lengths);
  const auto = project.durationMode === 'auto';
  const global = auto ? contentLength(project, lookup, requireBounds) : { end: 0, unknown: false };
  const captions = records(project.subtitle?.captions);
  const contentEnd = Math.max(plan.totalScenesDuration, global.end,
    auto ? captions.reduce((end, cue) => Math.max(end, numeric(cue.end)), 0) : 0);
  const duration = Math.max(numeric(project.duration), contentEnd) || DEFAULT_LENGTH;
  return { ...plan, contentEnd, duration, unknown: unknown || global.unknown };
}

/** Source times are half-open. Only the final output frame/sample is quantized. */
export function videoLoop(item: Item, sourceDuration?: number) {
  if (item.loop !== true) return undefined;
  const begin = numeric(item.videoBegin);
  const end = Math.min(numeric(item.videoEnd, numeric(item.videoDuration, Infinity)),
    numeric(sourceDuration, Infinity));
  const speed = numeric(item.speed, 1);
  const length = seconds(end - begin);
  if (!Number.isFinite(length) || !(length > 0 && speed > 0)) return undefined;
  return { begin, end, length, speed, pass: length / speed };
}

export function videoPhase(loop: NonNullable<ReturnType<typeof videoLoop>>, elapsed: number) {
  const source = Math.max(0, elapsed) * loop.speed;
  const cycle = Math.floor((source + 1e-9) / loop.length);
  return { cycle, offset: Math.max(0, seconds(source - cycle * loop.length)) };
}

export function audioWindow(item: Item, duration: number, sourceDuration?: number) {
  const enter = numeric(item.enter);
  const audioBegin = numeric(item.audioBegin);
  const requestedEnd = numeric(item.audioEnd, sourceDuration ?? audioBegin + duration);
  const audioEnd = Math.min(requestedEnd, sourceDuration ?? requestedEnd);
  const speed = numeric(item.speed) > 0 ? item.speed as number : 1;
  const pass = Math.max(0, audioEnd - audioBegin) / speed;
  const loop = item.loop === true && pass > 0;
  const until = item.matchDuration ? duration : Math.min(duration, numeric(item.exit, duration));
  const natural = seconds(enter + pass);
  // The editable slot may be longer than the audible interval.
  const exit = item.matchDuration ? duration : numeric(item.exit, loop ? duration : Math.min(duration, natural));
  const stop = Math.min(until, loop ? until : natural);
  return { enter, exit, stop, audioBegin, audioEnd, speed, pass, loop };
}

export type TimingNotice = {
  field: string;
  message: string;
  code: 'visual_gap' | 'minor_frame_gap' | 'scene_audio_overlap';
  start: number;
  end: number;
};

export function timingNotices(project: Item, lookup?: LengthLookup): TimingNotice[] {
  if (project.type === 'image') return [];
  const scenes = records(project.scenes);
  const plan = timeline(project, lookup);
  if (plan.unknown) return [];
  const fps = numeric(project.frameRate) > 0 ? project.frameRate as number : 30;
  const frame = (t: number) => frameAtOrAfter(t, fps);
  const frames = frame(plan.duration);
  const ranges: [number, number][] = [];
  const messages: TimingNotice[] = [];
  function include(start: number, end: number) {
    const a = Math.max(0, frame(start)), b = Math.min(frames, frame(end));
    if (b > a) ranges.push([a, b]);
  }
  function addVisuals(container: Item, start: number, duration: number) {
    for (const v of records(container.visuals)) {
      if (v.opacity === 0 || v.hidden === true) continue;
      if (String(v.type).toUpperCase() === 'TEXT' && !v.customCode &&
        !v.style?.backgroundColor && !v.style?.background && !v.html && !String(v.text ?? '').trim()) continue;
      include(start + Math.max(0, numeric(v.enterBegin)),
        start + Math.min(duration, numeric(v.exitEnd, duration)));
    }
  }
  addVisuals(project, 0, plan.duration);
  scenes.forEach((s, i) => addVisuals(s, plan.starts[i], plan.durations[i]));
  for (const cue of records(project.subtitle?.captions)) {
    if (String(cue.text ?? '').trim() || records(cue.words).some(w => w.text))
      include(numeric(cue.start), numeric(cue.end));
  }
  function gap(a: number, b: number) {
    if (a >= b) return;
    const start = seconds(a / fps), end = Math.min(plan.duration, seconds(b / fps));
    const minor = b - a <= 2 && end - start <= 0.1 + 1e-8;
    messages.push({ field: 'visuals', code: minor ? 'minor_frame_gap' : 'visual_gap', start, end,
      message: minor
        ? `Brief gap of ${b - a} frame(s) at ${start.toFixed(3)}s. Check the cut if unintended.`
        : `No visual content from ${start.toFixed(3)}s to ${end.toFixed(3)}s. Check the layer ends or extend a visual.` });
  }
  if (!project.subtitle?.src || project.subtitle.captions?.length) {
    ranges.sort((a, b) => a[0] - b[0]);
    let cursor = 0;
    for (const [a, b] of ranges) { gap(cursor, a); cursor = Math.max(cursor, b); }
    gap(cursor, frames);
  }
  // No reliable speech classifier exists. A matched background track does
  // not trigger a narration check. Preserve the author's actual mix.
  function soundWindows(i: number) {
    const spans: [number, number][] = [];
    for (const audio of records(scenes[i].audios)) {
      if (audio.matchDuration || audio.volume === 0) continue;
      const srcLength = lookup?.(audio.src) ?? audio.audioDuration;
      if (!audio.loop && !Number.isFinite(audio.audioEnd) && !Number.isFinite(srcLength)) continue;
      const w = audioWindow(audio, plan.durations[i], srcLength);
      if (w.stop > w.enter) spans.push([plan.starts[i] + w.enter, plan.starts[i] + w.stop]);
    }
    return spans.sort((a,b) => a[0] - b[0]);
  }
  plan.overlaps.forEach((overlap, i) => {
    if (!(overlap > 0)) return;
    const left = soundWindows(i), right = soundWindows(i + 1);
    let a = 0, b = 0;
    while (a < left.length && b < right.length) {
      const start = seconds(Math.max(left[a][0], right[b][0]));
      const end = seconds(Math.min(left[a][1], right[b][1]));
      if (end > start) {
        messages.push({ field: `scenes[${i}].transition`, code: 'scene_audio_overlap', start, end,
          message: `Scene audio overlaps from ${start.toFixed(3)}s to ${end.toFixed(3)}s. If both tracks are narration, delay the next voice or end the first earlier.` });
        break;
      }
      if (left[a][1] <= right[b][1]) a++; else b++;
    }
  });
  return messages;
}
// END SHARED TIMING

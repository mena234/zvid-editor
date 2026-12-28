import type { SceneDoc, ProjectDoc, VisualDoc, AudioDoc } from './types'
import { contentLength, timeline, DEFAULT_LENGTH } from './timing'

export interface ScenePlanEntry {
  scene: SceneDoc
  /** resolved effect into the NEXT scene (array-order reconciled) */
  transition: string | null
  transitionDuration: number
  /** resolved duration (auto durations already computed) */
  duration: number
  /** global start offset */
  start: number
  backgroundColor: string
}

export interface ScenePlan {
  entries: ScenePlanEntry[]
  totalScenesDuration: number
}

export type ProbeDurationFn = (src: string) => number | undefined

export function contentDuration(
  scene: { visuals: VisualDoc[]; audios: AudioDoc[] },
  probeDuration: ProbeDurationFn
): number {
  return contentLength(scene, probeDuration).end
}

export function computeSceneAutoDuration(scene: SceneDoc, probeDuration: ProbeDurationFn): number {
  return contentDuration(scene, probeDuration) || DEFAULT_LENGTH
}

export function projectContentDuration(doc: ProjectDoc, lookup: ProbeDurationFn): number {
  return timeline({ ...doc, durationMode: 'auto' }, lookup).contentEnd
}

export function buildScenePlan(doc: ProjectDoc, lookup: ProbeDurationFn): ScenePlan {
  const plan = timeline({ scenes: doc.scenes }, lookup)
  const entries = (doc.scenes ?? []).map((scene, i) => ({
    scene,
    transition: plan.overlaps[i] > 0 && typeof scene.transition === 'string' ? scene.transition : null,
    transitionDuration: plan.overlaps[i],
    duration: plan.durations[i],
    start: plan.starts[i],
    backgroundColor: typeof scene.backgroundColor === 'string'
      ? scene.backgroundColor : (doc.backgroundColor ?? '#ffffff'),
  }))
  return { entries, totalScenesDuration: plan.totalScenesDuration }
}

export function projectTotalDuration(doc: ProjectDoc, lookup: ProbeDurationFn): number {
  return timeline(doc, lookup).duration
}

import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { exportProject, importProject } from '../../shared/schema/normalize'
import { resolveProjectDefaults } from '../../shared/schema/defaults'
import { validateProjectDoc } from '../../shared/schema/validate'
import { useProjectStore } from '../../stores/project'
import { activeCaptionAt, renderCaptionWords } from '../../utils/subtitleRuntime'

describe('editor timing with unresolved variables', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('uses numeric layout defaults without overwriting template values on export', () => {
    const image = {
      type: 'image', outputFormat: 'webp', resolution: 'custom',
      width: '{{width}}', height: '{{height}}', transparent: '{{alpha}}',
      quality: '{{quality}}', snapshotTime: '{{snapshot}}',
    }
    const { doc } = importProject(image)
    expect(resolveProjectDefaults(doc)).toMatchObject({ width: 1920, height: 1080 })
    expect(exportProject(doc)).toMatchObject(image)
  })

  it('does not compare template names or calculate animation progress from strings', () => {
    const cue = {
      start: '{{zStart}}', end: '{{aEnd}}', text: 'Template',
      words: [{ start: '{{zStart}}', end: '{{aEnd}}', text: 'Template' }],
    }
    const { doc } = importProject({ duration: 4, subtitle: { captions: [cue] } })
    expect(validateProjectDoc(doc).filter(i => i.path.startsWith('subtitle.'))).toEqual([])
    expect(activeCaptionAt(doc.subtitle, 1)).toBeNull()
    expect(renderCaptionWords(cue, 1, 'fill')).toEqual([])
    const resolved = { ...cue, start: 0, end: 2 }
    expect(renderCaptionWords(resolved, 1, 'fill')[0].fillProgress).toBeCloseTo(0.5)
    expect(doc.subtitle?.captions[0]).toEqual(cue)
  })

  it('preserves unresolved audio timing when flattening and splitting a scene', () => {
    const project = useProjectStore()
    const authored = { src: 'voice.mp3', enter: '{{start}}', exit: '{{end}}', speed: '{{rate}}' }
    project.loadRaw({ scenes: [{ duration: 4, audios: [authored, { src: 'bed.mp3', exit: 3 }] }] })
    const scene = project.doc.scenes![0]
    project.flattenScenes({ [scene._id]: 5 })
    expect(project.doc.audios[1]).toMatchObject({ enter: 5, exit: 8 })
    expect(project.splitAudioAt(project.doc.audios[0]._id, 6)).toBeUndefined()
    expect(project.doc.audios).toHaveLength(2)
    expect(project.doc.audios[0]).toMatchObject(authored)
  })
})

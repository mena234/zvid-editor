import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope } from 'vue'
import { useAuthStore } from '../../stores/auth'
import { useEditorStore } from '../../stores/editor'
import { useReviewCampaign } from '../../composables/useReviewCampaign'

const lifecycle = vi.hoisted(() => ({ unmount: () => {} }))
vi.mock('vue', async (original) => ({
  ...await original<typeof import('vue')>(),
  onMounted: (fn: () => void) => fn(),
  onBeforeUnmount: (fn: () => void) => { lifecycle.unmount = fn },
}))

describe('eligibility during an editor session', () => {
  const fetch = vi.fn()
  let scope: ReturnType<typeof effectScope>
  const baseline = { eligible: false, canPrompt: false }
  const qualified = { eligible: true, canPrompt: true }
  const admitted = {
    ...qualified, shown: true, leaseToken: 'preview',
    state: { answer: null, g2Status: 'available', videoStatus: 'available' },
  }
  beforeEach(() => {
    vi.useFakeTimers()
    scope = effectScope()
    setActivePinia(createPinia())
    useAuthStore().user = { id: 1, email: 'user@example.test' }
    fetch.mockReset().mockResolvedValue(baseline)
    vi.stubGlobal('$fetch', fetch)
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', Object.assign(new EventTarget(), {
      visibilityState: 'visible', hidden: false, hasFocus: () => true,
      querySelector: () => null, querySelectorAll: () => [],
    }))
  })
  afterEach(() => {
    lifecycle.unmount()
    scope.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('does not trigger merely because an account was already eligible on sign-in', async () => {
    fetch.mockResolvedValue(qualified)
    scope.run(useReviewCampaign)
    await vi.advanceTimersByTimeAsync(45000)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(useEditorStore().modal).toBeNull()
  })

  it('qualifies on submission during the initial check and waits only for the modal and a short pause', async () => {
    const editor = useEditorStore()
    editor.openModal('render')
    fetch.mockResolvedValueOnce(baseline).mockResolvedValueOnce(qualified).mockResolvedValue(admitted)
    const campaign = scope.run(useReviewCampaign)!
    await campaign.refresh()
    await vi.advanceTimersByTimeAsync(6000)
    expect(editor.modal).toBe('render')
    expect(fetch).toHaveBeenCalledTimes(2)
    editor.closeModal()
    await vi.advanceTimersByTimeAsync(1999)
    expect(editor.modal).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(editor.modal).toBe('reviewCampaign')
    expect(fetch.mock.calls.at(-1)?.[1].body).toMatchObject({ action: 'reserve', source: 'editor_eligible' })
    expect(campaign.outputInteraction).toBe(0)
  })

  it('picks up API usage on focus and cancels the opportunity when switching accounts', async () => {
    scope.run(useReviewCampaign)
    await vi.advanceTimersByTimeAsync(1)
    Object.assign(document, { hidden: true })
    await vi.advanceTimersByTimeAsync(30000)
    expect(fetch).toHaveBeenCalledTimes(1)
    Object.assign(document, { hidden: false })
    fetch.mockResolvedValue(qualified)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    useAuthStore().user = { id: 2, email: 'other@example.test' }
    await vi.advanceTimersByTimeAsync(30000)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(useEditorStore().modal).toBeNull()
  })

  it('does not prompt a newly qualified account in cooldown', async () => {
    fetch.mockResolvedValueOnce(baseline).mockResolvedValue({ ...qualified, canPrompt: false })
    scope.run(useReviewCampaign)
    await vi.advanceTimersByTimeAsync(45000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(useEditorStore().modal).toBeNull()
  })
})

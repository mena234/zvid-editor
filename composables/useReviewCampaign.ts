import { onMounted, onBeforeUnmount, watch } from 'vue'
import { useAuthStore } from '~/stores/auth'
import { useEditorStore } from '~/stores/editor'
import { useTourStore } from '~/stores/tour'
import { useReviewCampaignStore } from '~/stores/reviewCampaign'
import { createReviewPromptScheduler, REVIEW_PAUSE_MS } from '~/utils/reviewPromptScheduler'

/** Mounted once by the shell. All trigger surfaces share this account state. */
export function useReviewCampaign() {
  const auth = useAuthStore()
  const editor = useEditorStore()
  const tour = useTourStore()
  const campaign = useReviewCampaignStore()
  let lastActivityAt = Date.now()
  let pointerHeld = false
  let trigger: 'editor_output' | 'editor_eligible' = 'editor_output'
  let interval: ReturnType<typeof setInterval> | undefined

  // Jobs submitted through the API or another tab have no local render event.
  function recheckEligibility() {
    if (auth.user && !document.hidden && document.hasFocus()) void campaign.refresh()
  }

  function isSafe() {
    if (typeof document === 'undefined') return false
    const focused = document.activeElement as HTMLElement | null
    return !!auth.user && document.visibilityState === 'visible' && document.hasFocus()
      && !editor.modal && !editor.playing && !editor.editingTextId
      && !editor.dragState && !tour.active && !pointerHeld
      && !focused?.matches('input, textarea, select, [contenteditable="true"]')
      && !document.querySelector('[role="dialog"], [aria-expanded="true"]')
      && ![...document.querySelectorAll('video, audio')].some(media => {
        const player = media as HTMLMediaElement
        return !player.paused && !player.ended && player.getClientRects().length > 0
      })
  }

  const scheduler = createReviewPromptScheduler({
    isSafe,
    show: () => campaign.show(false, () => isSafe() && Date.now() - lastActivityAt >= REVIEW_PAUSE_MS, trigger),
  })
  const onActivity = () => {
    lastActivityAt = Date.now()
    scheduler.activity()
  }
  const onPointerDown = () => { pointerHeld = true; onActivity() }
  const onPointerUp = () => { pointerHeld = false; onActivity() }
  const onBlur = () => { pointerHeld = false; onActivity() }
  const onFocus = () => { onActivity(); recheckEligibility() }

  watch(() => auth.user ? String(auth.user.id ?? auth.user.email) : '', () => {
    scheduler.cancel()
    campaign.syncAccount()
    if (auth.user) void campaign.refresh()
  }, { immediate: true, flush: 'sync' })
  watch(() => campaign.snapshot, (next, previous) => {
    if (previous?.eligible !== false || !next?.eligible || !next.canPrompt || campaign.dismissedThisSession) return
    trigger = 'editor_eligible'
    scheduler.queue()
  }, { flush: 'sync' })
  watch(() => campaign.outputInteraction, (count) => {
    if (count && auth.user) {
      trigger = 'editor_output'
      scheduler.queue()
    }
  }, { flush: 'sync' })
  watch(() => editor.modal, () => {
    onActivity()
    if (editor.modal === 'reviewCampaign') scheduler.cancel()
  }, { flush: 'sync' })

  onMounted(() => {
    interval = setInterval(recheckEligibility, 15_000)
    document.addEventListener('keydown', onActivity, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('pointercancel', onPointerUp, true)
    document.addEventListener('wheel', onActivity, { capture: true, passive: true })
    document.addEventListener('scroll', onActivity, { capture: true, passive: true })
    document.addEventListener('visibilitychange', onActivity)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
  })
  onBeforeUnmount(() => {
    clearInterval(interval)
    scheduler.cancel()
    document.removeEventListener('keydown', onActivity, true)
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onPointerUp, true)
    document.removeEventListener('wheel', onActivity, true)
    document.removeEventListener('scroll', onActivity, true)
    document.removeEventListener('visibilitychange', onActivity)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('focus', onFocus)
  })
  return campaign
}

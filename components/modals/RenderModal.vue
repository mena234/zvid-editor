<script setup lang="ts">
import { computed, ref, onBeforeUnmount } from 'vue'
import SessionRetryButton from '../SessionRetryButton.vue'
import type { Socket } from 'socket.io-client'
import { useProjectStore } from '~/stores/project'
import { useEditorStore } from '~/stores/editor'
import { useAuthStore } from '~/stores/auth'
import { useReviewCampaignStore } from '~/stores/reviewCampaign'
import { useMediaProbe } from '~/composables/useMediaProbe'
import { validateProjectDoc } from '~/shared/schema/validate'
import { useEditorContext } from '~/composables/useEditorContext'
import { useRenderPayload } from '~/composables/useRenderPayload'
import { isOutputExpired, outputAvailabilityLabel } from '~/utils/outputAvailability'
import { ZVID_DISCORD_URL } from '~/utils/community'
import {
  connectRenderSocket,
  submitRenderTask,
  disconnectRenderSocket,
} from '~/utils/renderSocket'

const project = useProjectStore()
const { probeDuration } = useMediaProbe()
const editor = useEditorStore()
const auth = useAuthStore()
const reviewCampaign = useReviewCampaignStore()
const { totalDuration } = useEditorContext()
const renderPayload = useRenderPayload()
const dashUrl = useRuntimeConfig().public.dashUrl

const issues = computed(() => validateProjectDoc(project.resolvedPreviewDoc, probeDuration))
const errors = computed(() => issues.value.filter(i => i.level === 'error'))
const notices = computed(() => issues.value.filter(i => i.code && i.code !== 'minor_frame_gap'))
const minorGaps = computed(() => issues.value.filter(i => i.code === 'minor_frame_gap'))

/* image projects: format/quality/transparency knobs live on the doc so they
   round-trip through save/export like every other project setting */
const isImage = computed(() => project.isImage)
const imageFormat = computed(() => (project.doc.outputFormat ?? 'png').toLowerCase())
const supportsQuality = computed(
  () => isImage.value && ['jpg', 'jpeg', 'webp'].includes(imageFormat.value)
)
const supportsTransparent = computed(
  () => isImage.value && ['png', 'webp'].includes(imageFormat.value)
)

function setImageFormat(e: Event) {
  const outputFormat = (e.target as HTMLSelectElement).value
  const patch: Record<string, any> = { outputFormat }
  // drop knobs the new format doesn't support (orch rejects them)
  if (outputFormat === 'png') patch.quality = undefined
  if (outputFormat === 'jpg') patch.transparent = undefined
  project.patchProject(patch)
}

type Status = 'idle' | 'connecting' | 'queued' | 'rendering' | 'done' | 'error'
const status = ref<Status>('idle')
const progress = ref(0)
const queuedAt = ref(0)
const recovering = ref(false)
const standardQueue = computed(() =>
  !isImage.value && !auth.isPaid && /^free\b/i.test(auth.plan?.name?.trim() ?? '')
)
const creditsReserved = ref<number | null>(null)
const errorMsg = ref('')
const errorCode = ref('')
const errorDetails = ref<{ field?: string; message: string }[]>([])
const videoUrl = ref('')
const outputMeta = ref<{ outputExpiresAt?: string | null; outputExpiredAt?: string | null }>({})
const now = ref(Date.now())
const queuedMinutes = computed(() => Math.floor((now.value - queuedAt.value) / 60000))
let expiryTimer: ReturnType<typeof setInterval> | null = null
const outputExpired = computed(() => isOutputExpired(outputMeta.value, now.value))
const availability = computed(() => outputAvailabilityLabel(outputMeta.value, now.value))
const taskId = ref('')
let outputInteractionRecorded = false

function onOutputInteraction() {
  if (isImage.value || status.value !== 'done' || !videoUrl.value || outputExpired.value || outputInteractionRecorded) return
  outputInteractionRecorded = true
  reviewCampaign.outputUsed()
}

let activeSocket: Socket | null = null
const boundEvents: [string, (data: any) => void][] = []

function bind(s: Socket, event: string, handler: (data: any) => void) {
  s.on(event, handler)
  boundEvents.push([event, handler])
}

function unbindAll() {
  if (activeSocket) {
    for (const [event, handler] of boundEvents) activeSocket.off(event, handler)
  }
  boundEvents.length = 0
}

/* HTTP fallback for the terminal outcome: the render keeps running in the
   cloud, so a dropped socket (orch restart, network blip) must not leave the
   modal stuck at 100% with the finished video invisible. */
const POLL_INTERVAL_MS = 5000
let pollTimer: ReturnType<typeof setInterval> | null = null

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
}

function startPolling() {
  stopPolling()
  pollTimer = setInterval(() => void pollStatus(), POLL_INTERVAL_MS)
}

async function pollStatus() {
  if (!taskId.value) return
  if (status.value !== 'queued' && status.value !== 'rendering') {
    stopPolling()
    return
  }
  const id = taskId.value
  now.value = Date.now()
  let r: any
  try {
    r = await $fetch(`/api/render-status/${encodeURIComponent(taskId.value)}`)
  } catch {
    return // transient; the socket path is still primary
  }
  if (!r?.success || taskId.value !== id || !pollTimer) return
  if (r.state === 'completed') {
    finish(typeof r.result === 'string' ? r.result : (r.result?.url ?? ''), r)
  } else if (r.state === 'failed') {
    unbindAll()
    stopPolling()
    fail(r.failedReason || 'Render failed')
    auth.fetchSession()
  } else if (r.state === 'stalled') {
    recover()
  } else if (r.state === 'active' || r.state === 'processing') {
    status.value = 'rendering'
    // Keep the bar honest while the socket is down; never move it backwards
    // (DB-sourced snapshots carry no progress).
    const p =
      typeof r.progress === 'number' ? r.progress : r.progress?.percentage
    if (typeof p === 'number') {
      progress.value = Math.max(progress.value, Math.min(100, Math.round(p)))
    }
  }
}

function recover() {
  recovering.value = true
  status.value = 'queued'
  progress.value = 0
}

/** Terminal success, shared by the socket event and the status poll. */
function finish(url: string, metadata: any = {}) {
  now.value = Date.now()
  outputMeta.value = metadata
  if (expiryTimer) clearInterval(expiryTimer)
  expiryTimer = setInterval(() => { now.value = Date.now() }, 1000)
  unbindAll()
  stopPolling()
  progress.value = 100
  videoUrl.value = url
  status.value = 'done'
  // reserved vs actual credits get reconciled server-side: refresh balance
  auth.fetchSession()
}

function signIn() {
  editor.postAuthModal = 'render'
  editor.openModal('auth')
}

function fail(message: string, details: any[] = [], code = '') {
  stopPolling()
  status.value = 'error'
  errorMsg.value = message
  errorCode.value = code
  errorDetails.value = Array.isArray(details) ? details : []
}

async function start() {
  outputInteractionRecorded = false
  status.value = 'connecting'
  progress.value = 0
  errorMsg.value = ''
  errorCode.value = ''
  errorDetails.value = []
  videoUrl.value = ''
  outputMeta.value = {}
  if (expiryTimer) clearInterval(expiryTimer)
  expiryTimer = null

  let socket: Socket
  try {
    socket = await connectRenderSocket(String(auth.user?.id ?? 'editor'))
  } catch (e: any) {
    if (/unauthorized/i.test(e?.message ?? '')) {
      disconnectRenderSocket()
      auth.sessionExpired()
      status.value = 'idle'
      editor.notify('Your session expired — please sign in again', 'info')
      signIn()
    } else {
      fail(
        'Could not reach the render service. Please check your connection and try again.'
      )
    }
    return
  }

  activeSocket = socket
  unbindAll()

  let ack
  try {
    ack = await submitRenderTask(socket, { payload: renderPayload() })
  } catch (e: any) {
    fail(e?.message ?? 'Failed to submit the render')
    return
  }

  if (!ack.taskId || ack.error) {
    if (ack.error === 'insufficient_credits') {
      fail(
        `${ack.message ?? 'Not enough credits for this render.'} (needs ${ack.creditsRequired}, you have ${ack.creditsAvailable})`,
        ack.details,
        ack.error
      )
    } else if (ack.error === 'Authentication required') {
      status.value = 'idle'
      signIn()
    } else {
      fail(ack.message ?? ack.error ?? 'Failed to submit the render', ack.details)
    }
    return
  }

  taskId.value = ack.taskId
  // The acknowledgement counts other waiting jobs across all priorities.
  // It isn't a live position or an estimate of the time remaining.
  recovering.value = false
  queuedAt.value = now.value = Date.now()
  creditsReserved.value = ack.creditsReserved ?? null
  status.value = 'queued'
  startPolling()
  // Accepted video jobs count immediately, including attempts that later fail.
  if (!isImage.value) void reviewCampaign.refresh()

  const mine = (data: any) => data?.taskId === taskId.value

  bind(socket, 'taskAssigned', (data) => {
    if (!mine(data)) return
    status.value = 'rendering'
  })

  bind(socket, 'taskRequeued', (data) => {
    if (mine(data)) recover()
  })

  bind(socket, 'taskProgress', (data) => {
    if (!mine(data)) return
    status.value = 'rendering'
    const p =
      typeof data.progress === 'number' ? data.progress : data.progress?.percentage ?? data.progress?.progress
    if (typeof p === 'number') progress.value = Math.min(100, Math.round(p))
  })

  bind(socket, 'taskComplete', (data) => {
    if (!mine(data)) return
    finish(data.result?.url ?? '', data.result || data)
    // Completion events can precede persisted expiry metadata.
    const completedTaskId = taskId.value
    $fetch<any>(`/api/render-status/${encodeURIComponent(completedTaskId)}`)
      .then((snapshot) => {
        if (snapshot?.success && taskId.value === completedTaskId && status.value === 'done') outputMeta.value = snapshot
      })
      .catch(() => {})
  })

  bind(socket, 'taskFailed', (data) => {
    if (!mine(data)) return
    unbindAll()
    fail(typeof data.error === 'string' ? data.error : 'Render failed')
    auth.fetchSession()
  })
}

const fileName = computed(() => {
  const fallback = isImage.value ? `render.${imageFormat.value}` : 'render.mp4'
  if (!videoUrl.value) return fallback
  try {
    const last = new URL(videoUrl.value).pathname.split('/').pop()
    return last || fallback
  } catch {
    return fallback
  }
})

onBeforeUnmount(() => {
  if (expiryTimer) clearInterval(expiryTimer)
  unbindAll()
  stopPolling()
})
</script>

<template>
  <UiModal :title="isImage ? 'Render image' : 'Render video'" width="640px" @close="editor.closeModal()">
    <p class="hint">
      Renders in the Zvid cloud — the finished {{ isImage ? 'image' : 'video' }} lands in
      <a :href="`${dashUrl}/videos`" target="_blank" rel="noopener">your dashboard</a>
      for download until its output expiry date.
    </p>

    <div v-if="notices.length" class="block" role="status">
      <b>Check timing before rendering</b>
      <p v-for="(notice, i) in notices" :key="i">{{ notice.message }}</p>
      <p class="hint">You can still render this project.</p>
    </div>
    <details v-if="minorGaps.length" class="hint">
      <summary>Brief frame gaps ({{ minorGaps.length }})</summary>
      <p v-for="(notice, i) in minorGaps" :key="i">{{ notice.message }}</p>
    </details>

    <div v-if="errors.length" class="block err-block">
      <b>{{ errors.length }} validation error(s) must be fixed first:</b>
      <ul>
        <li v-for="(e, i) in errors.slice(0, 5)" :key="i">
          <span class="mono">{{ e.path }}</span> — {{ e.message }}
        </li>
      </ul>
    </div>

    <div v-else-if="!auth.user && auth.sessionRetryAt" class="center">
      <p class="hint" role="status">Your account is temporarily unavailable. Try again shortly.</p>
      <SessionRetryButton />
    </div>

    <div v-else-if="!auth.user" class="center">
      <p class="hint">Sign in to render — jobs run on your account's credits.</p>
      <button class="btn primary lg" @click="signIn">Sign in to render</button>
    </div>

    <template v-else>
      <div v-if="status === 'idle'" class="center">
        <div v-if="isImage" class="img-opts">
          <label class="opt">
            <span class="opt-label">Format</span>
            <select class="ctl" :value="imageFormat" @change="setImageFormat">
              <option value="png">png</option>
              <option value="jpg">jpg</option>
              <option value="webp">webp</option>
            </select>
          </label>
          <label class="opt" :class="{ disabled: !supportsQuality }">
            <span class="opt-label">
              Quality <b v-if="supportsQuality" class="mono">{{ project.doc.quality ?? 90 }}</b>
            </span>
            <input
              type="range"
              min="1"
              max="100"
              :value="project.doc.quality ?? 90"
              :disabled="!supportsQuality"
              :title="supportsQuality ? 'Encode quality (jpg/webp)' : 'png is lossless — quality applies to jpg/webp'"
              @change="project.patchProject({ quality: Number(($event.target as HTMLInputElement).value) })"
            />
          </label>
          <label
            class="opt check"
            :class="{ disabled: !supportsTransparent }"
            :title="supportsTransparent ? 'Alpha background instead of the canvas color' : 'jpg has no alpha channel — use png or webp'"
          >
            <input
              type="checkbox"
              :checked="project.doc.transparent === true"
              :disabled="!supportsTransparent"
              @change="project.patchProject({ transparent: ($event.target as HTMLInputElement).checked || undefined })"
            />
            <span>Transparent background</span>
          </label>
        </div>
        <button class="btn primary lg" @click="start">
          <UiIcon name="render" :size="15" /> Start render
        </button>
        <p class="hint">
          Output: {{ project.defaults.name }}.{{ isImage ? imageFormat : project.defaults.outputFormat }} ·
          {{ project.defaults.width }}×{{ project.defaults.height
          }}<template v-if="!isImage"> · {{ totalDuration }}s</template>
          <template v-if="auth.credits?.balance != null">
            · {{ auth.credits.balance }} credits available
          </template>
        </p>
        <p v-if="isImage" class="hint">
          1 credit per image render, including bulk renders.
        </p>
      </div>

      <div v-else-if="status === 'connecting'" class="center">
        <p class="hint">Contacting the render service…</p>
      </div>

      <div v-else-if="status === 'queued' && recovering" class="center">
        <b role="status">Recovering your render</b>
        <p class="hint">A worker will resume your {{ isImage ? 'image' : 'video' }} automatically.</p>
      </div>

      <div v-else-if="status === 'queued'" class="center">
        <b role="status">Queued{{ queuedMinutes > 0 ? ` for ${queuedMinutes} min` : '' }}</b>
        <p v-if="standardQueue" class="hint">Your video is waiting in the standard queue.</p>
        <p v-else class="hint">Your {{ isImage ? 'image' : 'video' }} is waiting for a worker.</p>
        <p v-if="queuedMinutes > 0" class="hint">High demand can extend the wait.</p>
        <p class="hint">Rendering will start automatically when capacity becomes available.</p>
        <p v-if="standardQueue" class="hint">
          Paid plans receive priority for future renders.
          <a :href="`${dashUrl}/subscription`" class="community-link" target="_blank" rel="noopener noreferrer">Upgrade for faster rendering</a>
        </p>
      </div>

      <div v-else-if="status === 'rendering'" class="center">
        <div v-if="progress > 0" class="progress">
          <div class="progress-fill" :style="{ width: `${progress}%` }" />
        </div>
        <p v-if="progress > 0" class="progress-label mono">{{ progress }}%</p>
        <p class="hint">
          Rendering in the cloud
          <template v-if="creditsReserved != null">
            · {{ creditsReserved }} credits reserved
          </template>
        </p>
      </div>

      <div v-else-if="status === 'done'" class="done">
        <!-- checkerboard behind transparent pngs/webps -->
        <p v-if="outputExpired || !videoUrl" class="hint">{{ outputExpired ? 'Output expired. Render again to create a new copy.' : 'Output unavailable.' }}</p>
        <img v-else-if="isImage" :src="videoUrl" class="result checker" alt="rendered image" />
        <video v-else :src="videoUrl" controls autoplay class="result" @pointerdown="onOutputInteraction" @keydown="onOutputInteraction" />
        <div class="row">
          <a v-if="videoUrl && !outputExpired" class="btn primary" :href="videoUrl" :download="fileName" target="_blank" rel="noopener" @click="onOutputInteraction">
            <UiIcon name="download" :size="13" /> Download
          </a>
          <button class="btn ghost" @click="status = 'idle'">Render again</button>
        </div>
        <p v-if="availability && !outputExpired" class="hint">{{ availability }}. Download a copy before expiry.</p>
        <p class="hint">
          Made something you want to share?
          <a :href="ZVID_DISCORD_URL" target="_blank" rel="noopener noreferrer" class="community-link">
            Join the Zvid community on Discord.
          </a>
        </p>
      </div>

      <div v-else class="block err-block">
        <b>{{ errorCode === 'insufficient_credits' ? 'Not enough credits' : 'Render failed' }}</b>
        <pre class="mono">{{ errorMsg }}</pre>
        <ul v-if="errorDetails.length">
          <li v-for="(d, i) in errorDetails.slice(0, 5)" :key="i">
            <span v-if="d.field" class="mono">{{ d.field }}</span> {{ d.message }}
          </li>
        </ul>
        <p v-if="errorCode === 'insufficient_credits'" class="hint">
          Upgrade your plan or buy more credits, then return here to render your project.
        </p>
        <div class="error-actions">
          <a
            v-if="errorCode === 'insufficient_credits'"
            class="btn primary"
            :href="`${dashUrl}/subscription`"
            target="_blank"
            rel="noopener noreferrer"
          >Upgrade or buy credits</a>
          <button class="btn" @click="status = 'idle'">Try again</button>
        </div>
      </div>
    </template>
  </UiModal>
</template>

<style scoped>
.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.error-actions a { text-decoration: none; }
.community-link {
  color: var(--text-0);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.center {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 26px 0;
  min-width: 0;
  text-align: center;
}
.btn.lg {
  height: 36px;
  padding: 0 20px;
  font-size: 13px;
}
.progress {
  width: 100%;
  height: 10px;
  border-radius: 6px;
  background: var(--bg-3);
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--accent), var(--accent-2));
  transition: width 0.4s;
}
.progress-label {
  font-size: 13px;
}
.done {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.result {
  width: 100%;
  max-height: 46vh;
  background: #000;
  border-radius: var(--radius-m);
}
img.result {
  object-fit: contain;
}
.result.checker {
  background:
    conic-gradient(var(--bg-3) 25%, var(--bg-1) 0 50%, var(--bg-3) 0 75%, var(--bg-1) 0)
    0 0 / 20px 20px;
}
.img-opts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 18px;
  padding: 10px 14px;
  border: 1px solid var(--border-1);
  border-radius: var(--radius-m);
  background: var(--bg-2);
  max-width: 100%;
  text-align: left;
}
.opt {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11px;
  color: var(--text-2);
}
.opt-label {
  font-weight: 600;
}
.opt.check {
  flex-direction: row;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}
.opt.disabled {
  opacity: 0.45;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.block {
  padding: 12px;
  border-radius: var(--radius-m);
  font-size: 12px;
}
.err-block {
  background: color-mix(in srgb, var(--red) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--red) 30%, transparent);
}
.err-block pre {
  white-space: pre-wrap;
  font-size: 11px;
  margin: 6px 0;
}
.err-block ul {
  margin: 6px 0 0;
  padding-left: 16px;
}
.hint a {
  color: var(--accent);
}
@media (max-width: 600px) {
  .btn.lg,
  .row .btn {
    min-height: 44px;
  }
  .img-opts {
    width: 100%;
    gap: 14px;
  }
  .opt.check {
    flex-basis: 100%;
  }
}
</style>

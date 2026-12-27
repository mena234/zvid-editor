<script setup lang="ts">
import { ref, watch } from 'vue'
import { useAuthStore } from '~/stores/auth'

const auth = useAuthStore()
const remaining = ref(0)
const checking = ref(false)

// The store respects Retry-After. Keep the action disabled until it can
// actually issue a request, including after a second failed profile check.
watch(() => auth.sessionRetryAt, (until, _, onCleanup) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  function tick() {
    remaining.value = Math.max(0, Math.ceil((until - Date.now()) / 1000))
    if (remaining.value) timer = setTimeout(tick, 1000)
  }
  tick()
  onCleanup(() => clearTimeout(timer))
}, { immediate: true })

async function check() {
  checking.value = true
  try {
    await auth.fetchSession()
  } finally {
    checking.value = false
  }
}
</script>

<template>
  <button class="btn" type="button" :disabled="remaining > 0 || checking" @click="check">
    {{ checking ? 'Checking account…' : remaining ? `Retry in ${remaining}s` : 'Retry account check' }}
  </button>
</template>

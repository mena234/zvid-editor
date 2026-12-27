import { defineStore } from 'pinia'
import { disconnectRenderSocket } from '~/utils/renderSocket'
import { invalidateSessionRead, readSessionOnce, sessionRetrySeconds } from '~/utils/sessionRetry'

export interface SessionUser {
  id?: number
  email: string
  firstName?: string
  lastName?: string
  [key: string]: unknown
}

export interface SessionCredits {
  balance?: number
  [key: string]: unknown
}

export interface SessionPlan {
  name?: string
  isPaid?: boolean
  maxProjects?: number | null
  maxDesigns?: number | null
  maxTemplates?: number | null
}

/**
 * Account session for the editor. Anyone can use the editor logged-out;
 * the session only gates cloud saves (projects / templates).
 * Transport is the shared httpOnly auth_token cookie (same as dash), read
 * server-side by /api/session — the client never sees the token.
 */
export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as SessionUser | null,
    credits: null as SessionCredits | null,
    plan: null as SessionPlan | null,
    loaded: false,
    sessionRetryAt: 0,
  }),

  getters: {
    /** Paid-plan session — unlocks premium library templates. */
    isPaid(state): boolean {
      return !!state.plan?.isPaid
    },

    initials(state): string {
      const u = state.user
      if (!u) return ''
      const a = (u.firstName || '').trim()
      const b = (u.lastName || '').trim()
      if (a || b) return `${a[0] ?? ''}${b[0] ?? ''}`.toUpperCase()
      return (u.email[0] ?? '?').toUpperCase()
    },
  },

  actions: {
    async fetchSession() {
      if (this.sessionRetryAt > Date.now()) return
      return readSessionOnce(this, async (current) => {
        try {
          const data = await $fetch<{
            user: SessionUser | null
            credits: SessionCredits | null
            plan: SessionPlan | null
          }>('/api/session', { retry: 0, timeout: 12000 })
          if (!current()) return
          if (data?.user === undefined) throw new Error('Missing session response')
          if (!data.user) return this.sessionExpired()
          this.user = data.user
          this.credits = data.credits ?? null
          this.plan = data.plan ?? null
          this.sessionRetryAt = 0
          this.loaded = true
        } catch (error: any) {
          if (!current()) return
          const status = error?.statusCode ?? error?.status ?? error?.response?.status
          if (status === 401 || status === 403) return this.sessionExpired()
          this.sessionRetryAt = Date.now() + sessionRetrySeconds(error) * 1000
          this.loaded = true
        }
      })
    },

    async login(email: string, password: string) {
      const result = await $fetch<{
        success: boolean
        user?: SessionUser
        error?: string
      }>('/api/auth/login', { method: 'POST', body: { email, password } })
      if (result.success) {
        // A response started before login belongs to the previous cookie.
        this.sessionExpired()
        await this.fetchSession()
        if (!this.user) {
          return {
            success: false,
            error: this.sessionRetryAt
              ? 'Your session is temporarily unavailable. We will check again shortly.'
              : 'Could not establish your session. Please try signing in again.',
          }
        }
      }
      return result
    },

    async logout() {
      try {
        await $fetch('/api/auth/logout', { method: 'POST' })
      } catch {
        /* clearing local state is what matters */
      }
      this.sessionExpired()
    },

    /** Called when an API round-trip reveals the session expired. */
    sessionExpired() {
      invalidateSessionRead(this)
      this.loaded = true
      this.sessionRetryAt = 0
      this.user = null
      this.credits = null
      this.plan = null
      disconnectRenderSocket()
    },
  },
})

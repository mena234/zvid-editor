import { defineStore } from 'pinia'
import type { DesignDoc } from '~/utils/designer/types'

export interface SavedDesign {
  id: string
  name: string
  design: DesignDoc
  createdAt: string
  updatedAt: string
}

function errMessage(e: any, fallback: string): string {
  const body = e?.data?.data
  // Newer API responses pair a machine code with a human-readable message.
  const codedError = typeof body?.error === 'string' && /^[A-Z][A-Z0-9_]*$/.test(body.error)
  return (
    (codedError && body.message) ||
    body?.error ||
    body?.message ||
    e?.data?.statusMessage ||
    e?.statusMessage ||
    e?.message ||
    fallback
  )
}

interface DesignPage {
  designs: SavedDesign[]
  pagination?: { total: number; totalPages: number }
}
const PAGE_SIZE = 50

export const useDesignsStore = defineStore('designs', {
  state: () => ({
    /** null until first load resolves */
    items: null as SavedDesign[] | null,
    loading: false,
    /** the list endpoint answered 401 — show the sign-in hint */
    authRequired: false,
    error: null as string | null,
    total: null as number | null,
    loadedPage: 0,
    hasMore: false,
    loadingMore: false,
    loadMoreError: null as string | null,
    generation: 0,
    listRevision: 0,
  }),

  actions: {
    async load(force = false) {
      if (!force && (this.loading || this.loadedPage > 0 || this.authRequired)) return
      this.loading = true
      this.loadingMore = false
      this.error = null
      const revision = ++this.listRevision
      try {
        const res = await $fetch<DesignPage>('/api/designs', { query: { page: 1, limit: PAGE_SIZE } })
        if (revision !== this.listRevision) return
        if (!Array.isArray(res.designs)) throw new Error('Failed to load your designs')
        this.items = res.designs
        this.total = res.pagination?.total ?? res.designs.length
        this.loadedPage = 1
        this.hasMore = res.pagination ? res.pagination.totalPages > 1 : res.designs.length === PAGE_SIZE
        this.loadMoreError = null
        this.authRequired = false
      } catch (e: any) {
        if (revision !== this.listRevision) return
        if ((e?.statusCode ?? e?.status) === 401) {
          this.reset()
          this.authRequired = true
          this.items = []
          this.total = 0
        } else {
          this.error = errMessage(e, 'Failed to load your designs')
        }
      } finally {
        if (revision === this.listRevision) this.loading = false
      }
    },

    async loadMore() {
      if (this.loading || this.loadingMore || !this.hasMore) return
      this.loadingMore = true
      this.loadMoreError = null
      const revision = this.listRevision
      try {
        const page = this.loadedPage + 1
        const res = await $fetch<DesignPage>('/api/designs', { query: { page, limit: PAGE_SIZE } })
        if (revision !== this.listRevision) return
        if (!Array.isArray(res.designs)) throw new Error('Failed to load more designs')
        this.items = [...new Map([...(this.items || []), ...res.designs].map(design => [design.id, design])).values()]
        this.total = res.pagination?.total ?? this.items.length
        this.loadedPage = page
        this.hasMore = res.pagination ? page < res.pagination.totalPages : res.designs.length === PAGE_SIZE
      } catch (e: any) {
        if (revision !== this.listRevision) return
        if ((e?.statusCode ?? e?.status) === 401) {
          this.reset()
          this.authRequired = true
          this.items = []
          this.total = 0
        } else {
          this.loadMoreError = errMessage(e, 'Failed to load more designs')
        }
      } finally {
        if (revision === this.listRevision) this.loadingMore = false
      }
    },

    /** Called after a sign-in / sign-out so the panel refreshes. */
    reset() {
      this.generation += 1
      this.listRevision += 1
      this.items = null
      this.loading = false
      this.authRequired = false
      this.error = null
      this.total = null
      this.loadedPage = 0
      this.hasMore = false
      this.loadingMore = false
      this.loadMoreError = null
    },

    async reconcileMutation() {
      const pageMayHaveShifted = this.hasMore || this.loadedPage > 1 || (this.items?.length ?? 0) > PAGE_SIZE
      const needsRefresh = pageMayHaveShifted || this.loading || this.loadingMore || this.error
      this.authRequired = false
      this.error = null
      this.loadMoreError = null
      // Keep the confirmed mutation visible. Re-read page one if offsets might
      // have shifted or a read started before the mutation committed.
      if (needsRefresh) {
        this.loadedPage = 0
        this.hasMore = false
        await this.load(true)
      }
    },

    /**
     * Persist a design to the user's stock. Returns the saved record, or null
     * when the user isn't signed in (saving is best-effort in that case).
     */
    async save(design: DesignDoc, name: string): Promise<SavedDesign | null> {
      const generation = this.generation
      try {
        const res = await $fetch<{ design: SavedDesign }>('/api/designs', {
          method: 'POST',
          body: { name, design },
        })
        if (generation !== this.generation) return null
        const items = this.items ?? []
        const rest = items.filter(item => item.id !== res.design.id)
        if (this.total !== null && rest.length === items.length) this.total++
        this.items = [res.design, ...rest]
        await this.reconcileMutation()
        return generation === this.generation ? res.design : null
      } catch (e: any) {
        if (generation !== this.generation) return null
        if ((e?.statusCode ?? e?.status) === 401) {
          this.reset()
          this.authRequired = true
          return null
        }
        throw new Error(errMessage(e, 'Failed to save design'))
      }
    },

    async remove(id: string) {
      const generation = this.generation
      await $fetch(`/api/designs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      })
      if (generation !== this.generation) return
      if (this.items) {
        const rest = this.items.filter(item => item.id !== id)
        if (this.total !== null && rest.length !== this.items.length) this.total--
        this.items = rest
      }
      await this.reconcileMutation()
    },
  },
})

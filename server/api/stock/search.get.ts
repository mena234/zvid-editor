/**
 * Proxy to orch's stock media search (/api/stock/search) so the browser only
 * ever talks to the editor origin — no CORS, no provider keys client-side.
 */
import type { StockSearchResponse } from '~/stores/stock'

export default defineEventHandler(async (event): Promise<StockSearchResponse> => {
  const { orchUrl } = useRuntimeConfig()
  const token = getCookie(event, 'auth_token')
  try {
    return await $fetch<StockSearchResponse>('/api/stock/search', {
      baseURL: orchUrl,
      query: getQuery(event),
      // Let orch select renditions against the authenticated user's plan.
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
  } catch (e: any) {
    if (e?.statusCode) {
      throw createError({
        statusCode: e.statusCode,
        statusMessage: e.data?.error || 'Stock search failed',
        data: e.data,
      })
    }
    throw createError({
      statusCode: 502,
      statusMessage: `orch is unreachable at ${orchUrl} — start it (yarn dev in orch/) or set ORCH_URL`,
    })
  }
})

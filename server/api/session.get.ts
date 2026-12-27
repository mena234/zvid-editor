import { sessionRetrySeconds } from '~/utils/sessionRetry'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'private, no-store')
  const token = getCookie(event, 'auth_token')
  if (!token) return { user: null, credits: null, plan: null }

  try {
    const r = await orchApi(event, '/user/profile', { retry: 0, timeout: 10000 })
    if (!r?.user) throw new Error('Missing session profile')
    return {
      user: r.user || null,
      credits: r.credits || null,
      plan: r.plan || null,
    }
  } catch (error: any) {
    const status = error?.statusCode ?? error?.status
    if (status === 401 || status === 403 || (status === 404 && error.data?.error === 'User not found')) {
      return { user: null, credits: null, plan: null }
    }
    const retryAfter = sessionRetrySeconds(error)
    setResponseStatus(event, status === 429 ? 429 : 503)
    setHeader(event, 'Retry-After', retryAfter)
    return { error: 'SESSION_UNAVAILABLE', retryAfter }
  }
})

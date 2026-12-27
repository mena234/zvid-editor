import { afterEach, expect, it, vi } from 'vitest'
import { createError, defineEventHandler, type H3Event } from 'h3'
import { orchApi } from '../../server/utils/orchAuth'

afterEach(() => vi.unstubAllGlobals())

it('forwards Retry-After through the session proxy without exposing the profile error', async () => {
  const request = vi.fn()
  const setHeader = vi.fn()
  const setResponseStatus = vi.fn()
  vi.stubGlobal('defineEventHandler', defineEventHandler)
  vi.stubGlobal('createError', createError)
  vi.stubGlobal('setHeader', setHeader)
  vi.stubGlobal('setResponseStatus', setResponseStatus)
  vi.stubGlobal('useRuntimeConfig', () => ({ orchUrl: 'https://example.test' }))
  vi.stubGlobal('getCookie', () => 'synthetic')
  vi.stubGlobal('orchApi', orchApi)
  vi.stubGlobal('$fetch', request)
  const { default: check } = await import('../../server/api/session.get')
  const event = {} as H3Event
  request.mockRejectedValueOnce({
    response: { status: 429, headers: new Headers({ 'Retry-After': '44' }) },
    data: { message: 'internal details' },
  })
  expect(await check(event)).toEqual({ error: 'SESSION_UNAVAILABLE', retryAfter: 44 })
  expect(setResponseStatus).toHaveBeenCalledWith(event, 429)
  expect(setHeader).toHaveBeenCalledWith(event, 'Retry-After', 44)
  expect(setHeader).toHaveBeenCalledWith(event, 'Cache-Control', 'private, no-store')
  expect(request).toHaveBeenCalledWith('/api/user/profile', expect.objectContaining({ retry: 0, timeout: 10000 }))
  request.mockRejectedValueOnce(new Error('offline'))
  expect(await check(event)).toEqual({ error: 'SESSION_UNAVAILABLE', retryAfter: 5 })
  expect(setResponseStatus).toHaveBeenCalledWith(event, 503)
  request.mockRejectedValueOnce({ status: 401 })
  expect(await check(event)).toEqual({ user: null, credits: null, plan: null })
  request.mockRejectedValueOnce({ status: 403, data: { error: 'ACCOUNT_SUSPENDED' } })
  expect(await check(event)).toEqual({ user: null, credits: null, plan: null })
})

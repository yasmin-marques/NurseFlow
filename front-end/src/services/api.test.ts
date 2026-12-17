// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, DATA_UPDATED_EVENT } from './api'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('api data updates', () => {
  it('announces successful mutations but not reads', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ saved: true }),
    }))
    const onDataUpdated = vi.fn()
    window.addEventListener(DATA_UPDATED_EVENT, onDataUpdated)

    await api('/professionals', { method: 'POST', body: '{}' })
    expect(onDataUpdated).not.toHaveBeenCalled()
    await vi.runOnlyPendingTimersAsync()
    expect(onDataUpdated).toHaveBeenCalledOnce()

    await api('/professionals')
    await vi.runOnlyPendingTimersAsync()
    expect(onDataUpdated).toHaveBeenCalledOnce()

    window.removeEventListener(DATA_UPDATED_EVENT, onDataUpdated)
  })

  it('does not announce failed mutations', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ message: 'Conflict' }),
    }))
    const onDataUpdated = vi.fn()
    window.addEventListener(DATA_UPDATED_EVENT, onDataUpdated)

    await expect(api('/professionals', { method: 'PATCH', body: '{}' })).rejects.toMatchObject({ status: 409 })
    await vi.runOnlyPendingTimersAsync()
    expect(onDataUpdated).not.toHaveBeenCalled()

    window.removeEventListener(DATA_UPDATED_EVENT, onDataUpdated)
  })
})

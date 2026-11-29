import { vi } from 'vitest'

export type ApiCall = { method: string; path: string; body: unknown }
type Reply = { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>

/**
 * Substitui apenas o `fetch` (para testes com DOM), de modo que páginas e serviços reais sejam exercitados.
 * `path` vem sem o prefixo `/api`. Chame `vi.unstubAllGlobals()` no `afterEach`.
 */
export function stubApi(handler: (call: ApiCall) => Reply) {
  const calls: ApiCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: ApiCall = {
        method: init.method ?? 'GET',
        path: url.replace(/^\/api/, ''),
        body: init.body ? JSON.parse(init.body as string) : undefined,
      }
      calls.push(call)
      const { status = 200, body = {} } = await handler(call)
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    }),
  )
  return calls
}

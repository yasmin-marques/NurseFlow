// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GoogleCalendarStatus } from '../../services/googleCalendar'
import { GoogleCalendarPanel } from './GoogleCalendarPanel'

const { getGoogleCalendarStatus, startGoogleCalendarConnection, disableGoogleCalendar } = vi.hoisted(() => ({
  getGoogleCalendarStatus: vi.fn(),
  startGoogleCalendarConnection: vi.fn(),
  disableGoogleCalendar: vi.fn(),
}))
vi.mock('../../services/googleCalendar', () => ({ getGoogleCalendarStatus, startGoogleCalendarConnection, disableGoogleCalendar }))

const status = (overrides: Partial<GoogleCalendarStatus> = {}): GoogleCalendarStatus => ({
  configurada: true,
  estado: 'nao_conectada',
  ultimaSincronizacaoEm: null,
  pendentes: 0,
  reconexaoNecessaria: false,
  ultimoResultado: null,
  ...overrides,
})

const trigger = () => screen.getByRole('button', { name: /^Google Agenda/ })
const syncButton = () => screen.getByRole('button', { name: 'Sincronizar' }) as HTMLButtonElement
const unsyncButton = () => screen.getByRole('button', { name: 'Dessincronizar' }) as HTMLButtonElement
const summary = () => screen.getByTestId('google-calendar-state').textContent

/** Renderiza e espera o estado da integração chegar do backend. */
async function renderLoaded(redirect = vi.fn()) {
  const view = render(<GoogleCalendarPanel redirect={redirect} />)
  await waitFor(() => expect(summary()).not.toBe('Verificando conexão…'))
  return { ...view, redirect }
}

describe('GoogleCalendarPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState(null, '', '/')
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('keeps the menu closed until requested and starts Google consent from it', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status())
    startGoogleCalendarConnection.mockResolvedValue({ url: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc' })
    const { redirect } = await renderLoaded()
    const user = userEvent.setup()

    expect(summary()).toBe('Não conectado')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Sincronizar' })).toBeNull()

    await user.click(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(syncButton().disabled).toBe(false)
    expect(unsyncButton().disabled).toBe(true)

    await user.click(syncButton())
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=abc'))
    expect(summary()).toBe('Conectando…')
  })

  it('disables both actions and explains when the integration is not configured', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status({ configurada: false }))
    await renderLoaded()
    await userEvent.setup().click(trigger())

    expect(summary()).toBe('Integração indisponível')
    expect(syncButton().disabled).toBe(true)
    expect(unsyncButton().disabled).toBe(true)
    expect(screen.getByText(/ainda não foi configurada neste ambiente/)).not.toBeNull()
  })

  it.each([
    [1, '1 atualização na fila'],
    [3, '3 atualizações na fila'],
  ])('shows the last synchronization and %i queued update(s) when connected', async (pendentes, texto) => {
    getGoogleCalendarStatus.mockResolvedValue(status({ estado: 'conectada', ultimaSincronizacaoEm: '2026-12-01T10:00:00Z', pendentes }))
    await renderLoaded()

    expect(summary()).toMatch(/^Conectado\. Última sinc\.: 01\/12\/2026/)
    await userEvent.setup().click(trigger())
    expect(screen.getByText(/^Última sincronização: 01\/12\/2026/)).not.toBeNull()
    expect(screen.getByRole('status').textContent).toBe(texto)
    expect(syncButton().disabled).toBe(true)
    expect(unsyncButton().disabled).toBe(false)
  })

  it('lets the professional turn synchronization off and confirms it', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status({ estado: 'conectada' }))
    disableGoogleCalendar.mockResolvedValue(status({ estado: 'desativada' }))
    await renderLoaded()
    const user = userEvent.setup()

    await user.click(trigger())
    await user.click(unsyncButton())

    expect((await screen.findByRole('status')).textContent).toContain('Sincronização desativada. Eventos já enviados permanecem na agenda.')
    expect(summary()).toBe('Sincronização desativada')
    expect(disableGoogleCalendar).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Fechar notificação' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('dismisses the success notification by itself after 5 seconds', async () => {
    window.history.replaceState(null, '', '/?google_agenda=conectada')
    getGoogleCalendarStatus.mockResolvedValue(status({ estado: 'conectada' }))
    vi.useFakeTimers()
    render(<GoogleCalendarPanel redirect={vi.fn()} />)

    expect(screen.getByRole('status').textContent).toContain('Google Agenda sincronizado com sucesso.')
    await act(() => vi.advanceTimersByTimeAsync(4999))
    expect(screen.queryByRole('status')).not.toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the connection and reports the error when turning off fails', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status({ estado: 'conectada' }))
    disableGoogleCalendar.mockRejectedValue(new Error('Falha ao desativar.'))
    await renderLoaded()
    const user = userEvent.setup()

    await user.click(trigger())
    await user.click(unsyncButton())

    expect((await screen.findByRole('alert')).textContent).toBe('Falha ao desativar.')
    await user.click(trigger())
    expect(unsyncButton().disabled).toBe(false)
  })

  it('reports a connection failure, does not redirect and allows a new attempt', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status())
    startGoogleCalendarConnection.mockRejectedValue(new Error('Google indisponível.'))
    const { redirect } = await renderLoaded()
    const user = userEvent.setup()

    await user.click(trigger())
    await user.click(syncButton())

    expect((await screen.findByRole('alert')).textContent).toBe('Google indisponível.')
    expect(redirect).not.toHaveBeenCalled()
    await user.click(trigger())
    expect(syncButton().disabled).toBe(false)
  })

  it('asks the professional to reconnect when authorization expired', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status({ estado: 'reconexao_necessaria', reconexaoNecessaria: true }))
    startGoogleCalendarConnection.mockResolvedValue({ url: 'https://accounts.google.com/auth' })
    const { redirect } = await renderLoaded()
    const user = userEvent.setup()

    expect(screen.getByRole('alert').textContent).toContain('expirou ou foi revogada')
    await user.click(trigger())
    await user.click(syncButton())
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://accounts.google.com/auth'))
  })

  it.each([
    ['conectada', 'status', /sincronizado com sucesso/],
    ['negada', 'alert', /autorização não foi concedida/],
    ['permissao_insuficiente', 'alert', /permissão para criar eventos na agenda não foi concedida/],
    ['estado_invalido', 'alert', /expirou ou já foi usado/],
    ['codigo_desconhecido', 'alert', /Não foi possível concluir a conexão/],
  ])('shows the OAuth return result "%s" and removes only it from the URL', async (codigo, papel, texto) => {
    window.history.replaceState(null, '', `/escala?aba=1&google_agenda=${codigo}#topo`)
    getGoogleCalendarStatus.mockResolvedValue(status())
    await renderLoaded()

    expect(screen.getByRole(papel).textContent).toMatch(texto)
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/escala?aba=1#topo')
  })

  it('closes the menu with Escape (returning focus) and with a click outside', async () => {
    getGoogleCalendarStatus.mockResolvedValue(status())
    await renderLoaded()
    const user = userEvent.setup()

    await user.click(trigger())
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('button', { name: 'Sincronizar' })).toBeNull()
    expect(document.activeElement).toBe(trigger())

    await user.click(trigger())
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('button', { name: 'Sincronizar' })).toBeNull()
  })

  it('reports status load errors, retries and has no accessibility violations', async () => {
    getGoogleCalendarStatus.mockRejectedValueOnce(new Error('Não foi possível conectar ao servidor.')).mockResolvedValueOnce(status())
    const { container } = render(<GoogleCalendarPanel redirect={vi.fn()} />)
    const user = userEvent.setup()

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Não foi possível carregar o estado da integração. Não foi possível conectar ao servidor.')
    expect(summary()).toBe('Status indisponível')
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }))
    await waitFor(() => expect(summary()).toBe('Não conectado'))
    expect(screen.queryByRole('alert')).toBeNull()

    await user.click(trigger())
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
    expect(result.violations.map((violation) => violation.id)).toEqual([])
  })
})

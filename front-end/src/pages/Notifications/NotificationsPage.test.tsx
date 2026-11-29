// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubApi, type ApiCall } from '../../test/stubApi'
import { NotificationsPage } from './NotificationsPage'

const escala = (extra: object = {}) => ({
  id: 'n1', escalaId: 'e1', versao: 2, eventKey: 'k1', titulo: 'Escala publicada', mensagem: 'A escala de março saiu.',
  criadoEm: '2027-03-10T11:30:00.000Z', lidaEm: null, ...extra,
})
const troca = (extra: object = {}) => ({
  id: 't1', solicitacaoId: 's9', eventKey: 'k2', titulo: 'Nova solicitação de troca', mensagem: 'Bia pediu uma troca.',
  criadaEm: '2027-03-10T11:55:00.000Z', lidaEm: null, ...extra,
})
const versao = {
  versao: { numero: 2, ano: 2027, mes: 3, publicadoPor: 'a1', publicadoEm: '2027-03-01T12:00:00.000Z', pendenciasConfirmadas: false },
  snapshot: { visualizacao: { cobertura: { percentual: 94 } } },
}

function backend(opcoes: { escalas?: object[]; trocas?: object[]; falha?: (c: ApiCall) => boolean } = {}) {
  const { escalas = [escala()], trocas = [troca()], falha = () => false } = opcoes
  return stubApi((call) => {
    if (falha(call)) return { status: 500, body: { message: 'Falha no servidor.' } }
    if (call.method === 'PATCH') return { body: { id: 'x', lidaEm: '2027-03-10T12:00:00.000Z' } }
    if (call.path === '/notificacoes/escalas') return { body: { notificacoes: escalas, naoLidas: 0 } }
    if (call.path === '/notificacoes/trocas') return { body: { notificacoes: trocas, naoLidas: 0 } }
    return { body: versao }
  })
}
const itens = () => within(screen.getByRole('region', { name: 'Lista de notificações' })).getAllByRole('listitem')
const marcarTodas = () => screen.getByRole('button', { name: 'Marcar como lidas' }) as HTMLButtonElement
const patches = (calls: ApiCall[]) => calls.filter((c) => c.method === 'PATCH').map((c) => c.path).sort()

describe('NotificationsPage', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-03-10T12:00:00.000Z'))
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('une escalas e trocas da mais recente para a mais antiga e é acessível', async () => {
    backend()
    const { container } = render(<NotificationsPage />)

    await screen.findByText('Escala publicada')
    expect(itens().map((li) => li.textContent)).toEqual([
      expect.stringContaining('Solicitação de troca recebidaBia pediu uma troca.Há 5 min'),
      expect.stringContaining('Escala publicadaA escala de março saiu.Há 30 min'),
    ])
    expect(screen.getAllByLabelText('Não lida')).toHaveLength(2)
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
    expect(result.violations.map((violation) => violation.id)).toEqual([])
  })

  it('mostra o estado vazio com a ação desabilitada', async () => {
    backend({ escalas: [], trocas: [] })
    render(<NotificationsPage />)
    expect(await screen.findByText('Nenhuma notificação')).toBeTruthy()
    expect(marcarTodas().disabled).toBe(true)
  })

  it('marca somente as não lidas e avisa o restante da aplicação', async () => {
    const calls = backend({ trocas: [troca(), troca({ id: 't2', lidaEm: '2027-03-09T00:00:00.000Z' })] })
    const aviso = vi.fn()
    window.addEventListener('nurseflow:notifications-updated', aviso)
    render(<NotificationsPage />)
    await screen.findByText('Escala publicada')

    await userEvent.setup().click(marcarTodas())

    await waitFor(() => expect(screen.queryByLabelText('Não lida')).toBeNull())
    expect(patches(calls)).toEqual(['/notificacoes/escalas/n1/lida', '/notificacoes/trocas/t1/lida'])
    expect(aviso).toHaveBeenCalledTimes(1)
    expect(marcarTodas().disabled).toBe(true)
    window.removeEventListener('nurseflow:notifications-updated', aviso)
  })

  it('abre a troca relacionada depois de marcá-la como lida', async () => {
    const calls = backend({ escalas: [] })
    const abrir = vi.fn()
    render(<NotificationsPage onOpenExchange={abrir} />)

    await userEvent.setup().click(await screen.findByRole('button', { name: /Bia pediu uma troca/ }))

    await waitFor(() => expect(abrir).toHaveBeenCalledWith('s9'))
    expect(patches(calls)).toEqual(['/notificacoes/trocas/t1/lida'])
  })

  it('abre a versão notificada da escala, sem remarcar uma já lida, e permite voltar', async () => {
    const calls = backend({ escalas: [escala({ lidaEm: '2027-03-10T11:40:00.000Z' })], trocas: [] })
    render(<NotificationsPage />)
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /A escala de março saiu/ }))

    const detalhe = await screen.findByRole('region', { name: 'Escala publicada' })
    expect(detalhe.textContent).toContain('Escala 03/2027')
    expect(detalhe.textContent).toContain('Versão 2')
    expect(detalhe.textContent).toContain('Cobertura: 94%')
    expect(calls.at(-1)?.path).toBe('/notificacoes/escalas/e1/versoes/2')
    expect(patches(calls)).toEqual([])
    await user.click(within(detalhe).getByRole('button', { name: 'Voltar às notificações' }))
    expect(screen.queryByRole('region', { name: 'Escala publicada' })).toBeNull()
  })

  it('mantém como não lida quando a atualização falha', async () => {
    backend({ falha: (c) => c.method === 'PATCH' })
    render(<NotificationsPage />)
    await screen.findByText('Escala publicada')

    await userEvent.setup().click(marcarTodas())

    expect((await screen.findByRole('alert')).textContent).toContain('Falha no servidor.')
    expect(screen.getAllByLabelText('Não lida')).toHaveLength(2)
  })

  it('informa a falha de carregamento e recupera ao tentar novamente', async () => {
    let falhar = true
    backend({ falha: () => falhar })
    render(<NotificationsPage />)
    const alerta = await screen.findByRole('alert')

    falhar = false
    await userEvent.setup().click(within(alerta).getByRole('button', { name: 'Tentar novamente' }))

    expect(await screen.findByText('Escala publicada')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

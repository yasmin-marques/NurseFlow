// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExchangesPage } from './ExchangesPage'
import { monthLabel } from '../Scale/MonthPeriodNavigation'

const { listarTrocas, obterTroca, validarTroca, aprovarTroca, recusarTroca } = vi.hoisted(() => ({
  listarTrocas: vi.fn(), obterTroca: vi.fn(), validarTroca: vi.fn(), aprovarTroca: vi.fn(), recusarTroca: vi.fn(),
}))
vi.mock('../../services/trocas', () => ({ listarTrocas, obterTroca, validarTroca, aprovarTroca, recusarTroca }))

const request = {
  id: 'exchange-1', status: 'aguardando_coordenacao', criadaEm: '2026-11-01T12:00:00.000Z',
  solicitante: { nome: 'Ana Souza' }, profissionalSolicitado: { nome: 'Beatriz Lima' },
  aceite: { aceito: true, aceitoEm: '2026-11-01T12:00:00.000Z' }, decisaoCoordenacao: null, historico: [],
  plantaoSolicitante: { profissional: 'Ana Souza', funcao: 'enfermeiro', lideranca: true, origemCobertura: 'regular', data: '2026-11-05T00:00:00.000Z', horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular', setor: 'UTI', escala: { ano: 2026, mes: 11, status: 'publicada', revisao: 4, versaoPublicada: 3 } },
  plantaoSolicitado: { profissional: 'Beatriz Lima', funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular', data: '2026-11-18T00:00:00.000Z', horarioInicio: '19:00', horarioFim: '07:00', duracaoHoras: 12, tipo: 'regular', setor: 'Emergência', escala: { ano: 2026, mes: 11, status: 'publicada', revisao: 4, versaoPublicada: 3 } },
}
const page = { itens: [request], pagina: 1, limite: 50, total: 1, totalPaginas: 1, contadores: { pendentes: 1, aprovadas: 0, recusadas: 0, aguardandoCoordenacao: 1 } }

describe('ExchangesPage accessibility and interaction', () => {
  afterEach(() => cleanup())
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('crypto', { randomUUID: () => 'operation-uuid' })
    listarTrocas.mockImplementation(({ status }: { status: 'pendentes' | 'aprovadas' | 'recusadas' }) => Promise.resolve({
      ...page,
      itens: status === 'pendentes' ? [request] : [{ ...request, status: status === 'aprovadas' ? 'aprovada' : 'recusada_pela_coordenacao' }],
      contadores: { pendentes: 1, aprovadas: 1, recusadas: 1, aguardandoCoordenacao: 1 },
    }))
    obterTroca.mockResolvedValue(request)
    validarTroca.mockResolvedValue({ apta: true, impedimentos: [], avisos: [], revisaoEsperada: 4 })
    aprovarTroca.mockResolvedValue({ ...request, status: 'aprovada' })
    recusarTroca.mockResolvedValue({ ...request, status: 'recusada_pela_coordenacao' })
  })

  it('supports tab navigation, clear active state, and restores focus after Escape', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    const tablist = screen.getByRole('tablist', { name: 'Situação das solicitações' })
    const pending = within(tablist).getByRole('tab', { name: /^Pendentes/ })
    await waitFor(() => expect(screen.getByText(/Ana Souza/)).not.toBeNull())
    expect(pending.getAttribute('aria-selected')).toBe('true')
    pending.focus()
    await user.keyboard('{ArrowRight}')
    const approved = within(tablist).getByRole('tab', { name: /^Aprovadas/ })
    await waitFor(() => expect(document.activeElement).toBe(approved))
    expect(approved.getAttribute('aria-selected')).toBe('true')
    expect(listarTrocas).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'aprovadas' }))
    await user.click(within(tablist).getByRole('tab', { name: /^Pendentes/ }))
    const decision = await screen.findByRole('button', { name: 'Aprovar' })
    await user.click(decision)
    const dialog = await screen.findByRole('dialog', { name: 'Tem certeza que deseja aprovar?' })
    expect(within(dialog).getByText((_, element) => element?.textContent?.replace(/\s+/g, ' ').trim() === 'Ana Souza → Beatriz Lima')).not.toBeNull()
    expect(within(dialog).queryByText(/Plantão do solicitante/)).toBeNull()
    expect(within(dialog).queryByText(/Emergência/)).toBeNull()
    expect(within(dialog).getByText('A troca será aplicada à escala oficial.')).not.toBeNull()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(decision))
    expect(aprovarTroca).not.toHaveBeenCalled()
  })

  it('allows refusal without a reason and traps keyboard focus inside the confirmation dialog', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    const reject = await screen.findByRole('button', { name: 'Recusar' })
    await user.click(reject)
    const dialog = await screen.findByRole('dialog', { name: 'Tem certeza que deseja recusar?' })
    expect(within(dialog).getByText('A troca não será realizada.')).not.toBeNull()
    expect(within(dialog).queryByText(/Plantão do solicitante/)).toBeNull()
    expect(within(dialog).queryByText(/Emergência/)).toBeNull()
    const confirm = within(dialog).getByRole('button', { name: 'Sim, desejo recusar' })
    const reason = within(dialog).getByRole('textbox', { name: 'Motivo da recusa (opcional)' })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    expect(reason.getAttribute('required')).toBeNull()
    reason.focus()
    await user.keyboard('{Shift>}{Tab}{/Shift}')
    expect(document.activeElement).toBe(confirm)
    await user.type(reason, 'Cobertura insuficiente')
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    confirm.focus()
    await user.keyboard('{Tab}')
    expect(document.activeElement).toBe(reason)
    await user.click(confirm)
    await waitFor(() => expect(recusarTroca).toHaveBeenCalledWith('exchange-1', expect.objectContaining({ justificativa: 'Cobertura insuficiente' })))
    expect((await screen.findByRole('status')).textContent).toContain('Troca recusada e confirmada pelo servidor.')
  })

  it('keeps the details dropdown closed while loading a decision confirmation', async () => {
    let resolveDetails: (detail: typeof request) => void = () => {}
    obterTroca.mockReturnValueOnce(new Promise<typeof request>((resolve) => { resolveDetails = resolve }))
    const user = userEvent.setup()
    render(<ExchangesPage />)

    const reject = await screen.findByRole('button', { name: 'Recusar' })
    const card = reject.closest('li')!
    await user.click(reject)
    await waitFor(() => expect(obterTroca).toHaveBeenCalledWith('exchange-1'))
    expect(within(card).getByRole('button', { name: 'Ver detalhes' }).getAttribute('aria-expanded')).toBe('false')

    resolveDetails(request)
    await screen.findByRole('dialog', { name: 'Tem certeza que deseja recusar?' })
    expect(within(card).getByRole('button', { name: 'Ver detalhes' }).getAttribute('aria-expanded')).toBe('false')
  })

  it('recuses without a reason and omits empty reason text from details and history', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Recusar' }))
    const dialog = await screen.findByRole('dialog', { name: 'Tem certeza que deseja recusar?' })
    await user.click(within(dialog).getByRole('button', { name: 'Sim, desejo recusar' }))
    await waitFor(() => expect(recusarTroca).toHaveBeenCalledWith('exchange-1', expect.objectContaining({ justificativa: undefined })))

    const rejected = { ...request, status: 'recusada_pela_coordenacao', decisaoCoordenacao: { resultado: 'recusada', decididaEm: '2026-11-02T12:00:00Z', justificativa: '' }, historico: [{ resultado: 'recusada', decididaEm: '2026-11-02T12:00:00Z', justificativa: '   ', excecaoLimite: false, responsavel: 'Coordenação', versoesEscala: [] }] }
    listarTrocas.mockResolvedValue({ ...page, itens: [rejected], contadores: { ...page.contadores, recusadas: 1 } })
    obterTroca.mockResolvedValueOnce(rejected)
    await user.click(await screen.findByRole('tab', { name: /^Recusadas/ }))
    const card = (await screen.findByText('Recusada pela Coordenação')).closest('li')!
    await user.click(within(card).getByRole('button', { name: 'Ver detalhes' }))
    const details = await within(card).findByRole('region', { name: 'Detalhes da troca' })
    expect(within(details).queryByText(/Motivo da recusa:/)).toBeNull()
    expect(within(details).queryByText(/^Motivo:$/)).toBeNull()
    expect(details.textContent).not.toMatch(/undefined|null/)
  })
  it('loads all final states and applies the selected period', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    const tablist = screen.getByRole('tablist', { name: 'Situação das solicitações' })
    await screen.findByRole('button', { name: 'Aprovar' })
    await user.click(within(tablist).getByRole('tab', { name: /^Aprovadas/ }))
    expect(await screen.findByText('Solicitação aprovada')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Aprovar' })).toBeNull()
    await user.click(within(tablist).getByRole('tab', { name: /^Recusadas/ }))
    expect(await screen.findByText('Recusada pela Coordenação')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Recusar' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Próximo mês' }))
    await waitFor(() => expect(listarTrocas).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'recusadas', mes: new Date().getMonth() + 2 > 12 ? 1 : new Date().getMonth() + 2 })))
  })

  it('starts with the current month and advances, returns, and changes the year while preserving the tab', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await screen.findByRole('button', { name: 'Aprovar' })
    const now = new Date()
    expect(screen.getByText(monthLabel(now))).not.toBeNull()
    await user.click(screen.getByRole('tab', { name: /^Aprovadas/ }))
    await user.click(screen.getByRole('button', { name: 'Próximo mês' }))
    await waitFor(() => expect(listarTrocas).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'aprovadas', mes: now.getMonth() + 2 > 12 ? 1 : now.getMonth() + 2 })))
    expect(screen.getByRole('tab', { name: /^Aprovadas/ }).getAttribute('aria-selected')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'Mês anterior' }))
    await waitFor(() => expect(listarTrocas).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'aprovadas', mes: now.getMonth() + 1 })))
    await user.selectOptions(screen.getByLabelText('Ano das solicitações'), String(now.getFullYear() + 1))
    await waitFor(() => expect(listarTrocas).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'aprovadas', ano: now.getFullYear() + 1, mes: now.getMonth() + 1 })))
    expect(screen.getByRole('tab', { name: /^Aprovadas/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('expands details below the summary in all tabs and keeps real impediments visible', async () => {
    const user = userEvent.setup()
    validarTroca.mockResolvedValue({ apta: false, impedimentos: [{ codigo: 'COBERTURA_AGRAVADA', mensagem: 'A cobertura do setor seria agravada.' }], avisos: [{ codigo: 'COBERTURA_INSUFICIENTE', mensagem: '124 posições de cobertura permanecerão sem preencher.' }], revisaoEsperada: 4 })
    const { container } = render(<ExchangesPage />)

    const pendingCard = (await screen.findByRole('button', { name: 'Aprovar' })).closest('li')!
    expect(within(pendingCard).queryByText('Aguardando Coordenação')).toBeNull()
    expect(within(pendingCard).getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Ver detalhes', 'Recusar', 'Aprovar'])
    const actionGroup = pendingCard.children[0].children[1] as HTMLElement
    expect(actionGroup.className).toContain('justify-end')
    expect(within(actionGroup).getByRole('button', { name: 'Recusar' }).className).toContain('px-4')
    await user.click(within(pendingCard).getByText(/Ana Souza/))
    const pendingDetails = await within(pendingCard).findByRole('region', { name: 'Detalhes da troca' })
    expect(within(pendingDetails).getByText('Aguardando Coordenação')).not.toBeNull()
    expect(pendingCard.children[1].contains(pendingDetails)).toBe(true)
    expect(within(pendingDetails).getByText('A cobertura do setor seria agravada.')).not.toBeNull()
    expect(within(pendingDetails).queryByText(/posições de cobertura permanecerão/)).toBeNull()
    expect(within(pendingDetails).queryByText('Profissional apto')).toBeNull()
    expect(within(pendingDetails).queryByRole('button', { name: 'Detalhes' })).toBeNull()
    expect(within(pendingDetails).getByRole('button', { name: 'Fechar detalhes' }).className).toContain('text-[11px]')
    expect(pendingDetails.querySelector('.grid.sm\\:grid-cols-2')).not.toBeNull()

    await user.click(within(pendingDetails).getByRole('button', { name: 'Fechar detalhes' }))
    await user.click(within(screen.getByRole('tablist')).getByRole('tab', { name: /^Aprovadas/ }))
    obterTroca.mockResolvedValueOnce({ ...request, status: 'aprovada', decisaoCoordenacao: { resultado: 'aprovada', decididaEm: '2026-11-02T12:00:00Z', justificativa: null } })
    const approvedCard = (await screen.findByText('Solicitação aprovada')).closest('li')!
    await user.click(within(approvedCard).getByRole('button', { name: 'Ver detalhes' }))
    const approvedDetails = await within(approvedCard).findByRole('region', { name: 'Detalhes da troca' })
    expect(within(approvedDetails).getByText('Solicitação aprovada')).not.toBeNull()
    expect(within(approvedCard).queryByRole('button', { name: 'Aprovar' })).toBeNull()
    expect(within(approvedCard).queryByRole('button', { name: 'Recusar' })).toBeNull()

    await user.click(within(screen.getByRole('tablist')).getByRole('tab', { name: /^Recusadas/ }))
    obterTroca.mockResolvedValueOnce({ ...request, status: 'recusada_pela_coordenacao', decisaoCoordenacao: { resultado: 'recusada', decididaEm: '2026-11-02T12:00:00Z', justificativa: 'Cobertura necessária no setor.' } })
    const rejectedCard = (await screen.findByText('Recusada pela Coordenação')).closest('li')!
    await user.click(within(rejectedCard).getByRole('button', { name: 'Ver detalhes' }))
    const rejectedDetails = await within(rejectedCard).findByRole('region', { name: 'Detalhes da troca' })
    expect(within(rejectedDetails).getByText((_, element) => element?.textContent?.replace(/\s+/g, ' ').trim() === 'Motivo da recusa: Cobertura necessária no setor.')).not.toBeNull()
    expect(within(rejectedCard).queryByRole('button', { name: 'Aprovar' })).toBeNull()
    expect(within(rejectedCard).queryByRole('button', { name: 'Recusar' })).toBeNull()

    for (const width of [375, 768, 1024, 1440]) {
      window.innerWidth = width
      window.dispatchEvent(new Event('resize'))
      expect(container.querySelector('.sm\\:grid-cols-2')).not.toBeNull()
      expect(container.querySelector('.min-w-0')).not.toBeNull()
    }
  })

  it('avisa quando há outra solicitação pendente para o mesmo plantão', async () => {
    const duplicate = {
      ...request,
      id: 'exchange-2',
      solicitante: { nome: 'Patricia Bastos Meireles' },
      profissionalSolicitado: { nome: 'Outro Colega' },
    }
    listarTrocas.mockImplementation(({ status }: { status: 'pendentes' | 'aprovadas' | 'recusadas' }) =>
      Promise.resolve({ ...page, itens: status === 'pendentes' ? [request, duplicate] : [], contadores: { pendentes: 2, aprovadas: 0, recusadas: 0, aguardandoCoordenacao: 2 } }))

    render(<ExchangesPage />)

    expect(await screen.findAllByText('Há outra solicitação pendente para este plantão')).not.toHaveLength(0)
  })

  it('announces list network errors and reloads from the service after retry', async () => {
    const user = userEvent.setup()
    listarTrocas.mockRejectedValueOnce(new Error('Falha de rede'))
    render(<ExchangesPage />)
    expect((await screen.findByRole('alert')).textContent).toContain('Falha de rede')
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }))
    expect(await screen.findByText(/Ana Souza/)).not.toBeNull()
    expect(listarTrocas).toHaveBeenCalledTimes(2)
  })

  it('ignora respostas de uma aba anterior que chegam depois da aba atual', async () => {
    let resolverPendentes!: (value: typeof page) => void
    listarTrocas.mockReturnValueOnce(new Promise<typeof page>((resolve) => { resolverPendentes = resolve }))
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await waitFor(() => expect(listarTrocas).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('tab', { name: /^Aprovadas/ }))
    expect(await screen.findByText('Solicitação aprovada')).not.toBeNull()
    await act(async () => resolverPendentes({ ...page, itens: [{ ...request, solicitante: { nome: 'Resposta obsoleta' } }] }))
    expect(screen.getByText('Solicitação aprovada')).not.toBeNull()
    expect(screen.queryByText(/Resposta obsoleta/)).toBeNull()
  })

  it('não abre uma decisão após trocar de aba durante o carregamento', async () => {
    let resolverDetalhe!: (value: typeof request) => void
    obterTroca.mockReturnValueOnce(new Promise<typeof request>((resolve) => { resolverDetalhe = resolve }))
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Aprovar' }))
    await user.click(screen.getByRole('tab', { name: /^Aprovadas/ }))
    await act(async () => resolverDetalhe(request))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reutiliza a mesma operação ao tentar novamente após perda da resposta', async () => {
    let sequencia = 0
    vi.stubGlobal('crypto', { randomUUID: () => `operation-${++sequencia}` })
    aprovarTroca.mockRejectedValueOnce(new Error('Falha de rede'))
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Aprovar' }))
    const dialog = await screen.findByRole('dialog', { name: 'Tem certeza que deseja aprovar?' })
    await user.click(within(dialog).getByRole('button', { name: '✓ Sim' }))
    await screen.findByRole('alert')
    await user.click(within(dialog).getByRole('button', { name: '✓ Sim' }))
    await waitFor(() => expect(aprovarTroca).toHaveBeenCalledTimes(2))
    expect(aprovarTroca.mock.calls[0][1].operacaoId).toBe(aprovarTroca.mock.calls[1][1].operacaoId)
  })

  it('only confirms approval after the API responds and refreshes the persisted list', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Aprovar' }))
    const dialog = await screen.findByRole('dialog', { name: 'Tem certeza que deseja aprovar?' })
    await user.click(within(dialog).getByRole('button', { name: '✓ Sim' }))
    await waitFor(() => expect(aprovarTroca).toHaveBeenCalledWith('exchange-1', expect.objectContaining({ revisaoEsperada: 4 })))
    expect((await screen.findByRole('status')).textContent).toContain('Troca aprovada e confirmada pelo servidor.')
    expect(listarTrocas).toHaveBeenCalledTimes(2)
  })

  it('has no automated axe violations in the administrative screen and decision dialog', async () => {
    const user = userEvent.setup()
    render(<ExchangesPage />)
    await screen.findByRole('button', { name: 'Aprovar' })
    await user.click(screen.getByRole('button', { name: 'Aprovar' }))
    await screen.findByRole('dialog', { name: 'Tem certeza que deseja aprovar?' })
    const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
    expect(results.violations.map((violation) => `${violation.id}: ${violation.help}`)).toEqual([])
  })
})

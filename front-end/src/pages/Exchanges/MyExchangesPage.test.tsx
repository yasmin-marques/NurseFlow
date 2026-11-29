// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MyExchangesPage } from './MyExchangesPage'
import { criarMinhaTroca, executarAcaoTroca, listarCandidatosTroca, listarMeusPlantoes, listarMinhasTrocas, obterMinhaTroca } from '../../services/my-exchanges'

vi.mock('../../services/my-exchanges', () => ({ listarMinhasTrocas: vi.fn(), listarMeusPlantoes: vi.fn(), listarCandidatosTroca: vi.fn(), criarMinhaTroca: vi.fn(), executarAcaoTroca: vi.fn(), obterMinhaTroca: vi.fn() }))

const shift = { vinculoId: 'link-a', plantaoId: 'shift-a', data: '2026-12-20T00:00:00.000Z', horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, setorId: 'Bloco A', setor: 'Bloco A', funcao: 'enfermeiro', versaoOficialEsperada: 3 }
const request = { id: 'request-1', status: 'aguardando_resposta', direcao: 'recebida' as const, criadaEm: '2026-11-17T00:00:00.000Z', solicitante: { nome: 'Ana' }, profissionalSolicitado: { nome: 'Beatriz' }, plantaoSolicitante: shift, plantaoSolicitado: { ...shift, vinculoId: 'link-b', plantaoId: 'shift-b' } }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(listarMinhasTrocas).mockResolvedValue({ itens: [], total: 0, pagina: 1, limite: 50, totalPaginas: 0 })
  vi.mocked(listarMeusPlantoes).mockResolvedValue({ itens: [shift] })
  vi.mocked(listarCandidatosTroca).mockResolvedValue({ itens: [{ ...shift, vinculoId: 'link-b', plantaoId: 'shift-b', profissional: { id: 'p2', nome: 'Beatriz' } }] })
  vi.mocked(criarMinhaTroca).mockResolvedValue(request)
  vi.mocked(executarAcaoTroca).mockResolvedValue(request)
  vi.stubGlobal('crypto', { randomUUID: () => 'operation-1' })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('MyExchangesPage', () => {
  it('ignora respostas antigas vazias ou falhas depois de reabrir e selecionar outro plantão', async () => {
    const old = deferred<{ itens: typeof shift[] }>()
    const current = deferred<{ itens: (typeof shift & { profissional: { id: string; nome: string } })[] }>()
    vi.mocked(listarMeusPlantoes).mockResolvedValue({ itens: [shift, { ...shift, vinculoId: 'outro', setor: 'Outro setor' }] })
    vi.mocked(listarCandidatosTroca).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await user.click(screen.getByRole('button', { name: 'Voltar às trocas' }))
    expect(vi.mocked(listarCandidatosTroca).mock.calls[0][1]?.aborted).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Outro setor/ }))
    await act(async () => old.resolve({ itens: [] }))
    expect(screen.getByText('Buscando colegas e plantões…')).not.toBeNull()
    expect(screen.queryByText('Nenhum colega do mesmo setor com plantão compatível.')).toBeNull()
    await act(async () => current.resolve({ itens: [{ ...shift, vinculoId: 'b', profissional: { id: 'p', nome: 'Beatriz' } }] }))
    expect(screen.getByRole('button', { name: /Beatriz/ })).not.toBeNull()
    expect(listarCandidatosTroca).toHaveBeenLastCalledWith('outro', expect.any(AbortSignal))
  })

  it('ignora falha antiga após o sucesso da busca vigente', async () => {
    const old = deferred<{ itens: typeof shift[] }>()
    const current = deferred<{ itens: (typeof shift & { profissional: { id: string; nome: string } })[] }>()
    vi.mocked(listarCandidatosTroca).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await user.click(screen.getByRole('button', { name: 'Voltar às trocas' }))
    await user.click(screen.getByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await act(async () => current.resolve({ itens: [{ ...shift, vinculoId: 'b', profissional: { id: 'p', nome: 'Beatriz' } }] }))
    await act(async () => old.reject(new Error('Erro antigo')))
    expect(screen.getByRole('button', { name: /Beatriz/ })).not.toBeNull()
    expect(screen.queryByText('Erro antigo')).toBeNull()
  })

  it('ignora falha antiga enquanto a busca vigente ainda está pendente', async () => {
    const old = deferred<{ itens: typeof shift[] }>()
    const current = deferred<{ itens: (typeof shift & { profissional: { id: string; nome: string } })[] }>()
    vi.mocked(listarCandidatosTroca).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await user.click(screen.getByRole('button', { name: 'Voltar às trocas' }))
    await user.click(screen.getByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await act(async () => old.reject(new Error('Erro antigo')))
    expect(screen.getByText('Buscando colegas e plantões…')).not.toBeNull()
    await act(async () => current.resolve({ itens: [{ ...shift, vinculoId: 'b', profissional: { id: 'p', nome: 'Beatriz' } }] }))
    expect(screen.getByRole('button', { name: /Beatriz/ })).not.toBeNull()
    expect(screen.queryByText('Erro antigo')).toBeNull()
  })

  it.each(['Sessão inválida.', 'A solicitação expirou. Tente novamente.', 'Não foi possível conectar ao servidor.'])('mostra erro %s e permite recuperar a lista de plantões', async (message) => {
    vi.mocked(listarMeusPlantoes).mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce({ itens: [shift] })
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    expect((await screen.findByRole('alert')).textContent).toContain(message)
    expect(screen.queryByText('Nenhum plantão futuro disponível na escala publicada.')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }))
    expect(await screen.findByRole('button', { name: /Bloco A/ })).not.toBeNull()
  })

  it('atualiza plantões ao reabrir e só mostra ausência após sucesso', async () => {
    vi.mocked(listarMeusPlantoes).mockResolvedValueOnce({ itens: [shift] }).mockResolvedValueOnce({ itens: [] })
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await screen.findByRole('button', { name: /Bloco A/ })
    await user.click(screen.getByRole('button', { name: 'Voltar às trocas' }))
    await user.click(screen.getByRole('button', { name: 'Nova solicitação' }))
    expect(await screen.findByText('Nenhum plantão futuro disponível na escala publicada.')).not.toBeNull()
    expect(listarMeusPlantoes).toHaveBeenCalledTimes(2)
  })

  it('permite nova tentativa depois de erro na busca de candidatos', async () => {
    vi.mocked(listarCandidatosTroca).mockRejectedValueOnce(new Error('Falha de comunicação')).mockResolvedValueOnce({ itens: [{ ...shift, vinculoId: 'b', profissional: { id: 'p', nome: 'Beatriz' } }] })
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('Falha de comunicação')
    await user.click(screen.getByRole('button', { name: 'Tentar novamente' }))
    expect(await screen.findByRole('button', { name: /Beatriz/ })).not.toBeNull()
  })

  it('ignora conclusão de busca após desmontagem', async () => {
    const pending = deferred<{ itens: typeof shift[] }>()
    vi.mocked(listarCandidatosTroca).mockReturnValueOnce(pending.promise)
    const user = userEvent.setup()
    const { unmount } = render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    const signal = vi.mocked(listarCandidatosTroca).mock.calls[0][1]
    unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => pending.reject(new Error('Falha tardia')))
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('distingue uma busca sem candidatos de uma falha', async () => {
    vi.mocked(listarCandidatosTroca).mockResolvedValueOnce({ itens: [] })
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    expect(await screen.findByText('Nenhum colega do mesmo setor com plantão compatível.')).not.toBeNull()
  })

  it('não informa ausência de candidatos quando a busca falha', async () => {
    vi.mocked(listarCandidatosTroca).mockRejectedValueOnce(new Error('Erro na busca'))
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('Erro na busca')
    expect(screen.queryByText('Nenhum colega do mesmo setor com plantão compatível.')).toBeNull()
  })

  it.each(['Enfermeiro', 'Técnico'])('renders green-accented selectable cards for %s exchange requests', async () => {
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))

    const shiftCard = await screen.findByRole('button', { name: /Bloco A/ })
    expect(shiftCard.className).toContain('border-l-4')
    expect(shiftCard.className).toContain('border-l-primary')
    expect(shiftCard.className).toContain('pl-5')

    await user.click(shiftCard)
    const candidateCard = await screen.findByRole('button', { name: /Beatriz/ })
    expect(candidateCard.className).toContain('border-l-4')
    expect(candidateCard.className).toContain('border-l-primary')
    expect(candidateCard.className).toContain('pl-5')
    await user.click(candidateCard)
    expect(await screen.findByText(/A escala oficial não muda com o aceite/)).not.toBeNull()
  })

  it('sends only after the nurse completes the three review steps', async () => {
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    expect(listarCandidatosTroca).toHaveBeenCalledWith('link-a', expect.any(AbortSignal))
    await user.click(await screen.findByRole('button', { name: /Beatriz/ }))
    expect(screen.getByText(/A escala oficial não muda com o aceite/)).not.toBeNull()
    expect(criarMinhaTroca).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Enviar solicitação' }))
    expect(await screen.findByRole('status')).not.toBeNull()
    expect(criarMinhaTroca).toHaveBeenCalledWith(expect.objectContaining({ vinculoSolicitanteId: 'link-a', vinculoSolicitadoId: 'link-b', versaoOficialEsperada: 3 }))
  })

  it('atualiza as enviadas após enviar quando a aba já estava selecionada', async () => {
    const old = { ...request, direcao: 'enviada' as const, solicitante: { nome: 'Pedido antigo' } }
    const current = { ...old, id: 'request-2', solicitante: { nome: 'Pedido novo' } }
    vi.mocked(listarMinhasTrocas).mockImplementation(async (tab) => ({
      itens: tab === 'enviadas' ? [vi.mocked(criarMinhaTroca).mock.calls.length ? current : old] : [],
      total: 1, pagina: 1, limite: 50, totalPaginas: 1,
    }))
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('tab', { name: 'Enviadas' }))
    await screen.findByText(/Pedido antigo/)
    await user.click(screen.getByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await user.click(await screen.findByRole('button', { name: /Beatriz/ }))
    await user.click(screen.getByRole('button', { name: 'Enviar solicitação' }))
    expect(await screen.findByText(/Pedido novo/)).not.toBeNull()
    expect(screen.queryByText(/Pedido antigo/)).toBeNull()
  })

  it('ignora respostas de uma aba anterior que chegam após a aba atual', async () => {
    const old = deferred<Awaited<ReturnType<typeof listarMinhasTrocas>>>()
    vi.mocked(listarMinhasTrocas).mockImplementation((tab) => tab === 'recebidas'
      ? old.promise
      : Promise.resolve({ itens: [{ ...request, id: 'enviada', direcao: 'enviada' as const }], total: 1, pagina: 1, limite: 50, totalPaginas: 1 }))
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(screen.getByRole('tab', { name: 'Enviadas' }))
    await screen.findByText('Aguardando colega')
    await act(async () => old.resolve({ itens: [], total: 0, pagina: 1, limite: 50, totalPaginas: 0 }))
    expect(screen.getByText('Aguardando colega')).not.toBeNull()
  })

  it('reutiliza a operação ao tentar novamente um envio com resposta perdida', async () => {
    let id = 0
    vi.stubGlobal('crypto', { randomUUID: () => `operation-${++id}` })
    vi.mocked(criarMinhaTroca).mockRejectedValueOnce(new Error('Falha de comunicação')).mockResolvedValueOnce(request)
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Nova solicitação' }))
    await user.click(await screen.findByRole('button', { name: /Bloco A/ }))
    await user.click(await screen.findByRole('button', { name: /Beatriz/ }))
    await user.click(screen.getByRole('button', { name: 'Enviar solicitação' }))
    expect(await screen.findByText(/Falha de comunicação/)).not.toBeNull()
    await user.click(screen.getByRole('button', { name: 'Enviar solicitação' }))
    expect(vi.mocked(criarMinhaTroca).mock.calls.map(([payload]) => payload.operacaoId)).toEqual(['operation-1', 'operation-1'])
  })

  it('reutiliza a operação ao tentar novamente uma resposta com retorno perdido', async () => {
    let id = 0
    vi.stubGlobal('crypto', { randomUUID: () => `operation-${++id}` })
    vi.mocked(listarMinhasTrocas).mockResolvedValue({ itens: [request], total: 1, pagina: 1, limite: 50, totalPaginas: 1 })
    vi.mocked(executarAcaoTroca).mockRejectedValueOnce(new Error('Falha de comunicação')).mockResolvedValueOnce(request)
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Ver detalhes' }))
    await user.click(screen.getByRole('button', { name: 'Aceitar' }))
    await user.click(screen.getByRole('button', { name: 'Sim, quero aceitar' }))
    expect(await screen.findByText(/Falha de comunicação/)).not.toBeNull()
    await user.click(screen.getByRole('button', { name: 'Sim, quero aceitar' }))
    expect(vi.mocked(executarAcaoTroca).mock.calls.map(([, , op]) => op)).toEqual(['operation-1', 'operation-1'])
  })

  it('atualiza o pedido aberto pela notificação depois do aceite', async () => {
    vi.mocked(listarMinhasTrocas).mockResolvedValue({ itens: [request], total: 1, pagina: 1, limite: 50, totalPaginas: 1 })
    vi.mocked(obterMinhaTroca).mockResolvedValue(request)
    vi.mocked(executarAcaoTroca).mockResolvedValue({ ...request, status: 'aguardando_coordenacao' })
    const user = userEvent.setup()
    render(<MyExchangesPage exchangeId={request.id} />)
    const notification = await screen.findByRole('region', { name: 'Solicitação aberta pela notificação' })
    expect(notification.textContent).toContain('Aguardando colega')
    await user.click(await screen.findByRole('button', { name: 'Ver detalhes' }))
    await user.click(screen.getByRole('button', { name: 'Aceitar' }))
    await user.click(screen.getByRole('button', { name: 'Sim, quero aceitar' }))
    expect(notification.textContent).toContain('Aguardando Coordenação')
  })

  it('requires explicit confirmation before accepting and shows coordination pending', async () => {
    vi.mocked(listarMinhasTrocas).mockResolvedValue({ itens: [request], total: 1, pagina: 1, limite: 50, totalPaginas: 1 })
    const user = userEvent.setup()
    render(<MyExchangesPage />)
    await user.click(await screen.findByRole('button', { name: 'Ver detalhes' }))
    await user.click(await screen.findByRole('button', { name: 'Aceitar' }))
    expect(screen.getByText('Você aceitará a troca de plantão. A escala só muda após a decisão da Coordenação.')).not.toBeNull()
    expect(screen.queryByText(/Beatriz/)).toBeNull()
    expect(executarAcaoTroca).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(executarAcaoTroca).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Aceitar' }))
    await user.click(screen.getByRole('button', { name: 'Não' }))
    expect(executarAcaoTroca).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Aceitar' }))
    await user.click(screen.getByRole('button', { name: 'Sim, quero aceitar' }))
    expect(await screen.findByText('Solicitação aceita. Aguardando Coordenação.')).not.toBeNull()
    expect(executarAcaoTroca).toHaveBeenCalledWith('request-1', 'aceite', 'operation-1')
  })

  it('keeps exchange cards compact until expanded, with independent open/close state', async () => {
    vi.mocked(listarMinhasTrocas).mockResolvedValue({
      itens: [request, { ...request, id: 'request-2', solicitante: { nome: 'Carla' } }],
      total: 2, pagina: 1, limite: 50, totalPaginas: 1,
    })
    const user = userEvent.setup()
    render(<MyExchangesPage />)

    const cards = await screen.findAllByRole('button', { name: 'Ver detalhes' })
    expect(cards).toHaveLength(2)
    const firstDetails = cards[0].closest('li')?.querySelector('[id^="exchange-details-"]')
    await user.click(within(cards[0].closest('li')!).getByText('Ana enviou uma solicitação'))
    expect(screen.getAllByRole('button', { name: 'Fechar detalhes' })).toHaveLength(1)
    expect(firstDetails?.getAttribute('aria-hidden')).toBe('false')
    await user.click(screen.getByRole('button', { name: 'Fechar detalhes' }))
    expect(screen.getAllByRole('button', { name: 'Ver detalhes' })).toHaveLength(2)
    expect(firstDetails?.getAttribute('aria-hidden')).toBe('true')
    expect(firstDetails?.className).toContain('grid-rows-[0fr]')
  })

  it('styles the sent-request cancellation action as a red button with white text', async () => {
    vi.mocked(listarMinhasTrocas).mockResolvedValue({
      itens: [{ ...request, direcao: 'enviada' }],
      total: 1, pagina: 1, limite: 50, totalPaginas: 1,
    })
    const user = userEvent.setup()
    render(<MyExchangesPage />)

    await user.click(await screen.findByRole('tab', { name: 'Enviadas' }))
    await user.click(await screen.findByRole('button', { name: 'Ver detalhes' }))
    const cancelButton = await screen.findByRole('button', { name: 'Cancelar solicitação' })
    expect(cancelButton.className).toContain('bg-danger')
    expect(cancelButton.className).toContain('text-white')
  })

  it('shows the correct colleague rejection perspective in received, sent, and coordination cases', async () => {
    vi.mocked(listarMinhasTrocas).mockImplementation(async (tab) => ({
      itens: tab === 'recebidas'
        ? [{ ...request, status: 'recusada_pelo_profissional', direcao: 'recebida' as const, solicitante: { nome: 'Karina Alves' }, profissionalSolicitado: { nome: 'Beatriz Lima' } }]
        : tab === 'enviadas'
          ? [{ ...request, status: 'recusada_pelo_profissional', direcao: 'enviada' as const, solicitante: { nome: 'Beatriz Lima' }, profissionalSolicitado: { nome: 'Karina Alves' } }]
          : [{ ...request, status: 'recusada_pela_coordenacao', direcao: 'recebida' as const }],
      total: 1, pagina: 1, limite: 50, totalPaginas: 1,
    }))
    render(<MyExchangesPage />)

    expect(await screen.findByText('Você recusou')).not.toBeNull()
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Enviadas' }))
    expect(await screen.findByText('Recusada por Karina')).not.toBeNull()
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Histórico' }))
    expect(await screen.findByText('Recusada pela Coordenação')).not.toBeNull()
  })

  it('has no automated WCAG A/AA violations in the initial view', async () => {
    const { container } = render(<MyExchangesPage />)
    await screen.findByRole('tab', { name: 'Recebidas' })
    const results = await axe.run(container, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })
    expect(results.violations).toEqual([])
  })
})

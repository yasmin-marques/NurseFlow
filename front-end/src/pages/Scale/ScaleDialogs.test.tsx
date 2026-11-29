// @vitest-environment jsdom
/** Diálogos que publicam, excluem ou geram escalas: confirmações obrigatórias, corpo enviado e falhas. */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScaleDetail } from '../../services/scales'
import { stubApi, type ApiCall } from '../../test/stubApi'
import { GenerateScaleDialog } from './GenerateScaleDialog'
import { PublishScaleDialog } from './PublishScaleDialog'
import { RemoveDraftDialog } from './RemoveDraftDialog'
import { RemovePublishedScaleDialog } from './RemovePublishedScaleDialog'

const escala = (status: ScaleDetail['escala']['status'] = 'validada', extra: Partial<ScaleDetail> = {}): ScaleDetail => ({
  escala: { id: 'e1', ano: 2027, mes: 3, status, revisao: 4, validacao: null, administradorId: 'a1', dataCriacao: '2027-02-01T00:00:00.000Z' },
  resumo: { plantoes: 1 },
  cobertura: { posicoesExigidas: 10, posicoesPreenchidas: 10, percentual: 100 },
  configuracaoUtilizada: null,
  escopo: null,
  plantoes: [],
  pendencias: [],
  conflitos: [],
  avisos: [],
  cargas: [],
  ...extra,
})
const pendencia = {
  setorId: 's1', setor: 'UTI', data: '2027-03-08', turno: 'diurno' as const, funcao: 'tecnicos' as const,
  necessario: 2, alocado: 1, faltam: 1, motivo: 'Abaixo do mínimo',
}
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe.each([
  { nome: 'RemoveDraftDialog', Dialogo: RemoveDraftDialog, acao: 'Remover rascunho', caminho: '/escalas/e1' },
  { nome: 'RemovePublishedScaleDialog', Dialogo: RemovePublishedScaleDialog, acao: 'Excluir escala publicada', caminho: '/escalas/e1/publicada' },
])('$nome', ({ Dialogo, acao, caminho }) => {
  const montar = () => {
    const props = { onClose: vi.fn(), onRemoved: vi.fn() }
    render(<Dialogo scale={escala()} {...props} />)
    return props
  }

  it('exige a confirmação explícita antes de excluir', async () => {
    const calls = stubApi(() => ({}))
    const { onClose, onRemoved } = montar()
    const user = userEvent.setup()

    expect(screen.getByText('Escala de 03/2027')).toBeTruthy()
    expect(button(acao).disabled).toBe(true)
    await user.click(button(acao))
    await user.click(button('Cancelar'))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onRemoved).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('envia a confirmação com a revisão conhecida e avisa a página', async () => {
    const calls = stubApi(() => ({ status: 200 }))
    const { onRemoved } = montar()
    const user = userEvent.setup()

    await user.click(screen.getByRole('checkbox'))
    await user.click(button(acao))

    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(calls).toEqual([{ method: 'DELETE', path: caminho, body: { confirmar: true, revisaoEsperada: 4 } }])
  })

  it('mantém o diálogo e mostra o conflito de revisão sem informar sucesso', async () => {
    stubApi(() => ({ status: 409, body: { message: 'A escala foi atualizada desde a última consulta.' } }))
    const { onRemoved } = montar()
    const user = userEvent.setup()

    await user.click(screen.getByRole('checkbox'))
    await user.click(button(acao))

    expect((await screen.findByRole('alert')).textContent).toContain('foi atualizada desde a última consulta')
    expect(onRemoved).not.toHaveBeenCalled()
    expect(button(acao).disabled).toBe(false)
  })
})

describe('PublishScaleDialog', () => {
  const montar = (scale: ScaleDetail) => {
    const props = { onClose: vi.fn(), onPublished: vi.fn() }
    render(<PublishScaleDialog scale={scale} {...props} />)
    return props
  }

  it('publica uma escala completa sem pedir confirmação de pendências', async () => {
    const calls = stubApi(() => ({ body: escala('publicada') }))
    const { onPublished } = montar(escala())

    await userEvent.setup().click(button('Confirmar publicação'))

    await waitFor(() => expect(onPublished).toHaveBeenCalledWith(expect.objectContaining({ escala: expect.objectContaining({ status: 'publicada' }) })))
    expect(calls).toEqual([{ method: 'POST', path: '/escalas/e1/publicar', body: { revisaoEsperada: 4, confirmarPendencias: false } }])
  })

  it('confirma as pendências de cobertura ao publicar com lacunas', async () => {
    const calls = stubApi(() => ({ body: escala('publicada') }))
    montar(escala('validada', {
      cobertura: { posicoesExigidas: 10, posicoesPreenchidas: 9, percentual: 90 },
      pendencias: [pendencia],
    }))

    await userEvent.setup().click(button('Publicar com pendências'))

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({ revisaoEsperada: 4, confirmarPendencias: true })
  })

  it('não permite publicar com conflito impeditivo', async () => {
    const calls = stubApi(() => ({}))
    montar(escala('validada', { conflitos: [{ tipo: 'DESCANSO', motivo: 'Descanso insuficiente' }] }))

    expect(button('Corrija os conflitos').disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toContain('Descanso insuficiente')
    await userEvent.setup().click(button('Corrija os conflitos'))
    expect(calls).toEqual([])
  })

  it('não considera publicada uma resposta que continua em outro estado', async () => {
    stubApi(() => ({ body: escala('validada') }))
    const { onPublished } = montar(escala())

    await userEvent.setup().click(button('Confirmar publicação'))

    expect((await screen.findByRole('alert')).textContent).toContain('A API não confirmou a publicação')
    expect(onPublished).not.toHaveBeenCalled()
  })
})

describe('GenerateScaleDialog', () => {
  const setor = (id: string, nome: string, ativo = true) => ({ id, nome, ativo, plantao24h: { enfermeiros: 1, tecnicos: 1 } })
  const backend = (existentes: ScaleDetail[], geracao: { status?: number; body?: unknown } = { body: escala('rascunho') }) =>
    stubApi(({ path, method }: ApiCall) => {
      if (path === '/setores') return { body: [setor('s1', 'UTI'), setor('s2', 'Emergência'), setor('s3', 'Desativado', false)] }
      if (method === 'GET') return { body: existentes }
      return geracao
    })
  const montar = () => {
    const props = { onClose: vi.fn(), onGenerated: vi.fn(), onGeneratingChange: vi.fn() }
    render(<GenerateScaleDialog initialDate={new Date(2027, 2, 15)} {...props} />)
    return props
  }
  const pronto = () => waitFor(() => expect(button('Gerar Escala').disabled).toBe(false))
  const geracoes = (calls: ApiCall[]) => calls.filter((c) => c.method === 'POST')

  it('gera o mês completo apenas para os setores ativos selecionados', async () => {
    const calls = backend([])
    const { onGenerated, onGeneratingChange } = montar()
    const user = userEvent.setup()
    await pronto()

    expect(screen.queryByRole('checkbox', { name: 'Desativado' })).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: 'Emergência' }))
    await user.click(button('Gerar Escala'))

    await waitFor(() => expect(onGenerated).toHaveBeenCalledTimes(1))
    expect(geracoes(calls)).toEqual([{
      method: 'POST', path: '/escalas/gerar',
      body: { ano: 2027, mes: 3, operacaoId: expect.any(String), setorIds: ['s1'], substituirRascunho: false },
    }])
    expect(onGeneratingChange.mock.calls).toEqual([[true], [false]])
  })

  it('bloqueia a geração sem nenhum setor selecionado', async () => {
    backend([])
    montar()
    const user = userEvent.setup()
    await pronto()

    await user.click(screen.getByRole('checkbox', { name: 'UTI' }))
    await user.click(screen.getByRole('checkbox', { name: 'Emergência' }))

    expect(button('Gerar Escala').disabled).toBe(true)
    expect(screen.getByText('Selecione ao menos um setor.')).toBeTruthy()
  })

  it('só substitui um rascunho existente depois da confirmação', async () => {
    const calls = backend([escala('rascunho')])
    montar()
    const user = userEvent.setup()
    const confirmacao = await screen.findByRole('checkbox', { name: /Substituir o conteúdo da escala existente/ })
    await screen.findByRole('checkbox', { name: 'UTI' })

    expect(button('Gerar Escala').disabled).toBe(true)
    await user.click(confirmacao)
    await pronto()
    await user.click(button('Gerar Escala'))

    await waitFor(() => expect(geracoes(calls)).toHaveLength(1))
    expect(geracoes(calls)[0].body).toMatchObject({ substituirRascunho: true })
  })

  it('nunca oferece substituir uma escala publicada', async () => {
    backend([escala('publicada')])
    montar()

    expect((await screen.findByRole('alert')).textContent).toContain('Escalas publicadas ou finalizadas não são substituídas')
    await screen.findByRole('checkbox', { name: 'UTI' })
    expect(screen.queryByRole('checkbox', { name: /Substituir/ })).toBeNull()
    expect(button('Gerar Escala').disabled).toBe(true)
  })

  it('mostra os motivos devolvidos pelo servidor quando a geração falha', async () => {
    backend([], { status: 422, body: { message: 'Dados insuficientes para gerar a escala.', erros: ['Não há profissionais ativos.'] } })
    const { onGenerated, onGeneratingChange } = montar()
    await pronto()

    await userEvent.setup().click(button('Gerar Escala'))

    expect((await screen.findByRole('alert')).textContent).toBe('Dados insuficientes para gerar a escala. Não há profissionais ativos.')
    expect(onGenerated).not.toHaveBeenCalled()
    expect(onGeneratingChange).toHaveBeenLastCalledWith(false)
  })
})

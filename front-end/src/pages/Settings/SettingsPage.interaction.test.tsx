// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../../test/stubApi'
import { SettingsPage } from './SettingsPage'
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from './types'
import { normalizeSettings } from './useSettings'

// Março de 2027 tem 31 dias: as cargas usam as chaves "_31".
const remoto = (limiteTrocas = 4) => ({
  limiteTrocas,
  maxExtrasConcursado: 3,
  maxExtrasClt: 1,
  cargas: { concursado_31: { plantoes24h: 7, plantoes12h: 0 }, clt_31: { plantoes24h: 5, plantoes12h: 2 } },
})
const botao = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const valorDe = (rotulo: string) => screen.getByRole('group', { name: rotulo }).textContent
const carregada = () => waitFor(() => expect(screen.queryByText('Carregando configurações...')).toBeNull())

describe('SettingsPage', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2027, 2, 10, 12))
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('carrega as regras do mês atual e só habilita Descartar quando há alteração', async () => {
    const calls = stubApi(() => ({ body: remoto() }))
    render(<SettingsPage />)
    expect(botao('Salvar configurações').disabled).toBe(true)
    await carregada()
    const user = userEvent.setup()

    expect(calls[0].path).toBe('/configuracoes?ano=2027&mes=03')
    expect(valorDe('Limite por profissional')).toBe('4')
    expect(valorDe('Plantões regulares de 24h para concursado')).toBe('7')
    expect(botao('Descartar').disabled).toBe(true)

    await user.click(botao('Aumentar Limite por profissional'))
    expect(valorDe('Limite por profissional')).toBe('5')
    await user.click(botao('Descartar'))
    expect(valorDe('Limite por profissional')).toBe('4')
    expect(calls).toHaveLength(1)
  })

  it('salva limites e cargas no servidor e as preferências locais no navegador', async () => {
    const calls = stubApi(({ method }) => ({ body: remoto(method === 'PATCH' ? 5 : 4) }))
    render(<SettingsPage />)
    await carregada()
    const user = userEvent.setup()

    await user.click(botao('Aumentar Limite por profissional'))
    await user.click(screen.getByRole('switch', { name: 'Notificar ao publicar' }))
    await user.click(botao('Salvar configurações'))

    expect(await screen.findByText('Configurações salvas com sucesso')).toBeTruthy()
    expect(calls[1]).toEqual({
      method: 'PATCH',
      path: '/configuracoes/limites?ano=2027&mes=03',
      body: {
        limiteTrocas: 5,
        maxExtrasConcursado: 3,
        maxExtrasClt: 1,
        cargas: [
          { vinculo: 'concursado', diasMes: 31, plantoes24h: 7, plantoes12h: 0 },
          { vinculo: 'clt', diasMes: 31, plantoes24h: 5, plantoes12h: 2 },
        ],
      },
    })
    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)!)).toMatchObject({ swapLimitPerProfessional: 5, notifyOnPublication: false })
    expect(botao('Descartar').disabled).toBe(true)
  })

  it('quando o salvamento falha mantém a alteração pendente e não grava no navegador', async () => {
    stubApi(({ method }) => (method === 'PATCH' ? { status: 400, body: { message: 'Limite inválido.' } } : { body: remoto() }))
    render(<SettingsPage />)
    await carregada()
    const user = userEvent.setup()

    await user.click(botao('Aumentar Limite por profissional'))
    await user.click(botao('Salvar configurações'))

    expect(await screen.findByText('Limite inválido.')).toBeTruthy()
    expect(valorDe('Limite por profissional')).toBe('5')
    expect(botao('Descartar').disabled).toBe(false)
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBeNull()
  })

  it('com falha no carregamento impede salvar por cima do servidor e permite tentar de novo', async () => {
    let falhar = true
    const calls = stubApi(() => (falhar ? { status: 500, body: { message: 'Erro interno do servidor.' } } : { body: remoto() }))
    render(<SettingsPage />)

    expect((await screen.findByRole('alert')).textContent).toContain('Erro interno do servidor.')
    expect(botao('Salvar configurações').disabled).toBe(true)

    falhar = false
    await userEvent.setup().click(botao('Tentar novamente'))
    await carregada()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(botao('Salvar configurações').disabled).toBe(false)
    expect(calls.every((c) => c.method === 'GET')).toBe(true)
  })

  it('ignora armazenamento local corrompido', async () => {
    localStorage.setItem(SETTINGS_STORAGE_KEY, '{isto não é json')
    stubApi(() => ({ body: remoto() }))
    render(<SettingsPage />)
    await carregada()
    expect(valorDe('Limite por profissional')).toBe('4')
  })
})

describe('normalizeSettings', () => {
  it('completa valores ausentes com os padrões', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS)
  })

  it.each([
    [-3, 0],
    [2.9, 2],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
  ])('converte o limite %s em %s (inteiro não negativo)', (entrada, esperado) => {
    expect(normalizeSettings({ swapLimitPerProfessional: entrada }).swapLimitPerProfessional).toBe(esperado)
  })

  it('preserva preferências desligadas', () => {
    expect(normalizeSettings({ requireCoordinatorApproval: false, notifyOnPublication: false })).toMatchObject({
      requireCoordinatorApproval: false,
      notifyOnPublication: false,
    })
  })
})

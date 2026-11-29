// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../../test/stubApi'
import { LoginPage } from './LoginPage'

const usuario = { id: 'u1', nome: 'Ana', email: 'ana@nurseflow.test', perfil: 'tecnico' }

async function preencher(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('E-mail profissional'), 'ana@nurseflow.test')
  await user.type(screen.getByLabelText('Senha'), 'senha-secreta')
}

describe('LoginPage', () => {
  beforeEach(() => sessionStorage.clear())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('entra com o perfil escolhido, guarda o token na sessão e entrega o usuário', async () => {
    const calls = stubApi(() => ({ body: { accessToken: 'token-123', usuario } }))
    const onLogin = vi.fn()
    const user = userEvent.setup()
    render(<LoginPage onLogin={onLogin} />)

    await user.click(screen.getByRole('button', { name: /Técnico/ }))
    await preencher(user)
    await user.click(screen.getByRole('button', { name: 'Entrar' }))

    await waitFor(() => expect(onLogin).toHaveBeenCalledWith(usuario))
    expect(calls).toEqual([
      { method: 'POST', path: '/auth/login', body: { email: 'ana@nurseflow.test', senha: 'senha-secreta', perfil: 'tecnico' } },
    ])
    expect(sessionStorage.getItem('nurseflow.token')).toBe('token-123')
  })

  it('usa Coordenação quando nenhum perfil é trocado', async () => {
    const calls = stubApi(() => ({ body: { accessToken: 't', usuario } }))
    const user = userEvent.setup()
    render(<LoginPage onLogin={vi.fn()} />)
    await preencher(user)
    await user.click(screen.getByRole('button', { name: 'Entrar' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toMatchObject({ perfil: 'coordenacao' })
  })

  it.each([
    [401, 'E-mail, senha ou perfil inválidos.'],
    [403, 'Profissional desativado. Procure a Coordenação.'],
    [429, 'Acesso temporariamente bloqueado.'],
  ])('mostra a mensagem do servidor (%i) sem autenticar', async (status, message) => {
    stubApi(() => ({ status, body: { message } }))
    const onLogin = vi.fn()
    const user = userEvent.setup()
    render(<LoginPage onLogin={onLogin} />)
    await preencher(user)
    await user.click(screen.getByRole('button', { name: 'Entrar' }))

    expect((await screen.findByRole('status')).textContent).toBe(message)
    expect(onLogin).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('nurseflow.token')).toBeNull()
  })

  it('não envia o formulário vazio', async () => {
    const calls = stubApi(() => ({}))
    const user = userEvent.setup()
    render(<LoginPage onLogin={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Entrar' }))
    expect(calls).toEqual([])
  })

  it('orienta a procurar a Coordenação para recuperar a senha, sem chamar a API, e é acessível', async () => {
    const calls = stubApi(() => ({}))
    const { container } = render(<LoginPage onLogin={vi.fn()} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Esqueci minha senha' }))

    expect(screen.getByRole('status').textContent).toContain('Entre em contato com a coordenação')
    expect(calls).toEqual([])
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
    expect(result.violations.map((violation) => violation.id)).toEqual([])
  })
})

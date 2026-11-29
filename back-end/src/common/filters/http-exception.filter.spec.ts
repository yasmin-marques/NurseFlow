import { jest } from '@jest/globals';
import {
  type ArgumentsHost,
  BadRequestException,
  ConflictException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AllExceptionsFilter } from './http-exception.filter';

function capturar(excecao: unknown) {
  let status = 0;
  let corpo: Record<string, unknown> = {};
  const response = {
    status(codigo: number) {
      status = codigo;
      return { json: (dados: Record<string, unknown>) => void (corpo = dados) };
    },
  };
  const host = {
    switchToHttp: () => ({ getRequest: () => ({ url: '/rota' }), getResponse: () => response }),
  } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(excecao, host);
  return { status, corpo };
}

describe('AllExceptionsFilter', () => {
  let log: jest.SpiedFunction<Logger['error']>;

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('padroniza uma exceção HTTP simples, com caminho e data', () => {
    const { status, corpo } = capturar(new ConflictException('Já existe.'));
    expect(status).toBe(409);
    expect(corpo).toMatchObject({ statusCode: 409, error: 'conflict', message: 'Já existe.', path: '/rota' });
    expect(Number.isNaN(Date.parse(corpo.timestamp as string))).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it('move a lista de erros de validação para details', () => {
    const { corpo } = capturar(new BadRequestException(['nome obrigatório', 'CPF inválido']));
    expect(corpo).toMatchObject({ message: 'Dados inválidos.', details: ['nome obrigatório', 'CPF inválido'] });
  });

  it('preserva dados adicionais sem permitir que sobrescrevam o status', () => {
    const { status, corpo } = capturar(
      new UnprocessableEntityException({ message: 'Recusado.', erros: ['x'], statusCode: 200, error: 'falso' }),
    );
    expect(status).toBe(422);
    expect(corpo).toMatchObject({ statusCode: 422, error: 'unprocessable entity', message: 'Recusado.', erros: ['x'] });
  });

  it('traduz chave duplicada do MongoDB para 409 sem revelar o valor', () => {
    const { status, corpo } = capturar({ code: 11000, keyValue: { cpf: '52998224725' } });
    expect(status).toBe(409);
    expect(corpo.message).toBe('Registro já cadastrado.');
    expect(JSON.stringify(corpo)).not.toContain('52998224725');
  });

  it.each([new Error('conexão recusada em mongodb://usuario:segredo@host'), 'texto solto'])(
    'não vaza detalhes de um erro inesperado (%p) e registra no log',
    (excecao) => {
      const { status, corpo } = capturar(excecao);
      expect(status).toBe(500);
      expect(corpo.message).toBe('Erro interno do servidor.');
      expect(JSON.stringify(corpo)).not.toMatch(/segredo|solto/);
      expect(log).toHaveBeenCalled();
    },
  );

  it('registra a regra violada (código 121) sem os valores dos documentos', () => {
    capturar({
      code: 121,
      errInfo: {
        failingDocumentId: 'id-secreto',
        details: { rules: [{ propertyName: 'cpf', consideredValue: '52998224725', failingDocumentId: 'id-secreto' }] },
      },
    });
    const registrado = log.mock.calls.map((chamada) => String(chamada[0])).join('\n');
    expect(registrado).toContain('propertyName');
    expect(registrado).not.toMatch(/52998224725|id-secreto|consideredValue/);
  });
});

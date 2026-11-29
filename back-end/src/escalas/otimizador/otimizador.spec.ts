/** Cliente HTTP do otimizador contra um servidor local real (falhas de rede, status e contrato). */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BadGatewayException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { jest } from '@jest/globals';
import type { AppConfig } from '../../config/configuration';
import { OtimizadorHttp, type ProblemaOtimizacao } from './otimizador';

const solucao = {
  versao_contrato: 6,
  capacidades: ['alocacoes_fixas'],
  alocacoes: [],
  descobertos: [],
  estatisticas: { status: 'OPTIMAL' },
};
const problema = { versao_contrato: 6, operacao_id: 'op-1', ano: 2031 } as unknown as ProblemaOtimizacao;

describe('OtimizadorHttp', () => {
  let server: Server;
  let url: string;
  let recebidas: { metodo?: string; caminho?: string; corpo: string }[];
  let responder: (res: ServerResponse, req: IncomingMessage) => void;

  const cliente = (opcoes: { url?: string; timeoutMs?: number } = {}) =>
    new OtimizadorHttp({ get: () => ({ url, timeoutMs: 2000, ...opcoes }) } as unknown as ConfigService<AppConfig, true>);
  const json = (corpo: unknown, status = 200) => (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(corpo));
  };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    server = createServer((req, res) => {
      let corpo = '';
      req.on('data', (parte) => (corpo += parte));
      req.on('end', () => {
        recebidas.push({ metodo: req.method, caminho: req.url, corpo });
        responder(res, req);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    recebidas = [];
    responder = json(solucao);
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    jest.restoreAllMocks();
  });

  /** Porta sem ninguém escutando. */
  const urlInacessivel = async () => {
    const temporario = createServer();
    await new Promise<void>((resolve) => temporario.listen(0, '127.0.0.1', resolve));
    const porta = (temporario.address() as AddressInfo).port;
    await new Promise((resolve) => temporario.close(resolve));
    return `http://127.0.0.1:${porta}`;
  };

  describe('resolver', () => {
    it('envia o problema para /otimizar (mesmo com barra final na URL) e devolve a solução', async () => {
      await expect(cliente({ url: `${url}/` }).resolver(problema)).resolves.toEqual(solucao);
      expect(recebidas).toHaveLength(1);
      expect(recebidas[0]).toMatchObject({ metodo: 'POST', caminho: '/otimizar' });
      expect(JSON.parse(recebidas[0].corpo)).toEqual(problema);
    });

    it.each([
      ['resposta nula', null, /resposta inválida/],
      ['sem a capacidade de alocações fixas', { ...solucao, capacidades: [] }, /alocações fixas/],
      ['capacidades ausentes', { ...solucao, capacidades: undefined }, /alocações fixas/],
      ['sem alocações', { ...solucao, alocacoes: undefined }, /incompleta/],
      ['sem descobertos', { ...solucao, descobertos: undefined }, /incompleta/],
      ['sem estatísticas', { ...solucao, estatisticas: undefined }, /incompleta/],
    ])('recusa com 502 uma solução inválida: %s', async (_caso, corpo, mensagem) => {
      responder = json(corpo);
      const erro = await cliente().resolver(problema).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(BadGatewayException);
      expect((erro as Error).message).toMatch(mensagem);
    });

    it('converte um erro HTTP do otimizador em 502 sem repassar o detalhe interno', async () => {
      responder = json({ detail: 'stacktrace interno' }, 503);
      const erro = await cliente().resolver(problema).catch((e: unknown) => e);
      expect(erro).toBeInstanceOf(BadGatewayException);
      expect((erro as Error).message).toBe('O serviço de otimização falhou (HTTP 503).');
    });

    it('responde 503 quando o serviço está inacessível', async () => {
      await expect(cliente({ url: await urlInacessivel() }).resolver(problema)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('responde 503 quando o tempo limite estoura', async () => {
      responder = () => undefined;
      await expect(cliente({ timeoutMs: 50 }).resolver(problema)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('propaga o cancelamento do chamador sem mascará-lo como indisponibilidade', async () => {
      const controle = new AbortController();
      responder = () => controle.abort();
      const erro = await cliente().resolver(problema, controle.signal).catch((e: unknown) => e);
      expect((erro as Error).name).toBe('AbortError');
    });
  });

  describe('cancelar', () => {
    it('envia DELETE com o identificador codificado', async () => {
      responder = json({ cancelamentoSolicitado: true });
      await cliente().cancelar('id/com espaço');
      expect(recebidas[0]).toMatchObject({ metodo: 'DELETE', caminho: '/operacoes/id%2Fcom%20espa%C3%A7o' });
    });

    it('responde 502 quando o otimizador recusa o cancelamento', async () => {
      responder = json({}, 422);
      await expect(cliente().cancelar('op-1')).rejects.toBeInstanceOf(BadGatewayException);
    });

    it('responde 503 quando não consegue confirmar o cancelamento', async () => {
      await expect(cliente({ url: await urlInacessivel() }).cancelar('op-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });
});

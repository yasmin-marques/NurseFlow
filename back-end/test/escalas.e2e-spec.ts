import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import mongoose from 'mongoose';
import request from 'supertest';
import { configurarApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { OtimizadorEscala, type ProblemaOtimizacao, type SolucaoOtimizacao } from '../src/escalas/otimizador/otimizador';
import { TipoUsuario } from '../src/usuarios/schemas/usuario.schema';
import { UsuariosService } from '../src/usuarios/usuarios.service';
import { aplicarMigrations, type BancoDeTeste, iniciarBanco } from './helpers';

const SENHA = 'senha-de-teste-123';

/** Dublê do otimizador: registra o problema recebido e aloca, em cada setor, o 1º enfermeiro DAQUELE setor (setor fixo). */
class OtimizadorFalso extends OtimizadorEscala {
  problemas: ProblemaOtimizacao[] = [];
  falhar = false;
  duplicarVinculo = false;
  respeitarFixas = false;
  respostaIncompativel = false;
  /** Simula um otimizador defeituoso que aloca o enfermeiro fora do seu setor fixo. */
  alocarForaDoSetor = false;
  bloquear = false;
  private liberar?: () => void;
  cancelamentos: string[] = [];
  private sinalInicio?: () => void;

  aguardarInicio(timeoutMs = 10000) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('O otimizador simulado não iniciou dentro do limite esperado.')), timeoutMs);
      this.sinalInicio = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async resolver(problema: ProblemaOtimizacao, signal?: AbortSignal): Promise<SolucaoOtimizacao> {
    this.problemas.push(structuredClone(problema));
    this.sinalInicio?.();
    this.sinalInicio = undefined;
    if (this.bloquear) {
      await new Promise<void>((resolve, reject) => {
        this.liberar = resolve;
        const cancelar = () => reject(new Error('Geração interrompida pelo teste.'));
        if (signal?.aborted) cancelar();
        else signal?.addEventListener('abort', cancelar, { once: true });
      });
      this.liberar = undefined;
    }
    if (this.respostaIncompativel) {
      return { versao_contrato: 1, capacidades: [], alocacoes: [], descobertos: [], estatisticas: {} } as unknown as SolucaoOtimizacao;
    }
    const enf = problema.profissionais.find((p) => p.formacao === 'enfermeiro')!;
    const alocacoes: SolucaoOtimizacao['alocacoes'] = problema.setores.flatMap((s, indice) => {
      const doSetor = this.alocarForaDoSetor ? enf : problema.profissionais.find((p) => p.formacao === 'enfermeiro' && p.setor_id === s.id);
      return doSetor
        ? [{ profissional_id: doSetor.id, setor_id: s.id, dia: 1 + indice * 4, opcao: '24h' as const, extra: false }]
        : [];
    });
    if (this.duplicarVinculo) alocacoes.push({ ...alocacoes[0] });
    if (alocacoes[0]) alocacoes.push({ ...alocacoes[0], dia: 21, extra: true });
    if (this.respeitarFixas) {
      for (const fixa of problema.alocacoes_fixas) {
        alocacoes.push({
          profissional_id: fixa.profissional_id,
          setor_id: fixa.setor_id,
          dia: fixa.dia,
          opcao: fixa.opcao,
          extra: true,
          extra_id: fixa.extra_id,
        });
      }
    }
    return Promise.resolve({
      versao_contrato: 6,
      capacidades: ['alocacoes_fixas'],
      alocacoes,
      descobertos: [{ setor_id: problema.setores[0].id, dia: 2, turno: 'noturno', funcao: 'tecnicos', necessario: 1, alocado: 0, faltam: 1 }],
      estatisticas: {
        status: 'OPTIMAL',
        otimo: true,
        objetivo: 1,
        melhor_limite: 1,
        tempo_segundos: 0.1,
        total_alocacoes: alocacoes.length,
        total_descobertos: 1,
        cargas: problema.profissionais.map((p) => ({
          profissional_id: p.id,
          plantoes_24h: p.id === enf.id ? alocacoes.length : 0,
          plantoes_12h: 0,
          extras: p.id === enf.id ? 1 : 0,
          faltam_24h: p.id === enf.id ? 0 : p.carga_24h,
          faltam_12h: 0,
        })),
      },
    });
  }

  liberarSolver() {
    this.liberar?.();
  }

  async cancelar(operacaoId: string) {
    this.cancelamentos.push(operacaoId);
  }
}

describe('Geração automática de escalas (e2e)', () => {
  let banco: BancoDeTeste;
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let mongo: mongoose.mongo.MongoClient;
  let tokenCoord: string;
  let tokenEnf: string;
  let idUsuarioCoord: string;
  let idEnf: string;
  let idTec: string;
  const otimizador = new OtimizadorFalso();

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const login = async (email: string, perfil?: string) =>
    (await http.post('/auth/login').send({ email, senha: SENHA, perfil }).expect(200)).body.accessToken as string;
  const colecao = (nome: string) => mongo.db().collection(nome);
  const gerar = (corpo: object, token = tokenCoord) => http.post('/escalas/gerar').set(auth(token)).send(corpo);
  /** Define o setor fixo dos dois profissionais de teste (direto no banco: é preparação de cenário). */
  const atribuirSetor = (setorId: string) =>
    colecao('profissionaisDaSaude').updateMany(
      { _id: { $in: [idEnf, idTec].map((id) => new mongoose.Types.ObjectId(id)) } },
      { $set: { setorId: new mongoose.Types.ObjectId(setorId) } },
    );
  const configurarCargas = (ano: number, mes: number, plantoes24h: number, diasMes = 31) =>
    http.put(`/configuracoes/cargas?ano=${ano}&mes=${mes}`).set(auth(tokenCoord)).send({ vinculo: 'clt', diasMes, plantoes24h, plantoes12h: 0 });
  /** Insere programação legada/pré-existente para testar sua conciliação na geração.
   * A API atual só permite cadastrar extras após a publicação da escala do período. */
  const programarExtraFixture = async (dados: { data: string; setorId: string; substitutoId: string }) => {
    const _id = new mongoose.Types.ObjectId();
    await colecao('extrasProgramados').insertOne({
      _id,
      data: dados.data,
      opcao: '12d',
      setorId: new mongoose.Types.ObjectId(dados.setorId),
      funcao: 'enfermeiro',
      substitutoId: new mongoose.Types.ObjectId(dados.substitutoId),
      motivo: 'reforco',
      situacao: 'programado',
      escalaId: null,
      plantaoId: null,
      plantaoProfissionalId: null,
      revisao: 1,
      criadoPor: new mongoose.Types.ObjectId(idUsuarioCoord),
      atualizadoPor: null,
      canceladoPor: null,
      canceladoEm: null,
      justificativaCancelamento: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return _id.toString();
  };

  beforeAll(async () => {
    banco = await iniciarBanco('nurseflow_escalas');
    await aplicarMigrations(banco.uri);
    process.env.MONGODB_URI = banco.uri;
    process.env.JWT_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
    process.env.PROFISSIONAL_SENHA_PADRAO = SENHA;

    const { AppModule } = await import('../src/app.module.js');
    const modulo = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OtimizadorEscala)
      .useValue(otimizador)
      .compile();
    app = modulo.createNestApplication();
    configurarApp(app);
    await app.init();
    http = request(app.getHttpServer());
    mongo = new mongoose.mongo.MongoClient(banco.uri);

    const usuarios = app.get(UsuariosService);
    const coord = await usuarios.criar({
      nome: 'Coordenação',
      email: 'coordenacao@nurseflow.com',
      cpf: '11144477735',
      senha: await AuthService.gerarHashSenha(SENHA),
      tipoUsuario: TipoUsuario.ADMINISTRADOR,
    });
    idUsuarioCoord = coord._id.toString();
    await usuarios.criarAdministrador(coord._id);
    tokenCoord = await login('coordenacao@nurseflow.com', 'coordenacao');

    // Setor fixo é obrigatório no cadastro: cria um setor de partida e o inativa (os testes atribuem os setores
    // desejados com `atribuirSetor`, e a geração ignora profissionais cujo setor está fora do escopo).
    const quantitativoBase = { enfermeiros: 0, tecnicos: 0 };
    const setorBase = (await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'Setor de partida', plantao24h: quantitativoBase }).expect(201)).body.id as string;
    const criar = async (nome: string, cpf: string, coren: string, formacao: string, email: string) =>
      (
        await http
          .post('/profissionais')
          .set(auth(tokenCoord))
          .send({ nome, cpf, coren, formacao, tipoVinculo: 'clt', email, setorId: setorBase })
          .expect(201)
      ).body.id as string;
    idEnf = await criar('Ana Souza', '529.982.247-25', 'COREN-CE 111111', 'enfermeiro', 'ana@nurseflow.com');
    idTec = await criar('Rafael Lima', '390.533.447-05', 'COREN-CE 222222', 'tecnico', 'rafael@nurseflow.com');
    // Só inativa depois dos cadastros: o backend recusa vincular profissional a setor inativo.
    await http.patch(`/setores/${setorBase}/inativar`).set(auth(tokenCoord)).expect(200);
    tokenEnf = await login('ana@nurseflow.com');
  });

  afterAll(async () => {
    await mongo?.close();
    await app?.close();
    await banco?.parar();
  });

  describe('consulta, criação e remoção manual', () => {
    it('restringe listagem, criação e remoção à Coordenação', async () => {
      await http.get('/escalas?ano=2027&mes=1').expect(401);
      await http.get('/escalas?ano=2027&mes=1').set(auth(tokenEnf)).expect(403);
      await http.post('/escalas').send({ ano: 2027, mes: 1 }).expect(401);
      await http.post('/escalas').set(auth(tokenEnf)).send({ ano: 2027, mes: 1 }).expect(403);
      await http.delete('/escalas/64b7f0f0f0f0f0f0f0f0f0f0').set(auth(tokenEnf)).send({ confirmar: true }).expect(403);
    });

    it('lista períodos vazios, cria rascunho sem duplicidade e remove todo o conteúdo relacionado após confirmação', async () => {
      await http.get('/escalas?ano=2027&mes=13').set(auth(tokenCoord)).expect(400);
      const vazio = await http.get('/escalas?ano=2027&mes=1').set(auth(tokenCoord)).expect(200);
      expect(vazio.body).toEqual([]);

      const setor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({ nome: 'Setor de teste de remoção', plantao24h: { enfermeiros: 1, tecnicos: 1 } })
        .expect(201);
      const criada = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2027, mes: 1 }).expect(201);
      const escalaId = criada.body.escala.id as string;
      expect(criada.body.escala).toMatchObject({ ano: 2027, mes: 1, status: 'rascunho' });
      expect(criada.body.plantoes).toEqual([]);
      expect(criada.body.cobertura).toMatchObject({ posicoesExigidas: expect.any(Number), posicoesPreenchidas: 0, percentual: 0 });

      const listada = await http.get('/escalas?ano=2027&mes=1').set(auth(tokenCoord)).expect(200);
      expect(listada.body.map((item: { escala: { id: string } }) => item.escala.id)).toEqual([escalaId]);
      await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2027, mes: 1 }).expect(409);

      const plantaoId = new mongoose.Types.ObjectId();
      await colecao('plantoes').insertOne({
        _id: plantaoId,
        escalaId: new mongoose.Types.ObjectId(escalaId),
        setorId: new mongoose.Types.ObjectId(setor.body.id),
        data: new Date(Date.UTC(2027, 0, 1)),
        horarioInicio: '07:00',
        horarioFim: '19:00',
        duracaoHoras: 12,
        tipo: 'regular',
      });
      await colecao('profissionaisRelacionados').insertOne({
        plantaoId,
        profissionalId: new mongoose.Types.ObjectId(idEnf),
        funcao: 'enfermeiro',
      });

      const revisaoEsperada = criada.body.escala.revisao as number;
      await http
        .delete(`/escalas/${escalaId}`)
        .set(auth(tokenCoord))
        .send({ confirmar: false, revisaoEsperada })
        .expect(400);
      expect(await colecao('escalas').countDocuments({ _id: new mongoose.Types.ObjectId(escalaId) })).toBe(1);
      await http
        .delete(`/escalas/${escalaId}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada })
        .expect(204);
      expect(await colecao('escalas').countDocuments({ _id: new mongoose.Types.ObjectId(escalaId) })).toBe(0);
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaId) })).toBe(0);
      expect(await colecao('profissionaisRelacionados').countDocuments({ plantaoId })).toBe(0);
      await http
        .delete(`/escalas/${escalaId}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada })
        .expect(404);
      await http.patch(`/setores/${setor.body.id}/inativar`).set(auth(tokenCoord)).expect(200);
    });
  });

  describe('autorização e validação', () => {
    it('exige autenticação e perfil de Coordenação', async () => {
      await http.post('/escalas/gerar').send({ mes: 10, ano: 2026 }).expect(401);
      await gerar({ mes: 10, ano: 2026 }, tokenEnf).expect(403);
    });

    it('rejeita mês/ano inválidos', async () => {
      await gerar({ mes: 13, ano: 2026 }).expect(400);
      await gerar({ mes: 10, ano: 0 }).expect(400);
      await gerar({ mes: 10 }).expect(400);
    });

    it('responde 422 quando faltam setores, mesmo com as cargas padrão provisionadas', async () => {
      const res = await gerar({ mes: 10, ano: 2026 }).expect(422);
      expect(res.body.erros.join(' ')).toMatch(/setores ativos/);
      expect(otimizador.problemas).toHaveLength(0);
      expect(await colecao('escalas').countDocuments()).toBe(0);
    });
  });

  describe('geração como rascunho', () => {
    let setorA: string;
    let setorB: string;
    let escalaId: string;
    let plantaoManualId: string;
    let idEnfB: string;
    let idTecB: string;

    beforeAll(async () => {
      const plantao24h = { enfermeiros: 1, tecnicos: 1 };
      setorA = (await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'UTI', plantao24h }).expect(201)).body.id;
      setorB = (await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'Emergência', plantao24h }).expect(201)).body.id;
      await atribuirSetor(setorA); // Ana e Rafael (profissionais de teste) pertencem à UTI
      // Cada setor precisa de efetivo próprio (setor fixo): uma enfermeira e um técnico dedicados à Emergência.
      idEnfB = (
        await http
          .post('/profissionais')
          .set(auth(tokenCoord))
          .send({ nome: 'Bia Emergência', cpf: '12345678062', coren: 'COREN-CE 333333', formacao: 'enfermeiro', tipoVinculo: 'clt', email: 'bia@nurseflow.com', setorId: setorB })
          .expect(201)
      ).body.id as string;
      idTecB = (
        await http
          .post('/profissionais')
          .set(auth(tokenCoord))
          .send({ nome: 'Teo Emergência', cpf: '98765432029', coren: 'COREN-CE 444444', formacao: 'tecnico', tipoVinculo: 'clt', email: 'teo@nurseflow.com', setorId: setorB })
          .expect(201)
      ).body.id as string;
      await http.patch('/configuracoes/limites?ano=2026&mes=10').set(auth(tokenCoord)).send({
        maxExtras: 2,
        maxExtrasConcursado: 2,
        maxExtrasClt: 2,
        limitePlantoes: 10,
      }).expect(200);
      await configurarCargas(2026, 10, 8).expect(200);
    });

    it('usa as configurações do banco, grava como rascunho e devolve plantões, pendências e conflitos', async () => {
      await http
        .post(`/profissionais/${idEnf}/restricoes`)
        .set(auth(tokenCoord))
        .send({ tipo: 'ferias', inicio: '2026-10-10T00:00:00.000Z', fim: '2026-10-12T23:59:59.999Z' })
        .expect(201);

      const res = await gerar({ mes: 10, ano: 2026 }).expect(201);
      escalaId = res.body.escala.id;

      const problema = otimizador.problemas.at(-1)!;
      expect(problema.dias_mes).toBe(31);
      const ana = problema.profissionais.find((p) => p.id === idEnf)!;
      expect(ana).toMatchObject({ carga_24h: 8, carga_12h: 0, max_extras: 2, max_plantoes: 10, dias_bloqueados: [10, 11, 12] });
      expect(problema.setores.map((s) => s.nome)).toEqual(['Emergência', 'UTI']);

      expect(res.body.escala).toMatchObject({ mes: 10, ano: 2026, status: 'rascunho' });
      expect(res.body.configuracaoUtilizada).toMatchObject({ maxExtras: 2, limitePlantoes: 10, cargas: { clt_31: { plantoes24h: 8 } } });
      expect(res.body.plantoes).toHaveLength(3);
      expect(res.body.plantoes.filter((p: { tipo: string }) => p.tipo === 'extra')).toHaveLength(1);
      expect(res.body.plantoes[0]).toMatchObject({ horarioInicio: '07:00', horarioFim: '07:00', duracaoHoras: 24 });
      // Cada plantão só tem profissionais do próprio setor (setor fixo): Ana é da UTI, Bia da Emergência.
      const plantaoDaUti = res.body.plantoes.find((p: { setor: { id: string } }) => p.setor.id === setorA);
      const plantaoDaEmergencia = res.body.plantoes.find((p: { setor: { id: string }; tipo: string }) => p.setor.id === setorB && p.tipo === 'regular');
      expect(plantaoDaEmergencia.profissionais.map((p: { id: string }) => p.id)).toEqual([idEnfB]);
      expect(plantaoDaEmergencia.profissionais[0].lideranca).toBe(false);
      expect(plantaoDaUti.profissionais[0]).toMatchObject({
        id: idEnf,
        nome: 'Ana Souza',
        formacao: 'enfermeiro',
        lideranca: false,
        origemCobertura: 'regular',
      });
      // As pendências são recalculadas a partir do que foi persistido (não da lista do solver):
      // 31 dias x 2 turnos x 2 funções x 2 setores = 248 posições, menos 3 plantões de 24h (2 turnos cada).
      expect(res.body.pendencias).toHaveLength(242);
      expect(res.body.pendencias).toContainEqual(
        expect.objectContaining({ setor: 'Emergência', data: '2026-10-01', turno: 'diurno', funcao: 'tecnicos', faltam: 1 }),
      );
      expect(res.body.pendencias).not.toContainEqual(
        expect.objectContaining({ setor: 'Emergência', data: '2026-10-01', funcao: 'enfermeiros' }),
      );
      expect(res.body.conflitos).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tipo: 'INDISPONIBILIDADE', profissionalId: idEnf, motivo: 'ferias', dias: [10, 11, 12] }),
        ]),
      );
      expect(res.body.conflitos).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ tipo: 'CARGA_ABAIXO_DO_ESPERADO', profissionalId: idTec })]),
      );

      const salva = await colecao('escalas').findOne({ ano: 2026, mes: 10 });
      expect(salva?.status).toBe('rascunho');
      expect(await colecao('plantoes').countDocuments({ escalaId: salva?._id })).toBe(3);
      expect(await colecao('profissionaisRelacionados').countDocuments()).toBe(3);
    });

    it('restringe geração aos setores solicitados e rejeita setores indisponíveis', async () => {
      await configurarCargas(2026, 9, 7, 30).expect(200);
      const gerada = await gerar({ ano: 2026, mes: 9, setorIds: [setorA] }).expect(201);
      const problema = otimizador.problemas.at(-1)!;
      expect(problema.setores.map((setor) => setor.id)).toEqual([setorA]);
      expect(problema.setores[0].plantao24h.enfermeiros).toBe(1);
      // O otimizador recebe só o setor pedido, mas os metadados e a cobertura gravados
      // consideram todos os setores ativos (EscalaGeracaoService.gravar).
      expect([...gerada.body.escopo.setorIds].sort()).toEqual([setorA, setorB].sort());
      expect(gerada.body.escopo.turnos).toEqual(['diurno', 'noturno']);

      await gerar({ ano: 2026, mes: 8, setorIds: ['64b7f0f0f0f0f0f0f0f0f0f0'] }).expect(422);
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 8 })).toBe(0);
    });

    it('não materializa nem consome extra programado em setor fora do escopo', async () => {
      await configurarCargas(2028, 2, 4, 29).expect(200);
      const extraId = await programarExtraFixture({ data: '2028-02-01', setorId: setorB, substitutoId: idEnfB });

      await gerar({ ano: 2028, mes: 2, setorIds: [setorA] }).expect(201);
      const problema = otimizador.problemas.at(-1)!;
      expect(problema.alocacoes_fixas).toEqual([]);
      expect(problema.profissionais.map((p) => p.id)).not.toContain(idEnfB); // setor fixo fora do escopo
      const persistido = await colecao('extrasProgramados').findOne({ _id: new mongoose.Types.ObjectId(extraId) });
      expect(persistido?.escalaId ?? null).toBeNull();
      expect(persistido?.plantaoProfissionalId ?? null).toBeNull();
    });

    it('reconcilia o mesmo extra em duas gerações sem duplicar vínculo nem trocar seu ID', async () => {
      otimizador.respeitarFixas = true;
      try {
        await configurarCargas(2028, 3, 4, 31).expect(200);
        const extraId = await programarExtraFixture({ data: '2028-03-30', setorId: setorA, substitutoId: idEnf });

        const primeira = await gerar({ ano: 2028, mes: 3 }).expect(201);
        const primeiraExtra = await colecao('extrasProgramados').findOne({ _id: new mongoose.Types.ObjectId(extraId) });
        expect(primeiraExtra?.escalaId?.toString()).toBe(primeira.body.escala.id);
        expect(await colecao('profissionaisRelacionados').countDocuments({ extraProgramadoId: new mongoose.Types.ObjectId(extraId) })).toBe(1);

        await gerar({ ano: 2028, mes: 3, substituirRascunho: true }).expect(201);
        const segundaExtra = await colecao('extrasProgramados').findOne({ _id: new mongoose.Types.ObjectId(extraId) });
        expect(segundaExtra?._id.toString()).toBe(extraId);
        expect(await colecao('profissionaisRelacionados').countDocuments({ extraProgramadoId: new mongoose.Types.ObjectId(extraId) })).toBe(1);
        expect(await colecao('extrasProgramados').countDocuments({ _id: new mongoose.Types.ObjectId(extraId) })).toBe(1);
      } finally {
        otimizador.respeitarFixas = false;
      }
    });

    it('gera escalas em anos além de 2100 e aplica datas do calendário corretamente', async () => {
      await configurarCargas(9999, 12, 8).expect(200);
      const gerada = await gerar({ ano: 9999, mes: 12, setorIds: [setorA] }).expect(201);

      expect(gerada.body.escala).toMatchObject({ ano: 9999, mes: 12, status: 'rascunho' });
      expect(gerada.body.plantoes[0].data).toBe('9999-12-01');
      expect(otimizador.problemas.at(-1)).toMatchObject({ ano: 9999, mes: 12, dias_mes: 31 });
    });

    it('inclui e edita plantões manuais, revalidando cobertura e registrando revisão', async () => {
      const antes = await http.get(`/escalas/${escalaId}`).set(auth(tokenCoord)).expect(200);
      const inclusao = {
        revisaoEsperada: antes.body.escala.revisao,
        setorId: setorA,
        data: '2026-10-14',
        opcao: '24h',
        tipo: 'extra',
        equipe: [
          { profissionalId: idEnf, funcao: 'enfermeiro', origemCobertura: 'restricao' },
          { profissionalId: idTec, funcao: 'tecnico' },
        ],
      };
      const criado = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send(inclusao)
        .expect(201);
      plantaoManualId = criado.body.plantoes.find((p: { data: string; setor: { id: string } }) => p.data === '2026-10-14' && p.setor.id === setorA).id;
      expect(criado.body.plantoes.find((p: { id: string }) => p.id === plantaoManualId).profissionais).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: idEnf, lideranca: false, origemCobertura: 'restricao' }),
          expect.objectContaining({ id: idTec, lideranca: false, origemCobertura: 'regular' }),
        ]),
      );
      expect(criado.body.escala.revisao).toBe(antes.body.escala.revisao + 1);
      expect(criado.body.pendencias).not.toContainEqual(
        expect.objectContaining({ setorId: setorA, data: '2026-10-14', funcao: 'tecnicos' }),
      );

      // Setor fixo: mover o plantão de Ana/Rafael (UTI) para a Emergência é recusado e nada é gravado.
      const emSetorAlheio = await http
        .patch(`/escalas/${escalaId}/plantoes/${plantaoManualId}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: criado.body.escala.revisao,
          setorId: setorB,
          data: '2026-10-15',
          opcao: '24h',
          tipo: 'extra',
          coberturaReconhecida: true,
          equipe: [
            { profissionalId: idEnf, funcao: 'enfermeiro' },
            { profissionalId: idTec, funcao: 'tecnico' },
          ],
        })
        .expect(422);
      expect(emSetorAlheio.body.erros.join(' ')).toMatch(/pertence ao setor UTI e não pode ser escalado no setor Emergência/);

      const chefeNaEmergencia = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: criado.body.escala.revisao,
          setorId: setorB,
          data: '2026-10-16',
          opcao: '24h',
          tipo: 'extra',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnfB, funcao: 'enfermeiro', lideranca: true }],
        })
        .expect(422);
      expect(chefeNaEmergencia.body.message).toMatch(/chefe geral.*Internamento/i);

      const editado = await http
        .patch(`/escalas/${escalaId}/plantoes/${plantaoManualId}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: criado.body.escala.revisao,
          setorId: setorB,
          data: '2026-10-15',
          opcao: '24h',
          tipo: 'extra',
          coberturaReconhecida: true,
          equipe: [
            { profissionalId: idEnfB, funcao: 'enfermeiro', origemCobertura: 'restricao' },
            { profissionalId: idTecB, funcao: 'tecnico' },
          ],
        })
        .expect(200);
      expect(editado.body.escala.revisao).toBe(criado.body.escala.revisao + 1);
      expect(editado.body.plantoes.find((p: { id: string }) => p.id === plantaoManualId).data).toBe('2026-10-15');
      expect(editado.body.plantoes.find((p: { id: string }) => p.id === plantaoManualId)).toMatchObject({
        setor: { id: setorB },
        horarioInicio: '07:00',
        duracaoHoras: 24,
      });
      for (const turno of ['diurno', 'noturno']) {
        expect(editado.body.pendencias).toContainEqual(
          expect.objectContaining({ setorId: setorA, data: '2026-10-14', turno, funcao: 'enfermeiros' }),
        );
      }
      for (const funcao of ['enfermeiros', 'tecnicos']) {
        expect(editado.body.pendencias).not.toContainEqual(
          expect.objectContaining({ setorId: setorB, data: '2026-10-15', funcao }),
        );
      }
      expect(await colecao('auditoriaEscalas').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaId) })).toBe(2);
      const auditoria = await colecao('auditoriaEscalas').findOne({
        escalaId: new mongoose.Types.ObjectId(escalaId),
        acao: 'plantao_adicionado',
      });
      expect(auditoria?.detalhes).toMatchObject({ plantaoId: plantaoManualId, coberturaReconhecida: false });
    });

    it('rejeita função, indisponibilidade e descanso inválidos sem alterações parciais', async () => {
      const totalAntes = await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaId) });
      const corpo = {
        revisaoEsperada: 3,
        setorId: setorA,
        data: '2026-10-11',
        opcao: '12d',
        tipo: 'extra',
        equipe: [{ profissionalId: idTec, funcao: 'enfermeiro' }],
      };
      await http.post(`/escalas/${escalaId}/plantoes`).set(auth(tokenEnf)).send(corpo).expect(403);
      await http.patch(`/escalas/${escalaId}/plantoes/${plantaoManualId}`).set(auth(tokenEnf)).send(corpo).expect(403);
      const funcao = await http.post(`/escalas/${escalaId}/plantoes`).set(auth(tokenCoord)).send(corpo).expect(422);
      expect(funcao.body.erros.join(' ')).toMatch(/formação exigida/);

      const liderTecnico = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({ ...corpo, equipe: [{ profissionalId: idTec, funcao: 'tecnico', lideranca: true }] })
        .expect(422);
      expect(liderTecnico.body.message).toMatch(/enfermeiro chefe/i);

      const lider12h = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({ ...corpo, opcao: '12n', equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro', lideranca: true }] })
        .expect(422);
      expect(lider12h.body.message).toMatch(/plantão de 24h/i);

      const indisponibilidade = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({ ...corpo, equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }] })
        .expect(422);
      expect(indisponibilidade.body.erros.join(' ')).toMatch(/indisponível/);

      const descanso = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          ...corpo,
          data: '2026-10-06', // Ana (UTI) tem plantão de 24h em 05/10: descanso de 72h
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(422);
      expect(descanso.body.erros.join(' ')).toMatch(/descanso obrigatório/);

      await http
        .patch(`/escalas/${escalaId}/plantoes/${plantaoManualId}`)
        .set(auth(tokenCoord))
        .send({ ...corpo, equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }] })
        .expect(422);
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaId) })).toBe(totalAntes);
      const plantao = await colecao('plantoes').findOne({ _id: new mongoose.Types.ObjectId(plantaoManualId) });
      expect(plantao?.data).toEqual(new Date('2026-10-15T00:00:00.000Z'));
      expect(await colecao('profissionaisRelacionados').countDocuments({ plantaoId: new mongoose.Types.ObjectId(plantaoManualId) })).toBe(2);
    });

    it('pré-valida alterações sem escrita e salva o lote válido em uma única revisão', async () => {
      await http
        .patch('/configuracoes/limites?ano=2030&mes=1')
        .set(auth(tokenCoord))
        .send({
          limitePlantoes: 10,
          maxExtras: 2,
          maxExtrasConcursado: 3,
          maxExtrasClt: 3,
        })
        .expect(200);
      await configurarCargas(2030, 1, 0).expect(200);
      const criada = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2030, mes: 1 }).expect(201);
      const escalaIdLote = criada.body.escala.id as string;
      const equipe: { profissionalId: string; funcao: string; lideranca?: boolean }[] = [
        { profissionalId: idEnf, funcao: 'enfermeiro' },
        { profissionalId: idTec, funcao: 'tecnico' },
      ];
      const equipeSemChefe = equipe.map(({ lideranca: _lideranca, ...membro }) => membro);
      const plantaoExistente = await http
        .post(`/escalas/${escalaIdLote}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: criada.body.escala.revisao,
          setorId: setorA,
          data: '2030-01-02',
          opcao: '12d',
          tipo: 'extra',
          coberturaReconhecida: true,
          equipe: equipeSemChefe,
        })
        .expect(201);
      const plantaoExistenteId = plantaoExistente.body.plantoes[0].id as string;
      const vinculosAntes = await colecao('profissionaisRelacionados').countDocuments();
      const lote = {
        revisaoEsperada: plantaoExistente.body.escala.revisao,
        alteracoes: [
          { plantaoId: plantaoExistenteId, setorId: setorA, data: '2030-01-04', opcao: '24h', tipo: 'extra', equipe },
          { setorId: setorA, data: '2030-01-08', opcao: '12n', tipo: 'extra', equipe: equipeSemChefe },
        ],
      };
      const validarUrl = `/escalas/${escalaIdLote}/plantoes/validar-lote`;
      const salvarUrl = `/escalas/${escalaIdLote}/plantoes/lote`;

      const validacao = await http.post(validarUrl).set(auth(tokenCoord)).send(lote).expect(200);
      expect(validacao.body).toMatchObject({ revisao: plantaoExistente.body.escala.revisao, valida: true, erros: [] });
      expect(validacao.body.requerConfirmacaoCobertura).toBe(true);
      // 31 dias x 2 turnos x 2 funções x 2 setores ativos (UTI e Emergência).
      expect(validacao.body.cobertura).toEqual({ posicoesExigidas: 248, posicoesPreenchidas: 6, percentual: 2 });
      expect(validacao.body.pendencias).toEqual(expect.arrayContaining([
        expect.objectContaining({
          setorId: setorA,
          data: '2030-01-02',
          turno: 'diurno',
          funcao: 'enfermeiros',
          necessario: 1,
          alocado: 0,
          faltam: 1,
        }),
      ]));
      expect(validacao.body.pendencias).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ setorId: setorA, data: '2030-01-04' }),
      ]));
      const loteReconhecido = {
        ...lote,
        alteracoes: lote.alteracoes.map((alteracao) => ({ ...alteracao, coberturaReconhecida: true })),
      };
      await http.post(salvarUrl).set(auth(tokenCoord)).send(lote).expect(422);
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaIdLote) })).toBe(1);
      expect((await http.get(`/escalas/${escalaIdLote}`).set(auth(tokenCoord)).expect(200)).body.escala.revisao).toBe(
        plantaoExistente.body.escala.revisao,
      );

      const loteInvalido = {
        ...loteReconhecido,
        alteracoes: [loteReconhecido.alteracoes[0], { ...loteReconhecido.alteracoes[1], equipe: [{ profissionalId: idEnf, funcao: 'tecnico' }] }],
      };
      const validacaoInvalida = await http.post(validarUrl).set(auth(tokenCoord)).send(loteInvalido).expect(200);
      expect(validacaoInvalida.body.valida).toBe(false);
      expect(validacaoInvalida.body.erros.join(' ')).toMatch(/formação exigida/);
      await http.post(salvarUrl).set(auth(tokenCoord)).send(loteInvalido).expect(422);
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaIdLote) })).toBe(1);
      expect(await colecao('profissionaisRelacionados').countDocuments()).toBe(vinculosAntes);
      const plantaoDepoisDaFalha = await colecao('plantoes').findOne({ _id: new mongoose.Types.ObjectId(plantaoExistenteId) });
      expect(plantaoDepoisDaFalha?.data).toEqual(new Date('2030-01-02T00:00:00.000Z'));
      expect((await http.get(`/escalas/${escalaIdLote}`).set(auth(tokenCoord)).expect(200)).body.escala.revisao).toBe(
        plantaoExistente.body.escala.revisao,
      );

      const salva = await http.post(salvarUrl).set(auth(tokenCoord)).send(loteReconhecido).expect(200);
      expect(salva.body.escala.revisao).toBe(plantaoExistente.body.escala.revisao + 1);
      expect(salva.body.plantoes).toHaveLength(2);
      const chefeSalvo = salva.body.plantoes.find((plantao: { id: string }) => plantao.id === plantaoExistenteId).profissionais;
      expect(chefeSalvo).toEqual(expect.arrayContaining([expect.objectContaining({ id: idEnf, lideranca: false })]));
      const relido = await http.get(`/escalas/${escalaIdLote}`).set(auth(tokenCoord)).expect(200);
      expect(relido.body.plantoes.find((plantao: { id: string }) => plantao.id === plantaoExistenteId).profissionais)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: idEnf, lideranca: false })]));
      expect(salva.body.plantoes.find((plantao: { id: string }) => plantao.id === plantaoExistenteId).data).toBe('2030-01-04');
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaIdLote) })).toBe(2);
      expect(await colecao('profissionaisRelacionados').countDocuments({
        plantaoId: { $in: salva.body.plantoes.map((plantao: { id: string }) => new mongoose.Types.ObjectId(plantao.id)) },
      })).toBe(4);
      expect(await colecao('auditoriaEscalas').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaIdLote) })).toBe(2);
      const auditoriaLote = await colecao('auditoriaEscalas').findOne({
        escalaId: new mongoose.Types.ObjectId(escalaIdLote),
        acao: 'plantoes_lote_atualizados',
      });
      expect(auditoriaLote?.detalhes).toMatchObject({
        coberturaReconhecida: loteReconhecido.alteracoes.map((alteracao, index) => ({
          plantaoId: index === 0 ? plantaoExistenteId : expect.any(String),
          confirmada: true,
        })),
      });

      await http.post(salvarUrl).set(auth(tokenCoord)).send(loteReconhecido).expect(409);
      expect(await colecao('plantoes').countDocuments({ escalaId: new mongoose.Types.ObjectId(escalaIdLote) })).toBe(2);
      expect((await http.get(`/escalas/${escalaIdLote}`).set(auth(tokenCoord)).expect(200)).body.escala.revisao).toBe(
        plantaoExistente.body.escala.revisao + 1,
      );
    });

    it('controla transições por revisão, persiste cobertura e invalida validação após edição', async () => {
      await http.patch('/configuracoes/limites?ano=2028&mes=1').set(auth(tokenCoord)).send({ limitePlantoes: 10, maxExtras: 0 }).expect(200);
      await configurarCargas(2028, 1, 1).expect(200);
      const criada = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2028, mes: 1 }).expect(201);
      const id = criada.body.escala.id as string;
      const revisaoInicial = criada.body.escala.revisao as number;

      await http.post(`/escalas/${id}/validar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisaoInicial }).expect(409);
      const plantao = await http
        .post(`/escalas/${id}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: revisaoInicial,
          setorId: setorA,
          data: '2028-01-01',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(201);
      const plantaoId = plantao.body.plantoes[0].id as string;
      const revisaoAtual = plantao.body.escala.revisao as number;

      await http
        .patch(`/escalas/${id}/plantoes/${plantaoId}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: revisaoInicial,
          setorId: setorA,
          data: '2028-01-05',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(409);

      const emRevisao = await http
        .post(`/escalas/${id}/revisao`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: revisaoAtual })
        .expect(200);
      expect(emRevisao.body.escala).toMatchObject({ status: 'em_revisao', revisao: revisaoAtual + 1 });

      const validada = await http
        .post(`/escalas/${id}/validar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: emRevisao.body.escala.revisao })
        .expect(200);
      expect(validada.body.escala.status).toBe('validada');
      expect(validada.body.cobertura).toMatchObject({ posicoesExigidas: expect.any(Number), percentual: expect.any(Number) });
      expect(validada.body.cobertura.percentual).toBeLessThan(100);
      expect(validada.body.cobertura.percentual).toBe(
        Math.floor((100 * validada.body.cobertura.posicoesPreenchidas) / validada.body.cobertura.posicoesExigidas),
      );
      expect(validada.body.escala.validacao.cobertura).toEqual(validada.body.cobertura);

      const editada = await http
        .patch(`/escalas/${id}/plantoes/${plantaoId}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: validada.body.escala.revisao,
          setorId: setorA,
          data: '2028-01-05',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(200);
      expect(editada.body.escala).toMatchObject({ status: 'em_revisao', revisao: validada.body.escala.revisao + 1, validacao: null });

      await colecao('escalas').updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { status: 'rascunho' } });
      await http
        .delete(`/escalas/${id}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada: editada.body.escala.revisao })
        .expect(204);
    });

    it('inicia revisão a partir do snapshot oficial e mantém a versão publicada imutável', async () => {
      await http.patch('/configuracoes/limites?ano=2029&mes=1').set(auth(tokenCoord)).send({ limitePlantoes: 10, maxExtras: 0 }).expect(200);
      await configurarCargas(2029, 1, 1).expect(200);
      const criada = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2029, mes: 1 }).expect(201);
      const id = criada.body.escala.id as string;
      const plantaoCriado = await http
        .post(`/escalas/${id}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: criada.body.escala.revisao,
          setorId: setorA,
          data: '2029-01-01',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(201);
      const escalaId = new mongoose.Types.ObjectId(id);
      const escalaPersistida = await colecao('escalas').findOne({ _id: escalaId });
      const plantoes = await colecao('plantoes').find({ escalaId }).toArray();
      const profissionaisRelacionados = await colecao('profissionaisRelacionados')
        .find({ plantaoId: { $in: plantoes.map((item) => item._id) } })
        .toArray();
      await colecao('escalas').updateOne({ _id: escalaId }, { $set: { status: 'publicada', versaoPublicada: 1 } });
      const snapshot = {
        escala: { ...escalaPersistida, status: 'publicada', versaoPublicada: 1 },
        plantoes,
        profissionaisRelacionados,
        pendencias: [],
        conflitos: [],
        avisos: [],
        cargas: [],
      };
      await colecao('versoesEscala').insertOne({
        escalaId,
        numero: 1,
        mes: 1,
        ano: 2029,
        publicadoPor: escalaPersistida!.administradorId,
        publicadoEm: new Date('2029-01-01T00:00:00.000Z'),
        pendenciasConfirmadas: false,
        snapshot,
        createdAt: new Date('2029-01-01T00:00:00.000Z'),
        updatedAt: new Date('2029-01-01T00:00:00.000Z'),
      });

      const oficial = await http.get(`/escalas/${id}/versao-oficial`).set(auth(tokenCoord)).expect(200);
      const revisao = await http
        .post(`/escalas/${id}/revisao`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: plantaoCriado.body.escala.revisao })
        .expect(200);
      expect(revisao.body.escala.status).toBe('em_revisao');
      expect(revisao.body.plantoes).toHaveLength(1);

      await http
        .patch(`/escalas/${id}/plantoes/${plantaoCriado.body.plantoes[0].id}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: revisao.body.escala.revisao,
          setorId: setorA,
          data: '2029-01-05',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(200);
      const oficialDepois = await http.get(`/escalas/${id}/versao-oficial`).set(auth(tokenCoord)).expect(200);
      expect(oficialDepois.body.snapshot).toEqual(oficial.body.snapshot);
      const auditoria = await http.get(`/escalas/${id}/auditoria`).set(auth(tokenCoord)).expect(200);
      expect(auditoria.body.auditoria.map((item: { acao: string }) => item.acao)).toEqual(
        expect.arrayContaining(['revisao_iniciada', 'plantao_editado']),
      );

      const atual = await http.get(`/escalas/${id}`).set(auth(tokenCoord)).expect(200);
      expect(atual.body.plantoes[0].data).toBe('2029-01-05');
      await colecao('escalas').updateOne({ _id: escalaId }, { $set: { status: 'rascunho' } });
      await http
        .delete(`/escalas/${id}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada: atual.body.escala.revisao })
        .expect(204);
    });

    it('permite consultar a escala gerada', async () => {
      const res = await http.get(`/escalas/${escalaId}`).set(auth(tokenCoord)).expect(200);
      expect(res.body.escala.id).toBe(escalaId);
      expect(res.body.plantoes).toHaveLength(4);
      await http.get('/escalas/64b7f0f0f0f0f0f0f0f0f0f0').set(auth(tokenCoord)).expect(404);
    });

    it('não duplica a escala do mesmo período', async () => {
      const antes = otimizador.problemas.length;
      const res = await gerar({ mes: 10, ano: 2026 }).expect(409);
      expect(res.body.message).toMatch(/rascunho/);
      expect(otimizador.problemas).toHaveLength(antes); // não chegou a otimizar
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 10 })).toBe(1);
    });

    it('mudança de configuração afeta só a próxima geração, sem alterar a escala existente', async () => {
      await configurarCargas(2026, 10, 5).expect(200);
      const intacta = await http.get(`/escalas/${escalaId}`).set(auth(tokenCoord)).expect(200);
      expect(intacta.body.configuracaoUtilizada.cargas.clt_31.plantoes24h).toBe(8);

      const nova = await gerar({ mes: 10, ano: 2026, substituirRascunho: true }).expect(201);
      expect(otimizador.problemas.at(-1)!.profissionais[0].carga_24h).toBe(5);
      expect(nova.body.escala.id).toBe(escalaId); // mesmo documento, conteúdo regenerado
      expect(nova.body.escala.revisao).toBe(intacta.body.escala.revisao + 1);
      expect(nova.body.configuracaoUtilizada.cargas.clt_31.plantoes24h).toBe(5);
      expect(nova.body.plantoes).toHaveLength(3); // sem plantões duplicados
      const plantoesDoMes = await colecao('plantoes').find({ escalaId: new mongoose.Types.ObjectId(escalaId) }, { projection: { _id: 1 } }).toArray();
      expect(plantoesDoMes).toHaveLength(3);
      expect(await colecao('profissionaisRelacionados').countDocuments({ plantaoId: { $in: plantoesDoMes.map((item) => item._id) } })).toBe(3);
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 10 })).toBe(1);
    });

    it('permite regenerar uma escala em revisão e devolve o resultado como rascunho', async () => {
      const antes = await http.get(`/escalas/${escalaId}`).set(auth(tokenCoord)).expect(200);
      await colecao('escalas').updateOne(
        { _id: new mongoose.Types.ObjectId(escalaId) },
        { $set: { status: 'em_revisao', validacao: { valido: true } } },
      );
      const tentativasAntes = otimizador.problemas.length;
      const semConfirmacao = await gerar({ mes: 10, ano: 2026 }).expect(409);
      expect(semConfirmacao.body.message).toMatch(/substituirRascunho/);
      expect(otimizador.problemas).toHaveLength(tentativasAntes);

      const regenerada = await gerar({ mes: 10, ano: 2026, substituirRascunho: true }).expect(201);

      expect(regenerada.body.escala.id).toBe(escalaId);
      expect(regenerada.body.escala).toMatchObject({
        status: 'rascunho',
        revisao: antes.body.escala.revisao + 1,
        validacao: null,
      });
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 10 })).toBe(1);
    });

    it('permite regenerar escala validada ainda não publicada após confirmação explícita', async () => {
      const antes = await http.get(`/escalas/${escalaId}`).set(auth(tokenCoord)).expect(200);
      await colecao('escalas').updateOne(
        { _id: new mongoose.Types.ObjectId(escalaId) },
        { $set: { status: 'validada', validacao: { valido: true } } },
      );
      const tentativasAntes = otimizador.problemas.length;
      const semConfirmacao = await gerar({ mes: 10, ano: 2026 }).expect(409);
      expect(semConfirmacao.body.message).toMatch(/substituirRascunho/);
      expect(otimizador.problemas).toHaveLength(tentativasAntes);

      const regenerada = await gerar({ mes: 10, ano: 2026, substituirRascunho: true }).expect(201);

      expect(regenerada.body.escala.id).toBe(escalaId);
      expect(regenerada.body.escala).toMatchObject({
        status: 'rascunho',
        revisao: antes.body.escala.revisao + 1,
        versaoPublicada: antes.body.escala.versaoPublicada,
        validacao: null,
      });
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 10 })).toBe(1);
    });

    it('mantém o rascunho anterior intacto se uma substituição falhar ao gravar vínculos', async () => {
      const escalaAntes = await colecao('escalas').findOne({ ano: 2026, mes: 10 });
      const plantoesAntes = await colecao('plantoes').find({ escalaId: escalaAntes?._id }).toArray();
      const vinculosAntes = await colecao('profissionaisRelacionados')
        .find({ plantaoId: { $in: plantoesAntes.map((p) => p._id) } })
        .toArray();

      otimizador.duplicarVinculo = true;
      try {
        await gerar({ mes: 10, ano: 2026, substituirRascunho: true }).expect(409);
      } finally {
        otimizador.duplicarVinculo = false;
      }

      const escalaDepois = await colecao('escalas').findOne({ ano: 2026, mes: 10 });
      const plantoesDepois = await colecao('plantoes').find({ escalaId: escalaDepois?._id }).toArray();
      const vinculosDepois = await colecao('profissionaisRelacionados')
        .find({ plantaoId: { $in: plantoesDepois.map((p) => p._id) } })
        .toArray();
      expect(escalaDepois?.geracao).toEqual(escalaAntes?.geracao);
      expect(plantoesDepois).toEqual(plantoesAntes);
      expect(vinculosDepois).toEqual(vinculosAntes);
    });

    it('nunca substitui escala publicada', async () => {
      await colecao('escalas').updateOne({ ano: 2026, mes: 10 }, { $set: { status: 'publicada' } });
      const res = await gerar({ mes: 10, ano: 2026, substituirRascunho: true }).expect(409);
      expect(res.body.message).toMatch(/publicada/);
      const escala = await colecao('escalas').findOne({ ano: 2026, mes: 10 });
      await http
        .delete(`/escalas/${escalaId}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada: escala?.revisao })
        .expect(409);
      await colecao('escalas').updateOne({ ano: 2026, mes: 10 }, { $set: { status: 'rascunho' } });
    });

    it('propaga o descanso do mês anterior (24x72) a partir da escala existente', async () => {
      await configurarCargas(2026, 11, 7, 30).expect(200);
      // O dublê aloca plantões de 24h nos dias 1, 5 e 21 de outubro; nenhum nos últimos dias, então não há descanso a herdar.
      await gerar({ mes: 11, ano: 2026 }).expect(201);
      expect(otimizador.problemas.at(-1)!.profissionais.every((p) => p.livre_a_partir_horas === 0)).toBe(true);

      // Plantão de 24h iniciado em 30/10 às 07:00 termina 31/10 07:00 e libera o profissional em 03/11 07:00.
      const outubro = await colecao('escalas').findOne({ ano: 2026, mes: 10 });
      const plantaoId = new mongoose.Types.ObjectId();
      await colecao('plantoes').insertOne({
        _id: plantaoId,
        escalaId: outubro!._id,
        setorId: new mongoose.Types.ObjectId(setorA),
        data: new Date(Date.UTC(2026, 9, 30)),
        horarioInicio: '07:00',
        horarioFim: '07:00',
        duracaoHoras: 24,
        tipo: 'regular',
      });
      await colecao('profissionaisRelacionados').insertOne({ plantaoId, profissionalId: new mongoose.Types.ObjectId(idEnf), funcao: 'enfermeiro' });
      await gerar({ mes: 11, ano: 2026, substituirRascunho: true }).expect(201);
      const ana = otimizador.problemas.at(-1)!.profissionais.find((p) => p.id === idEnf)!;
      // fim 31/10 07:00 = hora -17 em relação a 01/11 00:00; + 72h = hora 55 (03/11 07:00)
      expect(ana.livre_a_partir_horas).toBe(55);
    });
  });

  describe('publicação de escala', () => {
    let setorPublicacao: string;
    let setorPublicacaoB: string;

    beforeAll(async () => {
      const setor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({
          nome: 'Setor de teste de publicação',
          plantao24h: { enfermeiros: 1, tecnicos: 1 },
        })
        .expect(201);
      setorPublicacao = setor.body.id;
      const segundoSetor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({
          nome: 'Setor de teste de PDF',
          plantao24h: { enfermeiros: 1, tecnicos: 1 },
        })
        .expect(201);
      setorPublicacaoB = segundoSetor.body.id;
      await atribuirSetor(setorPublicacao);
    });

    const prepararPeriodo = async (ano: number, mes: number, setorIds = [setorPublicacao]) => {
      await http
        .patch(`/configuracoes/limites?ano=${ano}&mes=${mes}`)
        .set(auth(tokenCoord))
        .send({ maxExtras: 2, limitePlantoes: 10 })
        .expect(200);
      await configurarCargas(ano, mes, 8, new Date(Date.UTC(ano, mes, 0)).getUTCDate()).expect(200);
      return gerar({ ano, mes, setorIds }).expect(201);
    };

    const revisarEValidar = async (escala: { escala: { id: string; revisao: number } }) => {
      const id = escala.escala.id;
      const revisao = await http
        .post(`/escalas/${id}/revisao`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: escala.escala.revisao })
        .expect(200);
      return http
        .post(`/escalas/${id}/validar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: revisao.body.escala.revisao })
        .expect(200);
    };

    it('confirma pendências, publica uma única versão e preserva o snapshot durante a revisão', async () => {
      const gerada = await prepararPeriodo(2032, 1);
      const validada = await revisarEValidar(gerada.body);
      const id = gerada.body.escala.id as string;
      const corpoPublicacao = { revisaoEsperada: validada.body.escala.revisao, confirmarPendencias: true };

      const semConfirmacao = await http
        .post(`/escalas/${id}/publicar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: validada.body.escala.revisao })
        .expect(409);
      expect(semConfirmacao.body.pendencias.length).toBeGreaterThan(0);

      const publicada = await http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpoPublicacao).expect(200);
      expect(publicada.body.escala).toMatchObject({ status: 'publicada', versaoPublicada: 1 });
      const oficial = await http.get(`/escalas/${id}/versao-oficial`).set(auth(tokenCoord)).expect(200);
      expect(oficial.body.versao).toMatchObject({ numero: 1, pendenciasConfirmadas: true });
      expect(oficial.body.versao.publicadoPor).toBe(oficial.body.snapshot.escala.administradorId.toString());
      expect(oficial.body.snapshot.pendencias.length).toBeGreaterThan(0);

      const tokenTecnico = await login('rafael@nurseflow.com');
      const notificacoesEnfermeiro = await http.get('/notificacoes/escalas').set(auth(tokenEnf)).expect(200);
      expect(notificacoesEnfermeiro.body).toMatchObject({ naoLidas: 1, notificacoes: [expect.objectContaining({ versao: 1 })] });
      expect((await http.get('/notificacoes/escalas').set(auth(tokenTecnico)).expect(200)).body.notificacoes).toEqual([]);
      expect((await http.get('/notificacoes/escalas').set(auth(tokenCoord)).expect(200)).body).toMatchObject({ naoLidas: 1, notificacoes: [expect.objectContaining({ versao: 1 })] });
      expect(
        (await http.get(`/notificacoes/escalas/${id}/versoes/1`).set(auth(tokenEnf)).expect(200)).body.snapshot.visualizacao.escala.id,
      ).toBe(id);
      await http.get(`/notificacoes/escalas/${id}/versoes/1`).set(auth(tokenTecnico)).expect(404);

      await http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpoPublicacao).expect(200);
      expect(await colecao('versoesEscala').countDocuments({ escalaId: new mongoose.Types.ObjectId(id) })).toBe(1);
      expect(await colecao('auditoriaEscalas').countDocuments({ escalaId: new mongoose.Types.ObjectId(id), acao: 'escala_publicada' })).toBe(1);
      expect((await http.get('/notificacoes/escalas').set(auth(tokenEnf)).expect(200)).body.notificacoes).toHaveLength(1);

      const notificacaoId = notificacoesEnfermeiro.body.notificacoes[0].id as string;
      const marcadaComoLida = await http
        .patch(`/notificacoes/escalas/${notificacaoId}/lida`)
        .set(auth(tokenEnf))
        .expect(200);
      const marcadaNovamente = await http
        .patch(`/notificacoes/escalas/${notificacaoId}/lida`)
        .set(auth(tokenEnf))
        .expect(200);
      expect(marcadaNovamente.body.lidaEm).toBe(marcadaComoLida.body.lidaEm);
      expect((await http.get('/notificacoes/escalas').set(auth(tokenEnf)).expect(200)).body.naoLidas).toBe(0);
      await http.patch(`/notificacoes/escalas/${notificacaoId}/lida`).set(auth(tokenTecnico)).expect(404);

      const revisao = await http
        .post(`/escalas/${id}/revisao`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: publicada.body.escala.revisao })
        .expect(200);
      const plantaoOriginal = oficial.body.snapshot.plantoes[0];
      const editada = await http
        .patch(`/escalas/${id}/plantoes/${plantaoOriginal._id}`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: revisao.body.escala.revisao,
          setorId: setorPublicacao,
          data: '2032-01-05',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(200);
      const oficialDepois = await http.get(`/escalas/${id}/versao-oficial`).set(auth(tokenCoord)).expect(200);
      expect(oficialDepois.body.snapshot).toEqual(oficial.body.snapshot);

      const validadaNovaVersao = await http
        .post(`/escalas/${id}/validar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: editada.body.escala.revisao })
        .expect(200);
      const corpoSegundaPublicacao = { revisaoEsperada: validadaNovaVersao.body.escala.revisao, confirmarPendencias: true };
      await http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpoSegundaPublicacao).expect(200);
      await http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpoSegundaPublicacao).expect(200);
      expect(await colecao('versoesEscala').countDocuments({ escalaId: new mongoose.Types.ObjectId(id) })).toBe(2);
      const primeiraVersao = await colecao('versoesEscala').findOne({ escalaId: new mongoose.Types.ObjectId(id), numero: 1 });
      expect(JSON.parse(JSON.stringify(primeiraVersao?.snapshot))).toEqual(oficial.body.snapshot);
      const notificacoesAtualizadas = await http.get('/notificacoes/escalas').set(auth(tokenEnf)).expect(200);
      expect(notificacoesAtualizadas.body).toMatchObject({ naoLidas: 1, notificacoes: [expect.objectContaining({ versao: 2 }), expect.objectContaining({ versao: 1 })] });
      expect((await http.get('/notificacoes/escalas').set(auth(tokenTecnico)).expect(200)).body.notificacoes).toEqual([]);
    });

    it('mantém publicação e notificações idempotentes em requisições concorrentes', async () => {
      const gerada = await prepararPeriodo(2032, 3);
      const validada = await revisarEValidar(gerada.body);
      const id = gerada.body.escala.id as string;
      const escalaId = new mongoose.Types.ObjectId(id);
      const corpo = { revisaoEsperada: validada.body.escala.revisao, confirmarPendencias: true };

      const respostas = await Promise.all([
        http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpo),
        http.post(`/escalas/${id}/publicar`).set(auth(tokenCoord)).send(corpo),
      ]);

      expect(respostas.map((resposta) => resposta.status)).toEqual([200, 200]);
      expect(await colecao('versoesEscala').countDocuments({ escalaId })).toBe(1);
      expect(await colecao('auditoriaEscalas').countDocuments({ escalaId, acao: 'escala_publicada' })).toBe(1);
      const notificacoes = await colecao('notificacoesEscala').find({ escalaId, versao: 1 }).toArray();
      expect(notificacoes.length).toBeGreaterThan(0);
      expect(new Set(notificacoes.map((notificacao) => String(notificacao.destinatarioId))).size).toBe(notificacoes.length);
    });

    it('bloqueia a publicação quando uma alocação viola o descanso obrigatório', async () => {
      const gerada = await prepararPeriodo(2032, 2);
      const validada = await revisarEValidar(gerada.body);
      const id = gerada.body.escala.id as string;
      const escalaId = new mongoose.Types.ObjectId(id);
      const plantaoOriginal = await colecao('plantoes').findOne({ escalaId, tipo: 'regular' });
      expect(plantaoOriginal).not.toBeNull();

      const plantaoConflitanteId = new mongoose.Types.ObjectId();
      await colecao('plantoes').insertOne({
        ...plantaoOriginal,
        _id: plantaoConflitanteId,
        data: new Date(Date.UTC(2032, 1, 2)),
      });
      await colecao('profissionaisRelacionados').insertOne({
        plantaoId: plantaoConflitanteId,
        profissionalId: new mongoose.Types.ObjectId(idEnf),
        funcao: 'enfermeiro',
      });

      const resposta = await http
        .post(`/escalas/${id}/publicar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: validada.body.escala.revisao, confirmarPendencias: true })
        .expect(422);
      expect(resposta.body.message).toMatch(/conflitos bloqueantes/);
      expect(await colecao('versoesEscala').countDocuments({ escalaId })).toBe(0);
    });

    it('exporta PDF geral e documentos separados por setor, e recusa escalas não publicadas', async () => {
      const gerada = await prepararPeriodo(2032, 4, [setorPublicacao, setorPublicacaoB]);
      const validada = await revisarEValidar(gerada.body);
      const id = gerada.body.escala.id as string;
      const publicada = await http
        .post(`/escalas/${id}/publicar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: validada.body.escala.revisao, confirmarPendencias: true })
        .expect(200);
      expect(publicada.body.escala.status).toBe('publicada');

      const geral = await http
        .get(`/escalas/${id}/pdf`)
        .set(auth(tokenCoord))
        .buffer(true)
        .parse((res, callback) => {
          const partes: Buffer[] = [];
          res.on('data', (parte) => partes.push(Buffer.from(parte)));
          res.on('end', () => callback(null, Buffer.concat(partes)));
        })
        .expect(200);
      expect(geral.headers['content-type']).toContain('application/pdf');
      expect(geral.headers['content-disposition']).toContain('escala-2032-04-geral.pdf');
      expect(geral.body.subarray(0, 5).toString()).toBe('%PDF-');
      const textoPdf = (pdf: Buffer) =>
        [...pdf.toString('latin1').matchAll(/<([0-9a-f]+)>/gi)]
          .map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1'))
          .join('');
      expect(textoPdf(geral.body)).toContain('ESCALA 04/2032');
      expect(textoPdf(geral.body)).toContain('Coordena');
      expect(textoPdf(geral.body)).toContain('Diretoria');

      const setorA = await http
        .get(`/escalas/${id}/pdf?setorId=${setorPublicacao}`)
        .set(auth(tokenCoord))
        .buffer(true)
        .parse((res, callback) => {
          const partes: Buffer[] = [];
          res.on('data', (parte) => partes.push(Buffer.from(parte)));
          res.on('end', () => callback(null, Buffer.concat(partes)));
        })
        .expect(200);
      expect(setorA.headers['content-type']).toContain('application/pdf');
      expect(setorA.headers['content-disposition']).toContain('setor-de-teste-de-publicacao.pdf');
      expect(textoPdf(setorA.body)).toContain('Setor de teste de publica');
      expect(textoPdf(setorA.body)).not.toContain('Setor de teste de PDF');

      const setoresZip = await http
        .get(`/escalas/${id}/pdf?separarPorSetor=true`)
        .set(auth(tokenCoord))
        .buffer(true)
        .parse((res, callback) => {
          const partes: Buffer[] = [];
          res.on('data', (parte) => partes.push(Buffer.from(parte)));
          res.on('end', () => callback(null, Buffer.concat(partes)));
        })
        .expect(200);
      expect(setoresZip.headers['content-type']).toContain('application/zip');
      expect(setoresZip.body.subarray(0, 2).toString()).toBe('PK');
      expect(setoresZip.body.toString('latin1')).toContain('setor-de-teste-de-publicacao.pdf');
      expect(setoresZip.body.toString('latin1')).toContain('setor-de-teste-de-pdf.pdf');
      await http.get(`/escalas/${id}/pdf?setorId=${setorPublicacao}&separarPorSetor=true`).set(auth(tokenCoord)).expect(400);

      const rascunho = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2032, mes: 5 }).expect(201);
      await http.get(`/escalas/${rascunho.body.escala.id}/pdf`).set(auth(tokenCoord)).expect(404);
      await http.get('/escalas/64b7f0f0f0f0f0f0f0f0f0f0/pdf').set(auth(tokenCoord)).expect(404);
    });

    it('exclui uma publicação das consultas operacionais e preserva snapshot e auditoria', async () => {
      const gerada = await prepararPeriodo(2032, 6);
      const validada = await revisarEValidar(gerada.body);
      const id = gerada.body.escala.id as string;
      const publicada = await http
        .post(`/escalas/${id}/publicar`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: validada.body.escala.revisao, confirmarPendencias: true })
        .expect(200);

      await http
        .delete(`/escalas/${id}/publicada`)
        .set(auth(tokenCoord))
        .send({ revisaoEsperada: publicada.body.escala.revisao })
        .expect(400);

      await http
        .delete(`/escalas/${id}/publicada`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada: publicada.body.escala.revisao })
        .expect(204);

      const escalaId = new mongoose.Types.ObjectId(id);
      expect(await colecao('versoesEscala').countDocuments({ escalaId })).toBe(1);
      expect(await colecao('auditoriaEscalas').countDocuments({ escalaId, acao: 'escala_excluida' })).toBe(1);
      expect((await http.get('/escalas?ano=2032&mes=6').set(auth(tokenCoord)).expect(200)).body).toEqual([]);
      expect((await http.get('/escalas/historico?ano=2032').set(auth(tokenCoord)).expect(200)).body.itens)
        .not.toEqual(expect.arrayContaining([expect.objectContaining({ escalaId: id })]));
      await http.get(`/escalas/${id}/versao-oficial`).set(auth(tokenCoord)).expect(404);
      await http.get(`/escalas/${id}/pdf`).set(auth(tokenCoord)).expect(404);

      const recriada = await gerar({ ano: 2032, mes: 6 }).expect(201);
      expect((await http.get('/escalas?ano=2032&mes=6').set(auth(tokenCoord)).expect(200)).body)
        .toEqual([expect.objectContaining({ escala: expect.objectContaining({ id: recriada.body.escala.id, status: 'rascunho' }) })]);

      const notificacoes = await http.get('/notificacoes/escalas').set(auth(tokenEnf)).expect(200);
      const notificacao = notificacoes.body.notificacoes.find((item: { escalaId: string; versao: number }) =>
        item.escalaId === id && item.versao === 1,
      );
      expect(notificacao).toBeDefined();
      await http.get(`/notificacoes/escalas/${id}/versoes/1`).set(auth(tokenEnf)).expect(404);
    });
  });

  describe('histórico de escalas', () => {
    it('lista a versão publicada mais recente por mês e protege a consulta para Coordenação', async () => {
      await http.get('/escalas/historico?ano=2097').expect(401);
      await http.get('/escalas/historico?ano=2097').set(auth(tokenEnf)).expect(403);
      await http.get('/escalas/historico?ano=inválido').set(auth(tokenCoord)).expect(400);

      const escalaId = new mongoose.Types.ObjectId();
      const publicadoPor = new mongoose.Types.ObjectId();
      await colecao('versoesEscala').insertMany([
        {
          escalaId, numero: 1, mes: 1, ano: 2097, publicadoPor,
          publicadoEm: new Date('2096-12-20T12:00:00.000Z'),
          snapshot: { plantoes: [{}, {}], visualizacao: { cobertura: { percentual: 85 } } },
          pendenciasConfirmadas: false,
        },
        {
          escalaId, numero: 2, mes: 1, ano: 2097, publicadoPor,
          publicadoEm: new Date('2096-12-28T12:00:00.000Z'),
          snapshot: { plantoes: [{}], visualizacao: { cobertura: { percentual: 100 } } },
          pendenciasConfirmadas: false,
        },
        {
          escalaId: new mongoose.Types.ObjectId(), numero: 1, mes: 2, ano: 2097, publicadoPor,
          publicadoEm: new Date('2097-01-20T12:00:00.000Z'),
          snapshot: { plantoes: [{}, {}, {}], visualizacao: { cobertura: { percentual: null } } },
          pendenciasConfirmadas: false,
        },
        {
          escalaId: new mongoose.Types.ObjectId(), numero: 1, mes: 1, ano: 2098, publicadoPor,
          publicadoEm: new Date('2098-01-20T12:00:00.000Z'),
          snapshot: { plantoes: [], visualizacao: { cobertura: { percentual: 100 } } },
          pendenciasConfirmadas: false,
        },
      ]);

      const response = await http.get('/escalas/historico?ano=2097').set(auth(tokenCoord)).expect(200);
      expect(response.body.ano).toBe(2097);
      expect(response.body.itens).toEqual([
        expect.objectContaining({ escalaId: String(escalaId), mes: 1, numeroVersao: 2, totalPlantoes: 1, percentualCobertura: 100 }),
        expect.objectContaining({ mes: 2, numeroVersao: 1, totalPlantoes: 3, percentualCobertura: null }),
      ]);
      expect(JSON.stringify(response.body)).not.toMatch(/cpf|coren|email|telefone/i);
    });
  });

  describe('limite de carga em plantões manuais', () => {
    it('rejeita o excesso de carga sem gravar vínculo ou plantão parcial', async () => {
      await http.patch('/configuracoes/limites?ano=2027&mes=1').set(auth(tokenCoord)).send({ limitePlantoes: 1, maxExtras: 0 }).expect(200);
      await configurarCargas(2027, 1, 1).expect(200);
      await atribuirSetor((await colecao('setores').findOne({ nome: 'UTI' }))!._id.toString());
      const escala = await http.post('/escalas').set(auth(tokenCoord)).send({ ano: 2027, mes: 1 }).expect(201);
      const escalaId = escala.body.escala.id as string;
      const primeiro = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: escala.body.escala.revisao,
          setorId: (await colecao('setores').findOne({ nome: 'UTI' }))?._id.toString(),
          data: '2027-01-01',
          opcao: '24h',
          tipo: 'regular',
          coberturaReconhecida: true,
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(201);
      const escalaObjId = new mongoose.Types.ObjectId(escalaId);
      const plantaoId = new mongoose.Types.ObjectId(primeiro.body.plantoes[0].id);

      const excesso = await http
        .post(`/escalas/${escalaId}/plantoes`)
        .set(auth(tokenCoord))
        .send({
          revisaoEsperada: primeiro.body.escala.revisao,
          setorId: primeiro.body.plantoes[0].setor.id,
          data: '2027-01-05',
          opcao: '24h',
          tipo: 'regular',
          equipe: [{ profissionalId: idEnf, funcao: 'enfermeiro' }],
        })
        .expect(422);
      expect(excesso.body.erros.join(' ')).toMatch(/carga regular|limite total/);
      expect(await colecao('plantoes').countDocuments({ escalaId: escalaObjId })).toBe(1);
      expect(await colecao('profissionaisRelacionados').countDocuments({ plantaoId })).toBe(1);
      await http
        .delete(`/escalas/${escalaId}`)
        .set(auth(tokenCoord))
        .send({ confirmar: true, revisaoEsperada: primeiro.body.escala.revisao })
        .expect(204);
    });
  });

  describe('setor fixo na geração e na persistência', () => {
    const criarSetor = async (nome: string) =>
      (
        await http
          .post('/setores')
          .set(auth(tokenCoord))
          .send({ nome, plantao24h: { enfermeiros: 1, tecnicos: 0 } })
          .expect(201)
      ).body.id as string;

    it('envia o setor fixo de cada profissional e deixa de fora quem não tem setor', async () => {
      await configurarCargas(2035, 2, 7).expect(200);
      const setorX = await criarSetor('Setor fixo envio X');
      await atribuirSetor(setorX);
      await colecao('profissionaisDaSaude').updateOne({ _id: new mongoose.Types.ObjectId(idTec) }, { $set: { setorId: null } });
      try {
        const res = await gerar({ mes: 2, ano: 2035, setorIds: [setorX] }).expect(201);
        const problema = otimizador.problemas.at(-1)!;
        expect(problema.profissionais.find((p) => p.id === idEnf)?.setor_id).toBe(setorX);
        expect(problema.profissionais.map((p) => p.id)).not.toContain(idTec); // sem setor: não participa
        expect(res.body.conflitos).toContainEqual(expect.objectContaining({ tipo: 'PROFISSIONAL_SEM_SETOR', profissionalId: idTec }));
        // Nenhum plantão gravado tem profissional de outro setor.
        const plantoes = await colecao('plantoes').find({ escalaId: new mongoose.Types.ObjectId(res.body.escala.id) }).toArray();
        expect(plantoes.every((p) => String(p.setorId) === setorX)).toBe(true);
      } finally {
        await atribuirSetor(setorX);
        await http.patch(`/setores/${setorX}/inativar`).set(auth(tokenCoord)).expect(200);
      }
    });

    it('recusa na persistência uma alocação fora do setor fixo (otimizador defeituoso) sem gravar escala parcial', async () => {
      await configurarCargas(2035, 1, 7).expect(200);
      const setorX = await criarSetor('Setor fixo persistência X');
      const setorY = await criarSetor('Setor fixo persistência Y');
      await atribuirSetor(setorX);
      otimizador.alocarForaDoSetor = true;
      try {
        const res = await gerar({ mes: 1, ano: 2035, setorIds: [setorX, setorY] }).expect(422);
        expect(res.body.erros.join(' ')).toMatch(
          /pertence ao setor Setor fixo persistência X e não pode ser escalado no setor Setor fixo persistência Y/,
        );
      } finally {
        otimizador.alocarForaDoSetor = false;
        for (const id of [setorX, setorY]) await http.patch(`/setores/${id}/inativar`).set(auth(tokenCoord)).expect(200);
      }
      expect(await colecao('escalas').countDocuments({ ano: 2035, mes: 1 })).toBe(0);
    });
  });

  describe('falhas do otimizador', () => {
    it('recusa resultado de contrato incompatível sem criar escala parcial', async () => {
      await configurarCargas(2031, 1, 7).expect(200);
      const setor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({ nome: 'Setor de contrato incompatível', plantao24h: { enfermeiros: 1, tecnicos: 0 } })
        .expect(201);
      await atribuirSetor(setor.body.id);
      otimizador.respostaIncompativel = true;
      try {
        await gerar({ mes: 1, ano: 2031, setorIds: [setor.body.id] }).expect(409);
      } finally {
        otimizador.respostaIncompativel = false;
        await http.patch(`/setores/${setor.body.id}/inativar`).set(auth(tokenCoord)).expect(200);
      }
      expect(await colecao('escalas').countDocuments({ ano: 2031, mes: 1 })).toBe(0);
    });

    it('rejeita resultado obsoleto quando uma programação muda durante o solver', async () => {
      await configurarCargas(2031, 2, 7).expect(200);
      const setor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({ nome: 'Setor de fingerprint', plantao24h: { enfermeiros: 1, tecnicos: 0 } })
        .expect(201);
      await atribuirSetor(setor.body.id);
      const extraId = await programarExtraFixture({ data: '2031-02-15', setorId: setor.body.id, substitutoId: idEnf });

      otimizador.bloquear = true;
      const iniciou = otimizador.aguardarInicio();
      const geracao = gerar({ mes: 2, ano: 2031, setorIds: [setor.body.id] });
      const geracaoPendente = geracao.then((resposta) => resposta);
      try {
        await iniciou;
        await colecao('extrasProgramados').updateOne(
          { _id: new mongoose.Types.ObjectId(extraId) },
          { $inc: { revisao: 1 } },
        );
        otimizador.liberarSolver();
        const resposta = await geracaoPendente;
        expect(resposta.status).toBe(409);
      } finally {
        otimizador.bloquear = false;
        otimizador.liberarSolver();
        await http.patch(`/setores/${setor.body.id}/inativar`).set(auth(tokenCoord)).expect(200);
      }
      expect(await colecao('escalas').countDocuments({ ano: 2031, mes: 2 })).toBe(0);
      const extraDepois = await colecao('extrasProgramados').findOne({ _id: new mongoose.Types.ObjectId(extraId) });
      expect(extraDepois?.escalaId ?? null).toBeNull();
      expect(extraDepois?.plantaoProfissionalId ?? null).toBeNull();
    });

    it('interrompe a geração solicitada e não persiste escala parcial', async () => {
      await configurarCargas(2026, 12, 7).expect(200);
      const setor = await http
        .post('/setores')
        .set(auth(tokenCoord))
        .send({
          nome: 'Setor de teste de cancelamento',
          plantao24h: { enfermeiros: 1, tecnicos: 0 },
        })
        .expect(201);
      await atribuirSetor(setor.body.id);
      const plantoesAntes = await colecao('plantoes').countDocuments();
      const operacaoId = 'c2c75b7e-f622-4a14-8d55-2e5e2c36cb02';
      otimizador.bloquear = true;
      const iniciou = otimizador.aguardarInicio();
      const geracao = gerar({ mes: 12, ano: 2026, operacaoId });
      const geracaoPendente = geracao.then((resposta) => resposta);
      try {
        await iniciou;
        await http.delete(`/escalas/gerar/${operacaoId}`).set(auth(tokenCoord)).expect(202);
        const resposta = await geracaoPendente;
        expect(resposta.status).toBe(409);
        expect(resposta.body.message).toMatch(/cancelada/i);
        expect(otimizador.cancelamentos).toContain(operacaoId);
      } finally {
        otimizador.bloquear = false;
        await http.patch(`/setores/${setor.body.id}/inativar`).set(auth(tokenCoord)).expect(200);
      }
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 12 })).toBe(0);
      expect(await colecao('plantoes').countDocuments()).toBe(plantoesAntes);
    });

    it('faz rollback da escala e dos plantões quando falha a gravação dos vínculos', async () => {
      await configurarCargas(2026, 12, 7).expect(200);
      const escalasAntes = await colecao('escalas').countDocuments();
      const plantoesAntes = await colecao('plantoes').countDocuments();
      const vinculosAntes = await colecao('profissionaisRelacionados').countDocuments();
      otimizador.duplicarVinculo = true;
      try {
        await gerar({ mes: 12, ano: 2026 }).expect(409);
      } finally {
        otimizador.duplicarVinculo = false;
      }
      expect(await colecao('escalas').countDocuments()).toBe(escalasAntes);
      expect(await colecao('plantoes').countDocuments()).toBe(plantoesAntes);
      expect(await colecao('profissionaisRelacionados').countDocuments()).toBe(vinculosAntes);
    });

    it('não deixa escala parcial quando a otimização falha', async () => {
      await configurarCargas(2026, 12, 7).expect(200);
      const original = otimizador.resolver.bind(otimizador);
      otimizador.resolver = () => Promise.reject(new Error('indisponível'));
      await gerar({ mes: 12, ano: 2026 }).expect(500);
      otimizador.resolver = original;
      expect(await colecao('escalas').countDocuments({ ano: 2026, mes: 12 })).toBe(0);
    });
  });
});

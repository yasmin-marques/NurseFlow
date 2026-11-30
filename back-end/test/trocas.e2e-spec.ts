import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { jest } from '@jest/globals';
import { getModelToken } from '@nestjs/mongoose';
import request from 'supertest';
import { configurarApp, configurarSwagger } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { TipoUsuario } from '../src/usuarios/schemas/usuario.schema';
import { UsuariosService } from '../src/usuarios/usuarios.service';
import { aplicarMigrations, criarSolicitacaoAceitaFixture, type BancoDeTeste, iniciarBanco } from './helpers';
import { NotificacaoTroca } from '../src/escalas/schemas';
import { TrocasService } from '../src/trocas/trocas.service';
import { ExtrasService } from '../src/extras/extras.service';
import { RestricoesService } from '../src/restricoes/restricoes.service';
import { EscalasService } from '../src/escalas/escalas.service';
import { JwtService } from '@nestjs/jwt';

const SENHA = 'senha-de-teste-123';

describe('Trocas administrativas (e2e)', () => {
  let banco: BancoDeTeste;
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let mongo: mongoose.mongo.MongoClient;
  let tokenCoord: string;
  let tokenEnfermeiro: string;
  let tokenEnfermeiraB: string;
  let tokenTecnicoA: string;
  let tokenTecnicoB: string;
  let tecnicoAId: mongoose.Types.ObjectId;
  let tecnicoBId: mongoose.Types.ObjectId;
  let administradorId: mongoose.Types.ObjectId;
  let escalaId: mongoose.Types.ObjectId;
  let setorId: mongoose.Types.ObjectId;
  let ids: { profissionalA: mongoose.Types.ObjectId; profissionalB: mongoose.Types.ObjectId; vinculoA: mongoose.Types.ObjectId; vinculoB: mongoose.Types.ObjectId };
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const login = async (email: string, perfil?: string) =>
    (await http.post('/auth/login').send({ email, senha: SENHA, perfil }).expect(200)).body.accessToken as string;

  beforeAll(async () => {
    banco = await iniciarBanco('nurseflow_trocas');
    await aplicarMigrations(banco.uri);
    process.env.MONGODB_URI = banco.uri;
    process.env.JWT_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
    process.env.PROFISSIONAL_SENHA_PADRAO = SENHA;
    process.env.TROCA_JANELA_MAX_DIAS = '120';
    const { AppModule } = await import('../src/app.module.js');
    const modulo = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = modulo.createNestApplication(); configurarApp(app); configurarSwagger(app); await app.init();
    jest.useFakeTimers({ now: new Date('2026-11-01T10:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
    http = request(app.getHttpServer()); mongo = new mongoose.mongo.MongoClient(banco.uri);
    const usuarios = app.get(UsuariosService);
    const coord = await usuarios.criar({ nome: 'Coordenação', email: 'coord-trocas@nurseflow.com', cpf: '11144477735', senha: await AuthService.gerarHashSenha(SENHA), tipoUsuario: TipoUsuario.ADMINISTRADOR });
    await usuarios.criarAdministrador(coord._id);
    tokenCoord = await login('coord-trocas@nurseflow.com', 'coordenacao');
    const setorTrocas = await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'Unidade de teste de trocas', plantao24h: { enfermeiros: 0, tecnicos: 0 } }).expect(201);
    const profissional = await http.post('/profissionais').set(auth(tokenCoord)).send({ nome: 'Ana Souza', cpf: '529.982.247-25', coren: 'COREN-CE 700001', formacao: 'enfermeiro', tipoVinculo: 'clt', email: 'ana-trocas@nurseflow.com', setorId: setorTrocas.body.id }).expect(201);
    tokenEnfermeiro = await login('ana-trocas@nurseflow.com');
    const profissionalBResponse = await http.post('/profissionais').set(auth(tokenCoord)).send({ nome: 'Beatriz Lima', cpf: '390.533.447-05', coren: 'COREN-CE 700002', formacao: 'enfermeiro', tipoVinculo: 'clt', email: 'bia-trocas@nurseflow.com', setorId: setorTrocas.body.id }).expect(201);
    tokenEnfermeiraB = await login('bia-trocas@nurseflow.com');
    const tecnicoAResponse = await http.post('/profissionais').set(auth(tokenCoord)).send({ nome: 'Rafael Técnico', cpf: '168.995.350-09', coren: 'COREN-CE 700003', formacao: 'tecnico', tipoVinculo: 'clt', email: 'rafael-tecnico-trocas@nurseflow.com', setorId: setorTrocas.body.id }).expect(201);
    const tecnicoBResponse = await http.post('/profissionais').set(auth(tokenCoord)).send({ nome: 'Daniel Técnico', cpf: '86288366757', coren: 'COREN-CE 700004', formacao: 'tecnico', tipoVinculo: 'clt', email: 'daniel-tecnico-trocas@nurseflow.com', setorId: setorTrocas.body.id }).expect(201);
    tokenTecnicoA = await login('rafael-tecnico-trocas@nurseflow.com');
    tokenTecnicoB = await login('daniel-tecnico-trocas@nurseflow.com');
    tecnicoAId = new mongoose.Types.ObjectId(tecnicoAResponse.body.id);
    tecnicoBId = new mongoose.Types.ObjectId(tecnicoBResponse.body.id);
    const idA = new mongoose.Types.ObjectId(); const idB = new mongoose.Types.ObjectId();
    ids = { profissionalA: new mongoose.Types.ObjectId(profissional.body.id), profissionalB: new mongoose.Types.ObjectId(profissionalBResponse.body.id), vinculoA: idA, vinculoB: idB };
    const admin = await mongo.db().collection('administradores').findOne({ usuarioId: new mongoose.Types.ObjectId(coord.id) });
    administradorId = admin!._id as mongoose.Types.ObjectId;
    escalaId = new mongoose.Types.ObjectId();
    const setor = setorTrocas;
    setorId = new mongoose.Types.ObjectId(setor.body.id);
    const plantaoA = new mongoose.Types.ObjectId(); const plantaoB = new mongoose.Types.ObjectId();
    const db = mongo.db();
    await db.collection('escalas').insertOne({ _id: escalaId, administradorId, mes: 11, ano: 2026, status: 'publicada', revisao: 1, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} });
    await db.collection('plantoes').insertMany([
      { _id: plantaoA, escalaId, setorId: new mongoose.Types.ObjectId(setor.body.id), data: new Date('2026-11-05T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: plantaoB, escalaId, setorId: new mongoose.Types.ObjectId(setor.body.id), data: new Date('2026-11-18T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
    ]);
    await db.collection('profissionaisRelacionados').insertMany([
      { _id: idA, plantaoId: plantaoA, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: true, origemCobertura: 'regular' },
      { _id: idB, plantaoId: plantaoB, profissionalId: ids.profissionalB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ]);
    await db.collection('versoesEscala').insertOne({ escalaId, numero: 1, mes: 11, ano: 2026, publicadoPor: administradorId,
      publicadoEm: new Date(), snapshot: { escala: { _id: escalaId, mes: 11, ano: 2026, status: 'publicada', revisao: 1, versaoPublicada: 1, geracao: {} },
        plantoes: [{ _id: plantaoA, escalaId, setorId: new mongoose.Types.ObjectId(setor.body.id), data: new Date('2026-11-05T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
          { _id: plantaoB, escalaId, setorId: new mongoose.Types.ObjectId(setor.body.id), data: new Date('2026-11-18T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' }],
        profissionaisRelacionados: [{ _id: idA, plantaoId: plantaoA, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: true, origemCobertura: 'regular' },
          { _id: idB, plantaoId: plantaoB, profissionalId: ids.profissionalB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' }], pendencias: [], conflitos: [], avisos: [], cargas: [] }, pendenciasConfirmadas: false });
    await http.get('/configuracoes?ano=2026&mes=11').set(auth(tokenCoord)).expect(200);
  });

  afterAll(async () => { jest.useRealTimers(); await mongo?.close(); await app?.close(); await banco?.parar(); });

  it('protege as consultas e decisões com autenticação e perfil de Coordenação', async () => {
    const swagger = await http.get('/docs-json').expect(200);
    expect(swagger.body.paths['/trocas/minhas/{id}/recusar'].post.summary).toContain('Recusa pelo profissional');
    expect(swagger.body.paths['/trocas/{id}/recusar'].post.summary).toContain('Recusa administrativa pela Coordenação');
    await http.get('/trocas').expect(401);
    await http.get('/trocas').set(auth(tokenEnfermeiro)).expect(403);
    await http.get('/trocas/historico?ano=2026').expect(401);
    await http.get('/trocas/historico?ano=2026').set(auth(tokenEnfermeiro)).expect(403);
    await http.post('/trocas/64b7f0f0f0f0f0f0f0f0f0f0/aprovar').set(auth(tokenEnfermeiro)).send({}).expect(403);
    await http.post('/trocas/64b7f0f0f0f0f0f0f0f0f0f0/recusar').set(auth(tokenCoord)).send({}).expect(400);
  });

  it('lista decisões do ano, exclui pendentes e pagina por data de conclusão', async () => {
    const db = mongo.db();
    const coordenacao = await db.collection('usuarios').findOne({ email: 'coord-trocas@nurseflow.com' });
    const datas = [
      new Date('2097-02-10T12:00:00.000Z'),
      new Date('2097-06-17T12:00:00.000Z'),
      new Date('2098-01-01T12:00:00.000Z'),
    ];
    const base = {
      ano: 2097, mes: 11,
      solicitanteProfissionalId: ids.profissionalA,
      profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA,
      vinculoSolicitadoId: ids.vinculoB,
      aceite: { profissionalId: ids.profissionalB, aceitoEm: datas[0] },
      criadaEm: datas[0],
      createdAt: datas[0],
      decisaoCoordenacao: null,
    };
    const registros = await db.collection('solicitacoesTroca').insertMany([
      {
        ...base,
        status: 'aprovada',
        decisaoCoordenacao: { resultado: 'aprovada', usuarioId: coordenacao!._id, decididaEm: datas[0] },
        updatedAt: datas[0],
      },
      { ...base, status: 'recusada_pelo_profissional', updatedAt: datas[1] },
      { ...base, ano: 2098, status: 'aprovada', updatedAt: datas[2],
        decisaoCoordenacao: { resultado: 'aprovada', usuarioId: coordenacao!._id, decididaEm: datas[2] } },
      { ...base, status: 'aguardando_coordenacao', updatedAt: datas[1] },
    ]);

    try {
      await http.get('/trocas/historico?ano=2097&pagina=0').set(auth(tokenCoord)).expect(400);
      const primeira = await http.get('/trocas/historico?ano=2097&pagina=1&limite=1').set(auth(tokenCoord)).expect(200);
      expect(primeira.body).toMatchObject({ ano: 2097, pagina: 1, limite: 1, total: 2, totalPaginas: 2 });
      expect(primeira.body.itens[0]).toMatchObject({
        solicitante: { nome: 'Ana Souza' },
        profissionalSolicitado: { nome: 'Beatriz Lima' },
        resultado: 'recusada',
        responsavel: { nome: 'Beatriz Lima' },
        decididaEm: datas[1].toISOString(),
      });
      const segunda = await http.get('/trocas/historico?ano=2097&pagina=2&limite=1').set(auth(tokenCoord)).expect(200);
      expect(segunda.body.itens[0]).toMatchObject({
        resultado: 'aprovada',
        responsavel: { nome: 'Coordenação' },
        decididaEm: datas[0].toISOString(),
      });
      expect(JSON.stringify(segunda.body)).not.toMatch(/cpf|coren|email|telefone/i);
    } finally {
      await db.collection('solicitacoesTroca').deleteMany({ _id: { $in: Object.values(registros.insertedIds) } });
    }
  });

  it('lista somente pedidos aceitos, retorna contador global e paginação e não oferece criação/aceite administrativos', async () => {
    const db = mongo.db();
    await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const aguardandoResposta = await db.collection('solicitacoesTroca').insertOne({ status: 'aguardando_resposta', ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB, criadaEm: new Date(),
      aceite: null, decisaoCoordenacao: null, createdAt: new Date(), updatedAt: new Date() });
    const resposta = await http.get('/trocas?status=pendentes&ano=2026&mes=11&limite=1').set(auth(tokenCoord)).expect(200);
    expect(resposta.body).toMatchObject({ pagina: 1, limite: 1, total: 1, totalPaginas: 1, contadores: { pendentes: 1, aprovadas: 0, recusadas: 0, aguardandoCoordenacao: 1 } });
    expect(resposta.body.itens).toHaveLength(1);
    expect(resposta.body.itens[0]).toHaveProperty('aceite.aceitoEm');
    expect(resposta.body.itens[0]).not.toHaveProperty('cpf');
    await http.post('/trocas').set(auth(tokenCoord)).send({ status: 'aguardando_coordenacao' }).expect(404);
    await http.post('/trocas/64b7f0f0f0f0f0f0f0f0f0f0/aceite').set(auth(tokenEnfermeiro)).send({}).expect(404);
    await http.post(`/trocas/${aguardandoResposta.insertedId}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1,
      operacaoId: randomUUID() }).expect(409);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: aguardandoResposta.insertedId }))?.status).toBe('aguardando_resposta');
  });

  it('recusa solicitação inválida por vínculo alterado sem exigir revisão e mantém aprovação bloqueada', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    await db.collection('profissionaisRelacionados').updateOne(
      { _id: ids.vinculoA },
      { $set: { profissionalId: ids.profissionalB } },
    );
    try {
      const validacao = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
      expect(validacao.body.impedimentos.map((item: { codigo: string }) => item.codigo)).toContain('VINCULOS_INVALIDOS');
      const aprovacaoInvalida = await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({
        revisaoEsperada: 1,
        operacaoId: randomUUID(),
      });
      if (aprovacaoInvalida.status !== 409) throw new Error(JSON.stringify(aprovacaoInvalida.body));
      expect(String(aprovacaoInvalida.body.message)).toMatch(/plantão|plantões|atualizada/i);

      const operacaoId = randomUUID();
      const recusada = await http.post(`/trocas/${troca.id}/recusar`).set(auth(tokenCoord)).send({
        operacaoId,
      }).expect(200);
      expect(recusada.body.status).toBe('recusada_pela_coordenacao');
      expect(recusada.body.decisaoCoordenacao.justificativa).toBeFalsy();
      await http.post(`/trocas/${troca.id}/recusar`).set(auth(tokenCoord)).send({
        operacaoId,
      }).expect(200);
      const pendentes = await http.get('/trocas?status=pendentes&ano=2026&mes=11&limite=50').set(auth(tokenCoord)).expect(200);
      expect(pendentes.body.itens.map((item: { id: string }) => item.id)).not.toContain(troca.id);
    } finally {
      await db.collection('profissionaisRelacionados').updateOne(
        { _id: ids.vinculoA },
        { $set: { profissionalId: ids.profissionalA } },
      );
    }
  });

  it('recusa com motivo opcional sem alterar plantões e grava histórico/notificações em transação', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const operacaoSemMotivo = randomUUID();
    const responseSemMotivo = await http.post(`/trocas/${troca.id}/recusar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: operacaoSemMotivo }).expect(200);
    expect(responseSemMotivo.body.status).toBe('recusada_pela_coordenacao');
    expect(responseSemMotivo.body.decisaoCoordenacao.justificativa).toBeFalsy();
    expect(responseSemMotivo.body.historico[0].justificativa).toBeFalsy();
    const notificacoesSemMotivo = await db.collection('notificacoesTroca').find({ solicitacaoId: troca.id }).toArray();
    expect(notificacoesSemMotivo.every((item) => !item.mensagem.includes('undefined') && !item.mensagem.includes('null') && item.mensagem.includes('Sem motivo informado'))).toBe(true);
    const segundaTroca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const response = await http.post(`/trocas/${segundaTroca.id}/recusar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID(), justificativa: 'Conflito com a cobertura da unidade.' }).expect(200);
    expect(response.body.status).toBe('recusada_pela_coordenacao');
    const vinculos = await db.collection('profissionaisRelacionados').find({ _id: { $in: [ids.vinculoA, ids.vinculoB] } }).toArray();
    expect(vinculos.map((v) => v.profissionalId.toString()).sort()).toEqual([ids.profissionalA.toString(), ids.profissionalB.toString()].sort());
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(1);
    const notificacoes = await db.collection('notificacoesTroca').find({ solicitacaoId: troca.id }).toArray();
    expect(notificacoes).toHaveLength(2);
    expect(notificacoes.every((item) => item.mensagem.length > 0)).toBe(true);
    const usersDestinatarios = (await db.collection('profissionaisDaSaude').find({ _id: { $in: [ids.profissionalA, ids.profissionalB] } }).toArray()).map((item) => item.usuarioId.toString()).sort();
    expect(notificacoes.map((item) => item.destinatarioId.toString()).sort()).toEqual(usersDestinatarios);
    expect(response.body.plantaoSolicitante).toMatchObject({ horarioInicio: '07:00', horarioFim: '19:00', setor: 'Unidade de teste de trocas' });
    expect(response.body.plantaoSolicitado).toHaveProperty('data');
    expect(response.body.historico[0]).toMatchObject({ resultado: 'recusada', justificativa: 'Conflito com a cobertura da unidade.', responsavel: 'Coordenação' });
  });

  it('bloqueia validação quando a escala está em revisão e quando os plantões não são da mesma competência', async () => {
    const db = mongo.db();
    const trocaRevisao = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11, solicitanteProfissionalId: ids.profissionalA,
      profissionalSolicitadoId: ids.profissionalB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    await db.collection('escalas').updateOne({ _id: escalaId }, { $set: { status: 'em_revisao' } });
    const revisao = await http.get(`/trocas/${trocaRevisao.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(revisao.body.impedimentos.map((item: { codigo: string }) => item.codigo)).toContain('REVISAO_ABERTA');
    await http.post(`/trocas/${trocaRevisao.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(422);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: trocaRevisao.id }))?.status).toBe('aguardando_coordenacao');
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: trocaRevisao.id })).toBe(0);
    await db.collection('escalas').updateOne({ _id: escalaId }, { $set: { status: 'publicada' } });
    expect((await http.get(`/trocas/${trocaRevisao.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.apta).toBe(true);

    const outroPeriodoId = new mongoose.Types.ObjectId(); const novoPlantaoId = new mongoose.Types.ObjectId(); const novoVinculoId = new mongoose.Types.ObjectId();
    const setorId = (await db.collection('plantoes').findOne({ escalaId }))!.setorId;
    await db.collection('escalas').insertOne({ _id: outroPeriodoId, administradorId, mes: 12, ano: 2026, status: 'publicada', revisao: 1, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} });
    await db.collection('plantoes').insertOne({ _id: novoPlantaoId, escalaId: outroPeriodoId, setorId, data: new Date('2026-12-05T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
    await db.collection('profissionaisRelacionados').insertOne({ _id: novoVinculoId, plantaoId: novoPlantaoId, profissionalId: ids.profissionalB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
    const trocaPeriodo = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11, solicitanteProfissionalId: ids.profissionalA,
      profissionalSolicitadoId: ids.profissionalB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: novoVinculoId });
    const periodo = await http.get(`/trocas/${trocaPeriodo.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(periodo.body.impedimentos.map((item: { codigo: string }) => item.codigo)).toContain('COMPETENCIAS_DIFERENTES');
    await http.post(`/trocas/${trocaPeriodo.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(409);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: trocaPeriodo.id }))?.status).toBe('aguardando_coordenacao');
  });

  it('revalida status, formação, férias/ausência, descanso e carga dos dois profissionais', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { status: 'desativado' } });
    let result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) => item.mensagem.includes('não está ativo'))).toBe(true);
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { status: 'ativo' } });

    await db.collection('profissionaisRelacionados').updateOne({ _id: ids.vinculoA }, { $set: { profissionalId: ids.profissionalB } });
    result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) =>
      item.mensagem.includes('mudou na escala') ||
      item.mensagem.includes('já foi trocado'))).toBe(true);
    await db.collection('profissionaisRelacionados').updateOne({ _id: ids.vinculoA }, { $set: { profissionalId: ids.profissionalA } });

    await db.collection('profissionaisRelacionados').updateOne({ _id: ids.vinculoB }, { $set: { funcao: 'tecnico' } });
    result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) => item.mensagem.includes('categoria deste plantão'))).toBe(true);
    await db.collection('profissionaisRelacionados').updateOne({ _id: ids.vinculoB }, { $set: { funcao: 'enfermeiro' } });

    const restricaoId = new mongoose.Types.ObjectId();
    await db.collection('restricoes').insertOne({ _id: restricaoId, profissionalId: ids.profissionalA, tipo: 'ferias',
      inicio: new Date('2026-11-18T00:00:00Z'), fim: new Date('2026-11-20T23:59:59Z'), diaSemana: null });
    result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) => item.mensagem.includes('indisponível'))).toBe(true);
    await db.collection('restricoes').deleteOne({ _id: restricaoId });

    const descansoPlantao = new mongoose.Types.ObjectId(); const descansoVinculo = new mongoose.Types.ObjectId();
    await db.collection('plantoes').insertOne({ _id: descansoPlantao, escalaId, setorId: (await db.collection('plantoes').findOne({ escalaId }))!.setorId,
      data: new Date('2026-11-17T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
    await db.collection('profissionaisRelacionados').insertOne({ _id: descansoVinculo, plantaoId: descansoPlantao,
      profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
    result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) => item.mensagem.includes('intervalo insuficiente'))).toBe(true);
    await db.collection('profissionaisRelacionados').deleteOne({ _id: descansoVinculo });
    await db.collection('plantoes').deleteOne({ _id: descansoPlantao });

    const config = await db.collection('configuracoes').findOne({ chave: '2026-11' });
    await db.collection('configuracoes').updateOne({ chave: '2026-11' }, { $set: { 'cargas.clt_30.plantoes12h': 1 } });
    const cargaPlantao = new mongoose.Types.ObjectId(); const cargaVinculo = new mongoose.Types.ObjectId();
    await db.collection('plantoes').insertOne({ _id: cargaPlantao, escalaId, setorId: (await db.collection('plantoes').findOne({ escalaId }))!.setorId,
      data: new Date('2026-11-02T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
    await db.collection('profissionaisRelacionados').insertOne({ _id: cargaVinculo, plantaoId: cargaPlantao,
      profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
    result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.impedimentos.some((item: { mensagem: string }) => item.mensagem.includes('carga mensal'))).toBe(true);
    await db.collection('profissionaisRelacionados').deleteOne({ _id: cargaVinculo });
    await db.collection('plantoes').deleteOne({ _id: cargaPlantao });
    if (config) await db.collection('configuracoes').replaceOne({ _id: config._id }, config);
  });

  it('calcula a cobertura antes/depois e permite manter faltas já existentes sem agravamento', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const plantaoA = await db.collection('plantoes').findOne({ _id: (await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoA }))!.plantaoId });
    const setor = await db.collection('setores').findOne({ _id: plantaoA!.setorId });
    await db.collection('setores').updateOne({ _id: setor!._id }, { $set: { 'plantao24h.enfermeiros': 1 } });
    const result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(result.body.cobertura.antes.length).toBeGreaterThan(0);
    expect(result.body.cobertura.depois).toEqual(result.body.cobertura.antes);
    expect(result.body.impedimentos.map((item: { codigo: string }) => item.codigo)).not.toContain('COBERTURA_AGRAVADA');
    await db.collection('setores').replaceOne({ _id: setor!._id }, setor!);
  });

  it('detalha cobertura técnica por subsetor ao validar uma troca', async () => {
    const db = mongo.db();
    const subsetorA = new mongoose.Types.ObjectId(), subsetorB = new mongoose.Types.ObjectId();
    const profissional = await db.collection('profissionaisDaSaude').findOne({ _id: tecnicoAId });
    const setor = await db.collection('setores').findOne({ _id: setorId });
    const plantao = (await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoA }))!.plantaoId;
    const vinculoTecnico = new mongoose.Types.ObjectId();
    await db.collection('subsetores').insertMany([
      { _id: subsetorA, setorId, nome: 'Subsetor A', ativo: true, plantao24h: { tecnicos: 1 } },
      { _id: subsetorB, setorId, nome: 'Subsetor B', ativo: true, plantao24h: { tecnicos: 1 } },
    ]);
    await db.collection('setores').updateOne({ _id: setorId }, { $set: { 'plantao24h.enfermeiros': 1, 'plantao24h.tecnicos': 2 } });
    await db.collection('profissionaisDaSaude').updateOne({ _id: tecnicoAId }, { $set: { subsetorId: subsetorA } });
    await db.collection('profissionaisRelacionados').insertOne({ _id: vinculoTecnico, plantaoId: plantao, profissionalId: tecnicoAId, funcao: 'tecnico', lideranca: false, origemCobertura: 'regular' });
    try {
      const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
        solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
        vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
      const result = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
      expect(result.body.cobertura.antes).toContainEqual(expect.objectContaining({
        setorId: String(setorId), subsetorId: String(subsetorB), data: '2026-11-05', turno: 'diurno', funcao: 'tecnicos', faltam: 1,
      }));
      expect(result.body.cobertura.antes).not.toContainEqual(expect.objectContaining({
        setorId: String(setorId), subsetorId: String(subsetorA), data: '2026-11-05', turno: 'diurno', funcao: 'tecnicos',
      }));
      expect(result.body.cobertura.depois).toEqual(result.body.cobertura.antes);
    } finally {
      await db.collection('profissionaisRelacionados').deleteOne({ _id: vinculoTecnico });
      await db.collection('profissionaisDaSaude').replaceOne({ _id: tecnicoAId }, profissional!);
      await db.collection('setores').replaceOne({ _id: setorId }, setor!);
      await db.collection('subsetores').deleteMany({ _id: { $in: [subsetorA, subsetorB] } });
    }
  });

  it('faz rollback integral quando falha uma etapa posterior à alteração dos vínculos', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const notificacoes = app.get(getModelToken(NotificacaoTroca.name)) as { insertMany: (...args: unknown[]) => Promise<unknown> };
    const spy = jest.spyOn(notificacoes, 'insertMany').mockRejectedValueOnce(new Error('falha injetada ao persistir eventos'));
    try {
      await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(500);
    } finally { spy.mockRestore(); }
    expect((await db.collection('solicitacoesTroca').findOne({ _id: troca.id }))?.status).toBe('aguardando_coordenacao');
    expect((await db.collection('escalas').findOne({ _id: escalaId }))?.versaoPublicada).toBe(1);
    expect(await db.collection('versoesEscala').countDocuments({ escalaId })).toBe(1);
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(0);
    expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(0);
    const vinculos = await db.collection('profissionaisRelacionados').find({ _id: { $in: [ids.vinculoA, ids.vinculoB] } }).toArray();
    expect(vinculos.find((v) => v._id.equals(ids.vinculoA))?.profissionalId.equals(ids.profissionalA)).toBe(true);
    expect(vinculos.find((v) => v._id.equals(ids.vinculoB))?.profissionalId.equals(ids.profissionalB)).toBe(true);
  });

  it('revalida e aprova a permuta com versão oficial nova, preservando vínculos e metadados; retry é idempotente', async () => {
    const db = mongo.db();
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: ids.profissionalA, profissionalSolicitadoId: ids.profissionalB,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const validacao = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(validacao.body).toMatchObject({ apta: true, revisaoEsperada: 1, versaoPublicada: 1, limiteTrocas: 3 });
    const operation = randomUUID();
    const body = { revisaoEsperada: 1, operacaoId: operation };
    const response = await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send(body).expect(200);
    expect(response.body.status).toBe('aprovada');
    expect(response.body.plantaoSolicitante).toHaveProperty('data');
    expect(response.body.plantaoSolicitado).toHaveProperty('data');
    expect(response.body.historico[0]).toMatchObject({ resultado: 'aprovada', responsavel: 'Coordenação' });
    const retry = await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send(body).expect(200);
    expect(retry.body.status).toBe('aprovada');
    const vinculos = await db.collection('profissionaisRelacionados').find({ _id: { $in: [ids.vinculoA, ids.vinculoB] } }).toArray();
    expect(vinculos.find((v) => v._id.equals(ids.vinculoA))?.profissionalId.equals(ids.profissionalB)).toBe(true);
    expect(vinculos.find((v) => v._id.equals(ids.vinculoB))?.profissionalId.equals(ids.profissionalA)).toBe(true);
    expect(vinculos.find((v) => v._id.equals(ids.vinculoA))).toMatchObject({ funcao: 'enfermeiro', lideranca: true, origemCobertura: 'regular' });
    expect(await db.collection('versoesEscala').countDocuments({ escalaId })).toBe(2);
    expect(await db.collection('versoesEscala').countDocuments({ escalaId, numero: 2 })).toBe(1);
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(1);
    const notificacoes = await db.collection('notificacoesTroca').find({ solicitacaoId: troca.id }).toArray();
    expect(notificacoes).toHaveLength(2);
    expect(notificacoes.every((item) => item.mensagem.includes('aprovada') || item.titulo.includes('aprovada'))).toBe(true);
    expect(await db.collection('solicitacoesTroca').countDocuments({ status: 'aprovada', ano: 2026, mes: 11, $or: [{ solicitanteProfissionalId: ids.profissionalA }, { profissionalSolicitadoId: ids.profissionalA }] })).toBe(1);
    expect(await db.collection('escalas').findOne({ _id: escalaId })).toMatchObject({ versaoPublicada: 2, revisao: 2 });
    const versaoAnterior = await db.collection('versoesEscala').findOne({ escalaId, numero: 1 });
    expect(versaoAnterior?.snapshot.profissionaisRelacionados.map((item: { profissionalId: mongoose.Types.ObjectId }) => item.profissionalId.toString()).sort())
      .toEqual([ids.profissionalA.toString(), ids.profissionalB.toString()].sort());
    const aprovadas = await http.get('/trocas?status=aprovadas&ano=2026&mes=11').set(auth(tokenCoord)).expect(200);
    expect(aprovadas.body.contadores).toMatchObject({ aprovadas: 1 });
    expect(aprovadas.body.itens.map((item: { id: string }) => item.id)).toContain(String(troca.id));
    expect(aprovadas.body.itens[0]).not.toHaveProperty('cpf');
  });

  it('serializa decisões concorrentes em vínculos compartilhados e atende retries simultâneos com a mesma chave', async () => {
    const db = mongo.db();
    const vinculoA = await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoA });
    const vinculoB = await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoB });
    const winner = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: vinculoA!.profissionalId, profissionalSolicitadoId: vinculoB!.profissionalId,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const contender = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11,
      solicitanteProfissionalId: vinculoA!.profissionalId, profissionalSolicitadoId: vinculoB!.profissionalId,
      vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const revisaoEsperada = (await db.collection('escalas').findOne({ _id: escalaId }))!.revisao;
    const operacaoWinner = randomUUID(); const operacaoContender = randomUUID();
    const [respostaWinner, respostaContender] = await Promise.all([
      http.post(`/trocas/${winner.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada, operacaoId: operacaoWinner }),
      http.post(`/trocas/${contender.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada, operacaoId: operacaoContender }),
    ]);
    expect([respostaWinner.status, respostaContender.status].filter((status) => status === 200)).toHaveLength(1);
    expect([respostaWinner.status, respostaContender.status].filter((status) => [409, 422].includes(status))).toHaveLength(1);
    const vencedorId = respostaWinner.status === 200 ? winner.id : contender.id;
    const perdedorId = respostaWinner.status === 200 ? contender.id : winner.id;
    const operacaoEfetivada = respostaWinner.status === 200 ? operacaoWinner : operacaoContender;
    const repeticoes = await Promise.all([1, 2].map(() => http.post(`/trocas/${vencedorId}/aprovar`).set(auth(tokenCoord))
      .send({ revisaoEsperada, operacaoId: operacaoEfetivada })));
    expect(repeticoes.map((response) => response.status)).toEqual([200, 200]);
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: vencedorId })).toBe(1);
    expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: vencedorId })).toBe(2);
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: perdedorId })).toBe(0);
    expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: perdedorId })).toBe(0);
    expect((await db.collection('escalas').findOne({ _id: escalaId }))?.versaoPublicada).toBe(revisaoEsperada + 1);
  });

  it('conta o limite mensal por participante, permite exceção justificada e não ignora outros bloqueios', async () => {
    const db = mongo.db();
    const vinculoA = await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoA });
    const vinculoB = await db.collection('profissionaisRelacionados').findOne({ _id: ids.vinculoB });
    const participanteA = vinculoA!.profissionalId as mongoose.Types.ObjectId;
    const participanteB = vinculoB!.profissionalId as mongoose.Types.ObjectId;
    await criarSolicitacaoAceitaFixture(db, { status: 'aprovada', ano: 2026, mes: 11, solicitanteProfissionalId: participanteA,
      profissionalSolicitadoId: participanteB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const recusada = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11, solicitanteProfissionalId: participanteA,
      profissionalSolicitadoId: participanteB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const revisao = (await db.collection('escalas').findOne({ _id: escalaId }))!.revisao;
    await http.post(`/trocas/${recusada.id}/recusar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisao,
      operacaoId: randomUUID(), justificativa: 'Esta recusa não consome limite.' }).expect(200);
    const troca = await criarSolicitacaoAceitaFixture(db, { ano: 2026, mes: 11, solicitanteProfissionalId: participanteA,
      profissionalSolicitadoId: participanteB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const validacao = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(validacao.body.contagemTrocas).toEqual(expect.arrayContaining([
      expect.objectContaining({ profissionalId: String(participanteA), aprovadas: 3 }),
      expect.objectContaining({ profissionalId: String(participanteB), aprovadas: 3 }),
    ]));
    expect(validacao.body.avisos.map((item: { codigo: string }) => item.codigo)).toContain('LIMITE_ATINGIDO');
    const operacaoId = randomUUID();
    await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisao,
      operacaoId, excecaoLimite: false }).expect(422);
    const plantaoRecebidoPorA = await db.collection('plantoes').findOne({ _id: vinculoB!.plantaoId });
    const restricaoId = new mongoose.Types.ObjectId();
    await db.collection('restricoes').insertOne({ _id: restricaoId, profissionalId: participanteA, tipo: 'ausencia',
      inicio: plantaoRecebidoPorA!.data, fim: plantaoRecebidoPorA!.data, diaSemana: null });
    const comOutroBloqueio = await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisao,
      operacaoId, excecaoLimite: true, justificativa: 'Exceção excepcional autorizada.' }).expect(422);
    expect(comOutroBloqueio.body.impedimentos).toEqual(expect.arrayContaining([expect.objectContaining({ codigo: 'REGRA_ESCALA' })]));
    await db.collection('restricoes').deleteOne({ _id: restricaoId });
    const aprovada = await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisao,
      operacaoId, excecaoLimite: true, justificativa: 'Exceção excepcional autorizada.' }).expect(200);
    expect(aprovada.body.status).toBe('aprovada');
    expect(aprovada.body.historico[0]).toMatchObject({ excecaoLimite: true, justificativa: 'Exceção excepcional autorizada.' });
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id, excecaoLimite: true })).toBe(1);
  });

  it('creates and accepts a professional request before it enters the coordination queue', async () => {
    const db = mongo.db();
    const month = 1;
    const year = 2027;
    await http.get('/configuracoes?ano=2027&mes=1').set(auth(tokenCoord)).expect(200);
    await db.collection('configuracoes').updateOne({ chave: '2027-01' }, { $set: { limiteTrocas: 3, cargas: { clt_31: { plantoes24h: 5, plantoes12h: 2 } } } }, { upsert: true });
    const idEscala = new mongoose.Types.ObjectId();
    const linkA = new mongoose.Types.ObjectId(); const linkB = new mongoose.Types.ObjectId();
    const shiftA = new mongoose.Types.ObjectId(); const shiftB = new mongoose.Types.ObjectId();
    const plantoes = [
      { _id: shiftA, escalaId: idEscala, setorId, data: new Date('2027-01-18T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: shiftB, escalaId: idEscala, setorId, data: new Date('2027-01-19T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
    ];
    const vinculos = [
      { _id: linkA, plantaoId: shiftA, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
      { _id: linkB, plantaoId: shiftB, profissionalId: ids.profissionalB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ];
    await db.collection('escalas').insertOne({ _id: idEscala, administradorId, mes: month, ano: year, status: 'em_revisao', revisao: 2, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} });
    await db.collection('plantoes').insertMany(plantoes);
    await db.collection('profissionaisRelacionados').insertMany(vinculos);
    await db.collection('versoesEscala').insertOne({ escalaId: idEscala, numero: 1, mes: month, ano: year, publicadoPor: administradorId, publicadoEm: new Date(),
      snapshot: { escala: { _id: idEscala, mes: month, ano: year, status: 'publicada', revisao: 1, versaoPublicada: 1, geracao: {} }, plantoes, profissionaisRelacionados: vinculos, pendencias: [], conflitos: [], avisos: [], cargas: [] }, pendenciasConfirmadas: false });
    const outroSetor = await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'Outro setor de enfermeiros', plantao24h: { enfermeiros: 0, tecnicos: 0 } }).expect(201);
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId: new mongoose.Types.ObjectId(outroSetor.body.id) } });
    expect((await http.get(`/trocas/minhas/plantoes/${linkA}/candidatos`).set(auth(tokenEnfermeiro)).expect(200)).body.itens).toHaveLength(0);
    const incompativel = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkA), vinculoSolicitadoId: String(linkB), versaoOficialEsperada: 1, operacaoId: randomUUID() }).expect(422);
    expect(JSON.stringify(incompativel.body)).toMatch(/mesmo setor/);
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId } });
    const candidatos = await http.get(`/trocas/minhas/plantoes/${linkA}/candidatos`).set(auth(tokenEnfermeiro)).expect(200);
    expect(candidatos.body.itens).toHaveLength(1);
    expect(candidatos.body.itens[0]).toMatchObject({ vinculoId: String(linkB), profissional: { nome: 'Beatriz Lima' } });
    const createOperationId = randomUUID();
    const created = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkA), vinculoSolicitadoId: String(linkB), versaoOficialEsperada: 1, operacaoId: createOperationId }).expect(201);
    const repeated = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkA), vinculoSolicitadoId: String(linkB), versaoOficialEsperada: 1, operacaoId: createOperationId });
    if (repeated.status !== 201) throw new Error(JSON.stringify({ body: repeated.body, event: await db.collection('eventosTrocaProfissional').findOne({ operacaoId: createOperationId }) }));
    expect(repeated.body.id).toBe(created.body.id);
    expect(await db.collection('eventosTrocaProfissional').countDocuments({ operacaoId: createOperationId })).toBe(1);
    await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkB), vinculoSolicitadoId: String(linkA), versaoOficialEsperada: 1, operacaoId: createOperationId }).expect(409);
    expect(created.body.status).toBe('aguardando_resposta');
    const before = await http.get('/trocas?status=pendentes&pagina=1&limite=50').set(auth(tokenCoord)).expect(200);
    expect(before.body.itens.map((item: { id: string }) => item.id)).not.toContain(created.body.id);
    const acceptOperationId = randomUUID();
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId: new mongoose.Types.ObjectId(outroSetor.body.id) } });
    const aceiteBloqueado = await http.post(`/trocas/minhas/${created.body.id}/aceite`).set(auth(tokenEnfermeiraB)).send({ operacaoId: randomUUID() }).expect(422);
    expect(JSON.stringify(aceiteBloqueado.body)).toMatch(/mesmo setor/);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(created.body.id) }))?.status).toBe('aguardando_resposta');
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId } });
    await http.post(`/trocas/minhas/${created.body.id}/aceite`).set(auth(tokenEnfermeiraB)).send({ operacaoId: acceptOperationId }).expect(200);
    await http.post(`/trocas/minhas/${created.body.id}/aceite`).set(auth(tokenEnfermeiraB)).send({ operacaoId: acceptOperationId }).expect(200);
    expect(await db.collection('eventosTrocaProfissional').countDocuments({ operacaoId: acceptOperationId })).toBe(1);
    const after = await http.get('/trocas?status=pendentes&pagina=1&limite=50').set(auth(tokenCoord)).expect(200);
    expect(after.body.itens.filter((item: { id: string }) => item.id === created.body.id)).toHaveLength(1);
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: linkA }))!.profissionalId.toString()).toBe(String(ids.profissionalA));
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: linkB }))!.profissionalId.toString()).toBe(String(ids.profissionalB));
    const revisaoAberta = await http.get(`/trocas/${created.body.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(revisaoAberta.body.impedimentos).toEqual(expect.arrayContaining([expect.objectContaining({ codigo: 'REVISAO_ABERTA' })]));
    await http.post(`/trocas/${created.body.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisaoAberta.body.revisaoEsperada,
      operacaoId: randomUUID() }).expect(422);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(created.body.id) }))?.status).toBe('aguardando_coordenacao');
    await db.collection('escalas').updateOne({ _id: idEscala }, { $set: { status: 'publicada' } });
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId: new mongoose.Types.ObjectId(outroSetor.body.id) } });
    const bloqueada = await http.get(`/trocas/${created.body.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(bloqueada.body.impedimentos).toEqual(expect.arrayContaining([expect.objectContaining({ codigo: 'SETOR_DIFERENTE' })]));
    await http.post(`/trocas/${created.body.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: bloqueada.body.revisaoEsperada, operacaoId: randomUUID() }).expect(422);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(created.body.id) }))?.status).toBe('aguardando_coordenacao');
    await db.collection('profissionaisDaSaude').updateOne({ _id: ids.profissionalB }, { $set: { setorId } });
    const validation = await http.get(`/trocas/${created.body.id}/validacao`).set(auth(tokenCoord)).expect(200);
    await http.post(`/trocas/${created.body.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: validation.body.revisaoEsperada, operacaoId: randomUUID() }).expect(200);
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: linkA }))!.profissionalId.toString()).toBe(String(ids.profissionalB));
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: linkB }))!.profissionalId.toString()).toBe(String(ids.profissionalA));
    expect((await http.get(`/trocas/minhas/${created.body.id}`).set(auth(tokenEnfermeiro)).expect(200)).body.status).toBe('aprovada');
    expect((await http.get(`/trocas/minhas/${created.body.id}`).set(auth(tokenEnfermeiraB)).expect(200)).body.status).toBe('aprovada');
    expect((await http.get('/notificacoes/trocas').set(auth(tokenEnfermeiro)).expect(200)).body.notificacoes.map((item: { titulo: string }) => item.titulo)).toContain('Troca de plantão aprovada');
    expect((await http.get('/notificacoes/trocas').set(auth(tokenEnfermeiraB)).expect(200)).body.notificacoes.map((item: { titulo: string }) => item.titulo)).toContain('Troca de plantão aprovada');
    const original = await db.collection('versoesEscala').findOne({ escalaId: idEscala, numero: 1 });
    expect((original!.snapshot as { profissionaisRelacionados: { profissionalId: mongoose.Types.ObjectId }[] }).profissionaisRelacionados.map((item) => item.profissionalId.toString())).toEqual([String(ids.profissionalA), String(ids.profissionalB)]);
    const reversa = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkB), vinculoSolicitadoId: String(linkA), versaoOficialEsperada: 2, operacaoId: randomUUID() }).expect(201);
    await http.post(`/trocas/minhas/${reversa.body.id}/recusar`).set(auth(tokenEnfermeiraB)).send({ operacaoId: randomUUID() }).expect(200);
    expect((await http.get(`/trocas/minhas/${reversa.body.id}`).set(auth(tokenEnfermeiro)).expect(200)).body.status).toBe('recusada_pelo_profissional');
    const cancelarAntes = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkB), vinculoSolicitadoId: String(linkA), versaoOficialEsperada: 2, operacaoId: randomUUID() }).expect(201);
    const cancelada = await http.post(`/trocas/minhas/${cancelarAntes.body.id}/cancelar`).set(auth(tokenEnfermeiro)).send({ operacaoId: randomUUID() }).expect(200);
    expect(cancelada.body.status).toBe('cancelada');
    const cancelarApos = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(linkB), vinculoSolicitadoId: String(linkA), versaoOficialEsperada: 2, operacaoId: randomUUID() }).expect(201);
    await http.post(`/trocas/minhas/${cancelarApos.body.id}/aceite`).set(auth(tokenEnfermeiraB)).send({ operacaoId: randomUUID() }).expect(200);
    await http.post(`/trocas/minhas/${cancelarApos.body.id}/cancelar`).set(auth(tokenEnfermeiro)).send({ operacaoId: randomUUID() }).expect(200);
    expect((await http.get('/trocas?status=pendentes&pagina=1&limite=50').set(auth(tokenCoord)).expect(200)).body.itens.map((item: { id: string }) => item.id)).not.toContain(cancelarApos.body.id);

    await http.get('/configuracoes?ano=2026&mes=11').set(auth(tokenCoord)).expect(200);
    let refusalScale = (await db.collection('escalas').findOne({ mes: 12, ano: 2026 }))?._id as mongoose.Types.ObjectId | undefined;
    if (!refusalScale) {
      refusalScale = new mongoose.Types.ObjectId();
      await db.collection('escalas').insertOne({ _id: refusalScale, administradorId, mes: 12, ano: 2026, status: 'publicada', revisao: 1, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} });
    }
    await http.get('/configuracoes?ano=2026&mes=12').set(auth(tokenCoord)).expect(200);
    const refusalLinkA = new mongoose.Types.ObjectId(); const refusalLinkB = new mongoose.Types.ObjectId();
    const refusalShiftA = new mongoose.Types.ObjectId(); const refusalShiftB = new mongoose.Types.ObjectId();
    const refusalShifts = [
      { _id: refusalShiftA, escalaId: refusalScale, setorId, data: new Date('2026-12-18T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: refusalShiftB, escalaId: refusalScale, setorId, data: new Date('2026-12-19T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
    ];
    const refusalLinks = [
      { _id: refusalLinkA, plantaoId: refusalShiftA, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
      { _id: refusalLinkB, plantaoId: refusalShiftB, profissionalId: ids.profissionalB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ];
    await db.collection('plantoes').insertMany(refusalShifts); await db.collection('profissionaisRelacionados').insertMany(refusalLinks);
    await db.collection('versoesEscala').insertOne({ escalaId: refusalScale, numero: 1, mes: 12, ano: 2026, publicadoPor: administradorId, publicadoEm: new Date(),
      snapshot: { escala: { _id: refusalScale, mes: 12, ano: 2026, status: 'publicada', revisao: 1, versaoPublicada: 1, geracao: {} }, plantoes: refusalShifts, profissionaisRelacionados: refusalLinks, pendencias: [], conflitos: [], avisos: [], cargas: [] }, pendenciasConfirmadas: false });
    const refused = await http.post('/trocas/minhas').set(auth(tokenEnfermeiro)).send({ vinculoSolicitanteId: String(refusalLinkA), vinculoSolicitadoId: String(refusalLinkB), versaoOficialEsperada: 1, operacaoId: randomUUID() }).expect(201);
    await http.post(`/trocas/minhas/${refused.body.id}/aceite`).set(auth(tokenEnfermeiraB)).send({ operacaoId: randomUUID() }).expect(200);
    const refusalValidation = await http.get(`/trocas/${refused.body.id}/validacao`).set(auth(tokenCoord)).expect(200);
    await http.post(`/trocas/${refused.body.id}/recusar`).set(auth(tokenCoord)).send({ revisaoEsperada: refusalValidation.body.revisaoEsperada, operacaoId: randomUUID(), justificativa: 'Cobertura incompatível no período.' }).expect(200);
    const refusalDetail = await http.get(`/trocas/minhas/${refused.body.id}`).set(auth(tokenEnfermeiro)).expect(200);
    expect(refusalDetail.body.decisaoCoordenacao.justificativa).toBe('Cobertura incompatível no período.');
    expect((await http.get(`/trocas/minhas/${refused.body.id}`).set(auth(tokenEnfermeiraB)).expect(200)).body.decisaoCoordenacao.justificativa).toBe('Cobertura incompatível no período.');
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: refusalLinkA }))!.profissionalId.toString()).toBe(String(ids.profissionalA));
    expect(await db.collection('versoesEscala').countDocuments({ escalaId: refusalScale })).toBe(1);
  });
  it('homologa troca ponta a ponta entre dois Técnicos sem permitir plantão de Enfermeiro', async () => {
    const db = mongo.db();
    await http.get('/configuracoes?ano=2027&mes=2').set(auth(tokenCoord)).expect(200);
    await db.collection('configuracoes').updateOne({ chave: '2027-02' }, { $set: { limiteTrocas: 3, limitePlantoes: 20, cargas: { clt_28: { plantoes24h: 20, plantoes12h: 20 } } } }, { upsert: true });
    const escalaIdTecnicos = new mongoose.Types.ObjectId();
    await db.collection('escalas').insertOne({ _id: escalaIdTecnicos, administradorId, mes: 2, ano: 2027, status: 'publicada', revisao: 1, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} });
    const setorTecnico = await http.post('/setores').set(auth(tokenCoord)).send({
      nome: 'Setor de técnicos com subsetores', plantao24h: { enfermeiros: 0 },
      subsetores: [{ nome: 'Adulto', plantao24h: { tecnicos: 0 } }, { nome: 'Infantil', plantao24h: { tecnicos: 0 } }],
    }).expect(201);
    const setorAId = new mongoose.Types.ObjectId(setorTecnico.body.id);
    const setorBId = setorAId;
    const subA = new mongoose.Types.ObjectId(setorTecnico.body.subsetores[0].id);
    const subB = new mongoose.Types.ObjectId(setorTecnico.body.subsetores[1].id);
    await db.collection('profissionaisDaSaude').updateOne({ _id: tecnicoAId }, { $set: { setorId: setorAId, subsetorId: subA } });
    await db.collection('profissionaisDaSaude').updateOne({ _id: tecnicoBId }, { $set: { setorId: setorAId, subsetorId: subB } });
    const plantaoTecnicoA = new mongoose.Types.ObjectId();
    const plantaoTecnicoB = new mongoose.Types.ObjectId();
    const enfermeiroNoTecnico = new mongoose.Types.ObjectId();
    const vinculoTecnicoA = new mongoose.Types.ObjectId();
    const vinculoTecnicoB = new mongoose.Types.ObjectId();
    const vinculoEnfermeiro = new mongoose.Types.ObjectId();
    await db.collection('plantoes').insertMany([
      { _id: plantaoTecnicoA, escalaId: escalaIdTecnicos, setorId: setorAId, data: new Date('2027-02-10T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: plantaoTecnicoB, escalaId: escalaIdTecnicos, setorId: setorBId, data: new Date('2027-02-11T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: enfermeiroNoTecnico, escalaId: escalaIdTecnicos, setorId: setorAId, data: new Date('2027-02-12T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
    ]);
    await db.collection('profissionaisRelacionados').insertMany([
      { _id: vinculoTecnicoA, plantaoId: plantaoTecnicoA, profissionalId: tecnicoAId, funcao: 'tecnico', lideranca: false, origemCobertura: 'regular' },
      { _id: vinculoTecnicoB, plantaoId: plantaoTecnicoB, profissionalId: tecnicoBId, funcao: 'tecnico', lideranca: false, origemCobertura: 'regular' },
      { _id: vinculoEnfermeiro, plantaoId: enfermeiroNoTecnico, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ]);
    const snapshot = {
      escala: { _id: escalaIdTecnicos, mes: 2, ano: 2027, status: 'publicada', revisao: 1, versaoPublicada: 1, geracao: {} },
      plantoes: await db.collection('plantoes').find({ escalaId: escalaIdTecnicos }).toArray(),
      profissionaisRelacionados: await db.collection('profissionaisRelacionados').find({ _id: { $in: [vinculoTecnicoA, vinculoTecnicoB, vinculoEnfermeiro] } }).toArray(),
      pendencias: [], conflitos: [], avisos: [], cargas: [],
    };
    await db.collection('versoesEscala').updateOne({ escalaId: escalaIdTecnicos, numero: 1 }, { $set: { escalaId: escalaIdTecnicos, numero: 1, mes: 2, ano: 2027, publicadoPor: administradorId, publicadoEm: new Date(), snapshot, pendenciasConfirmadas: false } }, { upsert: true });

    const validacaoPesada = jest.spyOn(app.get(TrocasService), 'validarParEmMemoria');
    const diferentes = await http.get(`/trocas/minhas/plantoes/${vinculoTecnicoA}/candidatos`).set(auth(tokenTecnicoA)).expect(200);
    expect(diferentes.body.itens.map((item: { vinculoId: string }) => item.vinculoId)).not.toContain(String(vinculoTecnicoB));
    expect(validacaoPesada.mock.calls.some((args) => args[1] === String(vinculoTecnicoB))).toBe(false);
    validacaoPesada.mockRestore();
    const recusada = await http.post('/trocas/minhas').set(auth(tokenTecnicoA)).send({ vinculoSolicitanteId: String(vinculoTecnicoA), vinculoSolicitadoId: String(vinculoTecnicoB), versaoOficialEsperada: 1, operacaoId: randomUUID() }).expect(422);
    expect(JSON.stringify(recusada.body)).toMatch(/mesmo setor e sub-setor/);
    await db.collection('profissionaisDaSaude').updateOne({ _id: tecnicoBId }, { $set: { subsetorId: null } });
    const semSubsetor = await http.get(`/trocas/minhas/plantoes/${vinculoTecnicoA}/candidatos`).set(auth(tokenTecnicoA)).expect(200);
    expect(semSubsetor.body.itens.map((item: { vinculoId: string }) => item.vinculoId)).not.toContain(String(vinculoTecnicoB));
    await db.collection('profissionaisDaSaude').updateOne({ _id: tecnicoBId }, { $set: { subsetorId: subA } });
    const candidatos = await http.get(`/trocas/minhas/plantoes/${vinculoTecnicoA}/candidatos`).set(auth(tokenTecnicoA)).expect(200);
    expect(candidatos.body.itens.map((item: { vinculoId: string }) => item.vinculoId)).toContain(String(vinculoTecnicoB));
    expect(candidatos.body.itens.map((item: { vinculoId: string }) => item.vinculoId)).not.toContain(String(vinculoEnfermeiro));

    await http.post('/trocas/minhas').set(auth(tokenTecnicoA)).send({ vinculoSolicitanteId: String(vinculoTecnicoA), vinculoSolicitadoId: String(vinculoEnfermeiro), versaoOficialEsperada: 1, operacaoId: randomUUID() }).expect(422);

    const solicitada = await http.post('/trocas/minhas').set(auth(tokenTecnicoA)).send({ vinculoSolicitanteId: String(vinculoTecnicoA), vinculoSolicitadoId: String(vinculoTecnicoB), versaoOficialEsperada: 1, operacaoId: randomUUID() }).expect(201);
    expect(solicitada.body.status).toBe('aguardando_resposta');
    expect((await http.get('/trocas?status=pendentes&pagina=1&limite=50').set(auth(tokenCoord)).expect(200)).body.itens.map((item: { id: string }) => item.id)).not.toContain(solicitada.body.id);

    await http.post(`/trocas/minhas/${solicitada.body.id}/aceite`).set(auth(tokenTecnicoB)).send({ operacaoId: randomUUID() }).expect(200);
    expect((await http.get(`/trocas/minhas/${solicitada.body.id}`).set(auth(tokenTecnicoA)).expect(200)).body.status).toBe('aguardando_coordenacao');
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: vinculoTecnicoA }))!.profissionalId.toString()).toBe(String(tecnicoAId));

    const fila = await http.get('/trocas?status=pendentes&pagina=1&limite=50').set(auth(tokenCoord)).expect(200);
    expect(fila.body.itens.map((item: { id: string }) => item.id)).toContain(solicitada.body.id);
    const validacao = await http.get(`/trocas/${solicitada.body.id}/validacao`).set(auth(tokenCoord)).expect(200);
    await http.post(`/trocas/${solicitada.body.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: validacao.body.revisaoEsperada, operacaoId: randomUUID() }).expect(200);
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: vinculoTecnicoA }))!.profissionalId.toString()).toBe(String(tecnicoBId));
    expect((await db.collection('profissionaisRelacionados').findOne({ _id: vinculoTecnicoB }))!.profissionalId.toString()).toBe(String(tecnicoAId));
  });
  it('revalida ocupação no dia e transferência de extra no envio direto, aceite e aprovação', async () => {
    const db = mongo.db();
    const userA = new mongoose.Types.ObjectId(), userB = new mongoose.Types.ObjectId();
    const profA = new mongoose.Types.ObjectId(), profB = new mongoose.Types.ObjectId();
    const novoSetor = await http.post('/setores').set(auth(tokenCoord)).send({ nome: 'Setor isolado de trocas', plantao24h: { enfermeiros: 0, tecnicos: 0 } }).expect(201);
    const setorIsolado = new mongoose.Types.ObjectId(novoSetor.body.id);
    const modeloProfissional = await db.collection('profissionaisDaSaude').findOne({ _id: ids.profissionalA });
    const modeloUsuario = await db.collection('usuarios').findOne({ _id: modeloProfissional!.usuarioId });
    await db.collection('usuarios').insertMany([
      { ...modeloUsuario!, _id: userA, nome: 'Teste A', email: 'isolado-a@teste.local', cpf: '11144477736' },
      { ...modeloUsuario!, _id: userB, nome: 'Teste B', email: 'isolado-b@teste.local', cpf: '11144477737' },
    ]);
    await db.collection('profissionaisDaSaude').insertMany([
      { ...modeloProfissional!, _id: profA, usuarioId: userA, coren: 'COREN-CE 765431', setorId: setorIsolado },
      { ...modeloProfissional!, _id: profB, usuarioId: userB, coren: 'COREN-CE 765432', setorId: setorIsolado },
    ]);
    const jwt = app.get(JwtService);
    const tokenA = await jwt.signAsync({ sub: String(userA), perfil: 'enfermeiro' });
    const tokenB = await jwt.signAsync({ sub: String(userB), perfil: 'enfermeiro' });
    const esc = await db.collection('escalas').findOne({ ano: 2027, mes: 1 });
    const idEscala = esc!._id, pa = new mongoose.Types.ObjectId(), pb = new mongoose.Types.ObjectId();
    const va = new mongoose.Types.ObjectId(), vb = new mongoose.Types.ObjectId();
    const shifts = [
      { _id: pa, escalaId: idEscala, setorId: setorIsolado, data: new Date('2027-01-05T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: pb, escalaId: idEscala, setorId: setorIsolado, data: new Date('2027-01-20T00:00:00Z'), horarioInicio: '19:00', horarioFim: '07:00', duracaoHoras: 12, tipo: 'regular' },
    ];
    const links = [
      { _id: va, plantaoId: pa, profissionalId: profA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
      { _id: vb, plantaoId: pb, profissionalId: profB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ];
    await db.collection('plantoes').insertMany(shifts);
    await db.collection('profissionaisRelacionados').insertMany(links);
    await db.collection('versoesEscala').updateOne({ escalaId: idEscala, numero: esc!.versaoPublicada },
      { $push: { 'snapshot.plantoes': { $each: shifts }, 'snapshot.profissionaisRelacionados': { $each: links } } });
    await db.collection('configuracoes').updateOne({ chave: '2027-01' }, { $set: { limiteTrocas: 5, maxExtras: 10, maxExtrasClt: 10, maxExtrasConcursado: 10, limitePlantoes: 20,
      cargas: { clt_31: { plantoes24h: 10, plantoes12h: 10 } } } }, { upsert: true });
    const payload = () => ({ vinculoSolicitanteId: String(va), vinculoSolicitadoId: String(vb), versaoOficialEsperada: esc!.versaoPublicada, operacaoId: randomUUID() });
    const disponiveis = await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200);
    expect(disponiveis.body.itens.map((item: { vinculoId: string }) => item.vinculoId)).toContain(String(vb));
    const repetida = payload();
    const envios = await Promise.all([
      http.post('/trocas/minhas').set(auth(tokenA)).send(repetida),
      http.post('/trocas/minhas').set(auth(tokenA)).send(repetida),
    ]);
    expect(envios.map((response) => response.status)).toEqual([201, 201]);
    expect(envios[0].body.id).toBe(envios[1].body.id);
    const operacaoAceite = randomUUID();
    const aceites = await Promise.all([
      http.post(`/trocas/minhas/${envios[0].body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: operacaoAceite }),
      http.post(`/trocas/minhas/${envios[0].body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: operacaoAceite }),
    ]);
    expect(aceites.map((response) => response.status)).toEqual([200, 200]);
    expect(await db.collection('eventosTrocaProfissional').countDocuments({ operacaoId: repetida.operacaoId })).toBe(1);
    expect(await db.collection('eventosTrocaProfissional').countDocuments({ operacaoId: operacaoAceite })).toBe(1);
    const pedido = await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(201);
    const pedidoJanela = await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(201);
    const pendenteCoordenacao = await criarSolicitacaoAceitaFixture(db, { ano: 2027, mes: 1, solicitanteProfissionalId: profA,
      profissionalSolicitadoId: profB, vinculoSolicitanteId: va, vinculoSolicitadoId: vb });

    process.env.TROCA_JANELA_MAX_DIAS = '30';
    try {
      expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens).toEqual([]);
      expect(JSON.stringify((await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(422)).body)).toMatch(/janela/);
      await http.post(`/trocas/minhas/${pedidoJanela.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(200);
      expect((await http.get(`/trocas/${pendenteCoordenacao.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    } finally { process.env.TROCA_JANELA_MAX_DIAS = '120'; }

    jest.setSystemTime(new Date('2027-01-20T22:00:00Z'));
    try {
      const coordenacao = await db.collection('usuarios').findOne({ email: 'coord-trocas@nurseflow.com' });
      const tokenTardioA = await jwt.signAsync({ sub: String(userA), perfil: 'enfermeiro' });
      const tokenTardioB = await jwt.signAsync({ sub: String(userB), perfil: 'enfermeiro' });
      const tokenTardioCoord = await jwt.signAsync({ sub: String(coordenacao!._id), perfil: 'coordenacao' });
      await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenTardioA)).expect(409);
      await http.post('/trocas/minhas').set(auth(tokenTardioA)).send(payload()).expect(409);
      await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenTardioB)).send({ operacaoId: randomUUID() }).expect(422);
      await http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenTardioCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(422);
    } finally { jest.setSystemTime(new Date('2026-11-01T10:00:00Z')); }

    const restricaoId = new mongoose.Types.ObjectId();
    await db.collection('restricoes').insertOne({ _id: restricaoId, profissionalId: profB, tipo: 'indisponivel', inicio: shifts[0].data,
      fim: shifts[0].data, turno: 'noturno', diasSemana: [2] });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens.map((item: { vinculoId: string }) => item.vinculoId)).toContain(String(vb));
    const analiseDisponivel = await http.get(`/trocas/${pendenteCoordenacao.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(analiseDisponivel.body.impedimentos).toEqual([]);
    await db.collection('restricoes').updateOne({ _id: restricaoId }, { $set: { turno: 'diurno' } });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens).toEqual([]);
    await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(422);
    await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(422);
    await http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(422);
    await db.collection('restricoes').deleteOne({ _id: restricaoId });

    const vizinho = new mongoose.Types.ObjectId(), vinculoVizinho = new mongoose.Types.ObjectId();
    await db.collection('plantoes').insertOne({ _id: vizinho, escalaId: idEscala, setorId: setorIsolado, data: shifts[1].data, horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
    await db.collection('profissionaisRelacionados').insertOne({ _id: vinculoVizinho, plantaoId: vizinho, profissionalId: profA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens).toEqual([]);
    expect(JSON.stringify((await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(422)).body)).toMatch(/já está escalado/);
    await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(422);
    await http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(422);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(pedido.body.id) }))?.status).toBe('aguardando_resposta');
    await db.collection('profissionaisRelacionados').deleteOne({ _id: vinculoVizinho });
    await db.collection('plantoes').deleteOne({ _id: vizinho });

    const reservaId = new mongoose.Types.ObjectId();
    await db.collection('extrasProgramados').insertOne({ _id: reservaId, substitutoId: profA, setorId: setorIsolado,
      data: '2027-01-20', opcao: '12n', situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1, criadoPor: userA });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens).toEqual([]);
    await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(422);
    await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(422);
    await http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(422);
    await db.collection('extrasProgramados').deleteOne({ _id: reservaId });
    for (const [data, opcao, conflitante] of [
      ['2027-01-19', '12d', true],
      ['2027-01-18', '12n', false],
      ['2027-01-17', '24h', true],
      ['2027-01-16', '24h', false],
      ['2027-01-21', '12d', true],
      ['2027-01-22', '12d', true],
      ['2027-01-23', '12d', false],
    ] as const) {
      await db.collection('extrasProgramados').insertOne({ _id: reservaId, substitutoId: profA, setorId: setorIsolado,
        data, opcao, situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1, criadoPor: userA });
      const candidatos = (await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens as { vinculoId: string }[];
      const analise = await http.get(`/trocas/${pendenteCoordenacao.id}/validacao`).set(auth(tokenCoord)).expect(200);
      expect(candidatos.some((item) => item.vinculoId === String(vb))).toBe(!conflitante);
      expect(analise.body.impedimentos.some((item: { codigo: string }) => item.codigo === 'EXTRA_CONFLITANTE')).toBe(conflitante);
      await db.collection('extrasProgramados').deleteOne({ _id: reservaId });
    }
    await db.collection('extrasProgramados').insertOne({ _id: reservaId, substitutoId: profA, setorId: setorIsolado,
      data: '2027-01-20', opcao: '12n', situacao: 'cancelado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1, criadoPor: userA });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens.map((item: { vinculoId: string }) => item.vinculoId)).toContain(String(vb));
    expect((await http.get(`/trocas/${pendenteCoordenacao.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    await db.collection('extrasProgramados').deleteOne({ _id: reservaId });

    let liberar!: () => void;
    let iniciado!: () => void;
    const barreira = new Promise<void>((resolve) => { liberar = resolve; });
    const validacaoIniciada = new Promise<void>((resolve) => { iniciado = resolve; });
    const extrasService = app.get(ExtrasService);
    const validarExtra = extrasService.validar.bind(extrasService);
    const interceptacao = jest.spyOn(extrasService, 'validar').mockImplementation(async (...args) => {
      await validarExtra(...args);
      iniciado();
      await barreira;
    });
    const extraConcorrente = http.post('/extras').set(auth(tokenCoord)).send({ substitutoId: String(profA),
      setorId: String(setorIsolado), data: '2027-01-20', opcao: '12n', funcao: 'enfermeiro', motivo: 'reforco' }).then((response) => response);
    let resultadoExtra: request.Response;
    let resultadoAprovacao: request.Response;
    try {
      await validacaoIniciada;
      const aprovacaoConcorrente = http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord))
        .send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 100));
      liberar();
      [resultadoExtra, resultadoAprovacao] = await Promise.all([extraConcorrente, aprovacaoConcorrente]);
    } finally { liberar(); interceptacao.mockRestore(); }
    expect(resultadoExtra.status).toBe(201);
    expect(resultadoAprovacao.status).toBe(422);
    expect(JSON.stringify(resultadoAprovacao.body)).toMatch(/programação de extra/);
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profB));
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(pendenteCoordenacao.id) }))?.status).toBe('aguardando_coordenacao');
    await db.collection('extrasProgramados').deleteOne({ _id: new mongoose.Types.ObjectId(resultadoExtra.body._id) });

    const extraEditavel = await http.post('/extras').set(auth(tokenCoord)).send({ substitutoId: String(profA),
      setorId: String(setorIsolado), data: '2027-01-29', opcao: '12n', funcao: 'enfermeiro', motivo: 'reforco' }).expect(201);
    let liberarEdicao!: () => void;
    let edicaoIniciada!: () => void;
    const barreiraEdicao = new Promise<void>((resolve) => { liberarEdicao = resolve; });
    const aguardandoEdicao = new Promise<void>((resolve) => { edicaoIniciada = resolve; });
    const interceptacaoEdicao = jest.spyOn(extrasService, 'validar').mockImplementation(async (...args) => {
      await validarExtra(...args);
      edicaoIniciada();
      await barreiraEdicao;
    });
    const edicao = http.patch(`/extras/${extraEditavel.body._id}`).set(auth(tokenCoord))
      .send({ revisaoEsperada: extraEditavel.body.revisao, data: '2027-01-20' }).then((response) => response);
    let resultadoEdicao: request.Response;
    let aprovacaoEdicao: request.Response;
    try {
      await aguardandoEdicao;
      const aprovacaoConcorrente = http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord))
        .send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 100));
      liberarEdicao();
      [resultadoEdicao, aprovacaoEdicao] = await Promise.all([edicao, aprovacaoConcorrente]);
    } finally { liberarEdicao(); interceptacaoEdicao.mockRestore(); }
    expect(resultadoEdicao.status).toBe(200);
    expect(aprovacaoEdicao.status).toBe(422);
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profB));
    await db.collection('extrasProgramados').deleteOne({ _id: new mongoose.Types.ObjectId(extraEditavel.body._id) });

    let liberarRestricao!: () => void;
    let restricaoIniciada!: () => void;
    const barreiraRestricao = new Promise<void>((resolve) => { liberarRestricao = resolve; });
    const aguardandoRestricao = new Promise<void>((resolve) => { restricaoIniciada = resolve; });
    const restricoesService = app.get(RestricoesService);
    const conflitoOriginal = restricoesService['existeConflito'].bind(restricoesService);
    restricoesService['existeConflito'] = async (...args) => {
      const resultado = await conflitoOriginal(...args);
      restricaoIniciada();
      await barreiraRestricao;
      return resultado;
    };
    const restricaoConcorrente = http.post(`/profissionais/${profA}/restricoes`).set(auth(tokenCoord))
      .send({ tipo: 'indisponivel', inicio: '2027-01-20T00:00:00.000Z', fim: '2027-01-20T23:59:59.999Z' })
      .then((response) => response);
    let resultadoRestricao: request.Response;
    let aprovacaoRestricao: request.Response;
    try {
      await aguardandoRestricao;
      const aprovacaoConcorrente = http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord))
        .send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 100));
      liberarRestricao();
      [resultadoRestricao, aprovacaoRestricao] = await Promise.all([restricaoConcorrente, aprovacaoConcorrente]);
    } finally { liberarRestricao(); restricoesService['existeConflito'] = conflitoOriginal; }
    expect(resultadoRestricao.status).toBe(201);
    expect(aprovacaoRestricao.status).toBe(422);
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profB));
    await db.collection('restricoes').deleteOne({ _id: new mongoose.Types.ObjectId(resultadoRestricao.body._id) });

    let liberarAprovacao!: () => void;
    let aprovacaoIniciada!: () => void;
    const barreiraAprovacao = new Promise<void>((resolve) => { liberarAprovacao = resolve; });
    const aguardandoAprovacao = new Promise<void>((resolve) => { aprovacaoIniciada = resolve; });
    const regrasTroca = app.get(TrocasService);
    const validarOriginal = regrasTroca.validarNoBanco.bind(regrasTroca);
    const validacaoPausada = jest.spyOn(regrasTroca, 'validarNoBanco').mockImplementation(async (...args) => {
      const resultado = await validarOriginal(...args);
      if (String(args[0]) === String(pedidoJanela.body.id) && args[1]) {
        aprovacaoIniciada();
        await barreiraAprovacao;
      }
      return resultado;
    });
    const tentativaAprovacao = http.post(`/trocas/${pedidoJanela.body.id}/aprovar`).set(auth(tokenCoord))
      .send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).then((response) => response);
    try {
      await aguardandoAprovacao;
      await http.post(`/trocas/minhas/${pedidoJanela.body.id}/cancelar`).set(auth(tokenA))
        .send({ operacaoId: randomUUID() }).expect(200);
      liberarAprovacao();
      expect((await tentativaAprovacao).status).toBe(409);
    } finally { liberarAprovacao(); validacaoPausada.mockRestore(); }
    expect((await db.collection('solicitacoesTroca').findOne({ _id: new mongoose.Types.ObjectId(pedidoJanela.body.id) }))?.status).toBe('cancelada');
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: new mongoose.Types.ObjectId(pedidoJanela.body.id) })).toBe(0);
    expect((await db.collection('escalas').findOne({ _id: idEscala }))?.versaoPublicada).toBe(esc!.versaoPublicada);
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profB));

    const extraId = new mongoose.Types.ObjectId();
    await db.collection('plantoes').updateOne({ _id: pb }, { $set: { tipo: 'extra' } });
    await db.collection('profissionaisRelacionados').updateOne({ _id: vb }, { $set: { extraProgramadoId: extraId, origemCobertura: 'complementar' } });
    await db.collection('extrasProgramados').insertOne({ _id: extraId, substitutoId: profB, plantaoProfissionalId: vb, plantaoId: pb,
      escalaId: idEscala, setorId: setorIsolado, data: '2027-01-20', opcao: '12n', situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco',
      revisao: 1, criadoPor: userA });
    expect((await http.get(`/trocas/minhas/plantoes/${va}/candidatos`).set(auth(tokenA)).expect(200)).body.itens).toEqual([]);
    expect(JSON.stringify((await http.post('/trocas/minhas').set(auth(tokenA)).send(payload()).expect(422)).body)).toMatch(/extra.*programado/);
    await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(422);
    await http.post(`/trocas/${pendenteCoordenacao.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(422);
    expect(String((await db.collection('extrasProgramados').findOne({ _id: extraId }))?.substitutoId)).toBe(String(profB));
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profB));

    await db.collection('extrasProgramados').deleteOne({ _id: extraId });
    await db.collection('profissionaisRelacionados').updateOne({ _id: vb }, { $unset: { extraProgramadoId: '' }, $set: { origemCobertura: 'regular' } });
    await db.collection('plantoes').updateOne({ _id: pb }, { $set: { tipo: 'regular' } });
    await http.post(`/trocas/minhas/${pedido.body.id}/aceite`).set(auth(tokenB)).send({ operacaoId: randomUUID() }).expect(200);
    let liberarLimite!: () => void;
    let limiteLido!: () => void;
    const barreiraLimite = new Promise<void>((resolve) => { liberarLimite = resolve; });
    const aguardandoLimite = new Promise<void>((resolve) => { limiteLido = resolve; });
    const pausaLimite = jest.spyOn(regrasTroca, 'validarNoBanco').mockImplementation(async (...args) => {
      const resultado = await validarOriginal(...args);
      if (String(args[0]) === String(pedido.body.id) && args[1]) { limiteLido(); await barreiraLimite; }
      return resultado;
    });
    const aprovacaoComLimite = http.post(`/trocas/${pedido.body.id}/aprovar`).set(auth(tokenCoord))
      .send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).then((response) => response);
    try {
      await aguardandoLimite;
      await http.patch('/configuracoes/limites?ano=2027&mes=1').set(auth(tokenCoord)).send({ limiteTrocas: 0 }).expect(200);
      liberarLimite();
      expect((await aprovacaoComLimite).status).toBe(422);
    } finally { liberarLimite(); pausaLimite.mockRestore(); }
    await db.collection('configuracoes').updateOne({ chave: '2027-01' }, { $set: { limiteTrocas: 5 } });
    process.env.TROCA_JANELA_MAX_DIAS = '30';
    try {
      await http.post(`/trocas/${pedido.body.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: esc!.revisao, operacaoId: randomUUID() }).expect(200);
    } finally { process.env.TROCA_JANELA_MAX_DIAS = '120'; }
    expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))?.profissionalId)).toBe(String(profA));

    const paraRevisao = await criarSolicitacaoAceitaFixture(db, { ano: 2027, mes: 1, solicitanteProfissionalId: profB,
      profissionalSolicitadoId: profA, vinculoSolicitanteId: va, vinculoSolicitadoId: vb });
    const escalaAtual = await db.collection('escalas').findOne({ _id: idEscala });
    let liberarRevisao!: () => void;
    let chegouRevisao!: () => void;
    const esperaRevisao = new Promise<void>((resolve) => { liberarRevisao = resolve; });
    const validadaRevisao = new Promise<void>((resolve) => { chegouRevisao = resolve; });
    const pausaRevisao = jest.spyOn(regrasTroca, 'validarNoBanco').mockImplementation(async (...args) => {
      const resultado = await validarOriginal(...args);
      if (String(args[0]) === String(paraRevisao.id) && args[1]) { chegouRevisao(); await esperaRevisao; }
      return resultado;
    });
    const aprovacaoComRevisao = http.post(`/trocas/${paraRevisao.id}/aprovar`).set(auth(tokenCoord))
      .send({ revisaoEsperada: escalaAtual!.revisao, operacaoId: randomUUID() }).then((response) => response);
    try {
      await validadaRevisao;
      await http.post(`/escalas/${idEscala}/revisao`).set(auth(tokenCoord))
        .send({ revisaoEsperada: escalaAtual!.revisao }).expect(200);
      liberarRevisao();
      expect([409, 422]).toContain((await aprovacaoComRevisao).status);
    } finally { liberarRevisao(); pausaRevisao.mockRestore(); }
    expect((await db.collection('escalas').findOne({ _id: idEscala }))?.versaoPublicada).toBe(escalaAtual!.versaoPublicada);
    expect((await db.collection('solicitacoesTroca').findOne({ _id: paraRevisao.id }))?.status).toBe('aguardando_coordenacao');
    expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: paraRevisao.id })).toBe(0);
  });

  it.each([
    ['aprovação', 2031, false, false, 'inclusão'],
    ['edição', 2033, false, false, 'inclusão'],
    ['aprovação', 2035, true, false, 'inclusão'],
    ['edição', 2037, true, false, 'inclusão'],
    ['aprovação', 2039, false, true, 'inclusão'],
    ['edição', 2041, false, true, 'inclusão'],
    ['aprovação', 2043, false, true, 'publicação'],
    ['edição', 2045, false, true, 'publicação'],
    ['aprovação', 2047, false, true, 'publicação própria'],
    ['edição', 2049, false, true, 'publicação própria'],
    ['aprovação', 2051, false, false, 'titularidade'],
    ['edição', 2053, false, false, 'titularidade'],
    ['aprovação', 2055, false, true, 'conciliação'],
    ['edição', 2057, false, true, 'conciliação'],
    ['aprovação', 2061, false, true, 'restrição editar'],
    ['edição', 2063, false, true, 'restrição editar'],
    ['aprovação', 2065, false, true, 'restrição excluir'],
    ['edição', 2067, false, true, 'restrição excluir'],
    ['edição', 2069, false, false, 'restrição incompatível'],
    ['aprovação', 2071, false, false, 'restrição incompatível'],
    ['edição', 2073, false, false, 'restrição criar incompatível'],
    ['aprovação', 2075, false, false, 'restrição criar incompatível'],
    ['edição', 2077, false, true, 'restrição criar'],
    ['aprovação', 2079, false, true, 'restrição criar'],
    ['edição', 2081, false, false, 'configuração'],
    ['aprovação', 2101, false, false, 'configuração'],
    ['aprovação', 2083, false, false, 'lote'],
    ['edição', 2085, false, false, 'lote'],
    ['aprovação', 2087, false, false, 'restrição excluir disponível'],
    ['edição', 2089, false, false, 'restrição excluir disponível'],
    ['aprovação', 2091, false, false, 'extra fronteira'],
    ['edição', 2093, false, false, 'extra fronteira'],
    ['aprovação', 2097, true, false, 'extra fronteira 24h'],
    ['edição', 2099, true, false, 'extra fronteira 24h'],
    ['aprovação', 2103, false, true, 'publicação cobertura'],
    ['edição', 2105, false, true, 'publicação cobertura'],
    ['edição', 2107, false, false, 'publicação incompatível'],
    ['edição', 2111, false, false, 'conciliação incompatível'],
  ] as const)('preserva invariantes concorrentes: %s primeiro, ano %i, anterior %s, compatível %s, operação %s', async (primeiro, ano, mesAnterior, compativel, acao) => {
    const db = mongo.db();
    const setor = new mongoose.Types.ObjectId();
    const profA = new mongoose.Types.ObjectId(), profB = new mongoose.Types.ObjectId(), profC = new mongoose.Types.ObjectId();
    const usuarioA = new mongoose.Types.ObjectId(), usuarioB = new mongoose.Types.ObjectId(), usuarioC = new mongoose.Types.ObjectId();
    const modelo = await db.collection('profissionaisDaSaude').findOne({ _id: ids.profissionalA });
    const modeloUsuario = await db.collection('usuarios').findOne({ _id: modelo!.usuarioId });
    const coberturaPositiva = acao === 'publicação cobertura';
    await db.collection('setores').insertOne({ _id: setor, nome: `Setor concorrência adjacente ${ano}`, ativo: true,
      possuiSubsetores: coberturaPositiva, plantao24h: { enfermeiros: coberturaPositiva ? 1 : 0, tecnicos: coberturaPositiva ? 2 : 0 } });
    await db.collection('usuarios').insertMany([
      { ...modeloUsuario!, _id: usuarioA, email: `conc-adj-a-${ano}@teste.local`, cpf: `1234567${ano}` },
      { ...modeloUsuario!, _id: usuarioB, email: `conc-adj-b-${ano}@teste.local`, cpf: `7654321${ano}` },
      { ...modeloUsuario!, _id: usuarioC, email: `conc-adj-c-${ano}@teste.local`, cpf: `2468135${ano}` },
    ]);
    await db.collection('profissionaisDaSaude').insertMany([
      { ...modelo!, _id: profA, usuarioId: usuarioA, coren: `conc-adj-a-${ano}`, setorId: setor },
      { ...modelo!, _id: profB, usuarioId: usuarioB, coren: `conc-adj-b-${ano}`, setorId: setor },
      { ...modelo!, _id: profC, usuarioId: usuarioC, coren: `conc-adj-c-${ano}`, setorId: setor },
    ]);
    await http.get(`/configuracoes?ano=${ano}&mes=2`).set(auth(tokenCoord)).expect(200);
    await http.get(`/configuracoes?ano=${ano}&mes=3`).set(auth(tokenCoord)).expect(200);
    const escala = new mongoose.Types.ObjectId(), adjacente = new mongoose.Types.ObjectId();
    const pa = new mongoose.Types.ObjectId(), pb = new mongoose.Types.ObjectId();
    const va = new mongoose.Types.ObjectId(), vb = new mongoose.Types.ObjectId();
    const mesTroca = mesAnterior ? 3 : 2;
    const escalaDoc = { _id: escala, administradorId, ano, mes: mesTroca, status: 'publicada', revisao: 1, versaoPublicada: 1, dataCriacao: new Date(), geracao: {} };
    const plantoes = [
      { _id: pa, escalaId: escala, setorId: setor, data: new Date(`${ano}-${mesAnterior ? '03' : '02'}-10T00:00:00Z`), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
      { _id: pb, escalaId: escala, setorId: setor, data: new Date(`${ano}-${mesAnterior ? '03-01' : '02-28'}T00:00:00Z`), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' },
    ];
    const vinculos = [
      { _id: va, plantaoId: pa, profissionalId: profA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
      { _id: vb, plantaoId: pb, profissionalId: profB, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' },
    ];
    if (coberturaPositiva) {
      const subsetorA = new mongoose.Types.ObjectId(), subsetorB = new mongoose.Types.ObjectId();
      const tecnicos = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      const usuariosTecnicos = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      const modeloTecnico = await db.collection('profissionaisDaSaude').findOne({ _id: tecnicoAId });
      await db.collection('subsetores').insertMany([
        { _id: subsetorA, setorId: setor, nome: `Cobertura A ${ano}`, ativo: true, plantao24h: { tecnicos: 1 } },
        { _id: subsetorB, setorId: setor, nome: `Cobertura B ${ano}`, ativo: true, plantao24h: { tecnicos: 1 } },
      ]);
      await db.collection('usuarios').insertMany(usuariosTecnicos.map((_id, indice) => ({ ...modeloUsuario!, _id, email: `cobertura-${ano}-${indice}@teste.local`, cpf: `987654${ano}${indice}` })));
      await db.collection('profissionaisDaSaude').insertMany(tecnicos.map((_id, indice) => ({ ...modeloTecnico!, _id, usuarioId: usuariosTecnicos[indice], coren: `cobertura-${ano}-${indice}`, setorId: setor, subsetorId: subsetorA })));
      for (let indice = 0; indice < plantoes.length; indice++) {
        plantoes[indice].duracaoHoras = 24;
        plantoes[indice].horarioFim = '07:00';
        vinculos[indice].lideranca = true;
        vinculos.push({ _id: new mongoose.Types.ObjectId(), plantaoId: plantoes[indice]._id, profissionalId: tecnicos[indice],
          funcao: 'tecnico', lideranca: false, origemCobertura: 'regular' });
      }
    }
    await db.collection('escalas').insertMany([escalaDoc, { _id: adjacente, administradorId, ano, mes: mesAnterior ? 2 : 3, status: acao === 'publicação' || acao === 'publicação incompatível' ? 'validada' : acao.startsWith('extra fronteira') ? 'publicada' : 'rascunho', revisao: 1, versaoPublicada: acao.startsWith('extra fronteira') ? 1 : 0, dataCriacao: new Date(), geracao: {} }]);
    await db.collection('plantoes').insertMany(plantoes);
    await db.collection('profissionaisRelacionados').insertMany(vinculos);
    const plantaoAdjacente = new mongoose.Types.ObjectId();
    if (acao === 'publicação' || acao === 'publicação incompatível' || acao === 'titularidade') {
      await db.collection('plantoes').insertOne({ _id: plantaoAdjacente, escalaId: adjacente, setorId: setor, data: new Date(`${ano}-${acao === 'publicação' ? '03-10' : '03-01'}T00:00:00Z`), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
      await db.collection('profissionaisRelacionados').insertOne({ plantaoId: plantaoAdjacente, profissionalId: acao === 'titularidade' ? profC : profA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
    }
    await db.collection('versoesEscala').insertOne({ escalaId: escala, numero: 1, mes: mesTroca, ano, publicadoPor: administradorId, publicadoEm: new Date(),
      snapshot: { escala: escalaDoc, plantoes, profissionaisRelacionados: vinculos, pendencias: [], conflitos: [], avisos: [], cargas: [] }, pendenciasConfirmadas: false });
    const troca = await criarSolicitacaoAceitaFixture(db, { ano, mes: mesTroca, solicitanteProfissionalId: profA, profissionalSolicitadoId: profB, vinculoSolicitanteId: va, vinculoSolicitadoId: vb });
    const snapshotAnterior = await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 });
    const validacaoInicial = (await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200)).body;
    if (acao === 'publicação incompatível') {
      expect(JSON.stringify(validacaoInicial.impedimentos)).toMatch(/descanso|intervalo insuficiente/i);
      await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(422);
      await http.post(`/escalas/${adjacente}/publicar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, confirmarPendencias: true }).expect(200);
      await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(422);
      expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))!.profissionalId)).toBe(String(profB));
      expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(0);
      expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(0);
      expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
      return;
    }
    if (acao === 'conciliação incompatível') {
      expect(validacaoInicial.impedimentos).toEqual([]);
      const reservaPendente = new mongoose.Types.ObjectId();
      await db.collection('extrasProgramados').insertOne({ _id: reservaPendente, substitutoId: profA, setorId: setor,
        data: `${ano}-03-01`, opcao: '12d', situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1,
        escalaId: null, plantaoId: null, plantaoProfissionalId: null, criadoPor: usuarioA });
      const impedida = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
      expect(impedida.body.impedimentos).toEqual(expect.arrayContaining([expect.objectContaining({ codigo: 'EXTRA_CONFLITANTE' })]));
      await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(422);
      await http.post(`/extras/${reservaPendente}/conciliar`).set(auth(tokenCoord)).send({ escalaId: String(adjacente) }).expect(200);
      await http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).expect(422);
      const extra = await db.collection('extrasProgramados').findOne({ _id: reservaPendente });
      expect(String(extra?.substitutoId)).toBe(String(profA));
      expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: extra?.plantaoProfissionalId }))?.profissionalId)).toBe(String(profA));
      expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))!.profissionalId)).toBe(String(profB));
      expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(0);
      expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(0);
      expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
      return;
    }
    expect(validacaoInicial.impedimentos).toEqual([]);
    if (coberturaPositiva) {
      expect(validacaoInicial.cobertura.antes).toEqual(validacaoInicial.cobertura.depois);
      expect(validacaoInicial.cobertura.antes).toContainEqual(expect.objectContaining({ data: `${ano}-02-10`, turno: 'diurno', funcao: 'tecnicos', subsetor: `Cobertura B ${ano}`, faltam: 1 }));
      expect(validacaoInicial.cobertura.antes).not.toContainEqual(expect.objectContaining({ data: `${ano}-02-10`, turno: 'diurno', funcao: 'tecnicos', subsetor: `Cobertura A ${ano}` }));
      expect(validacaoInicial.cobertura.antes).not.toContainEqual(expect.objectContaining({ data: `${ano}-02-10`, turno: 'noturno', funcao: 'enfermeiros' }));
    }
    if (acao === 'configuração') {
      const regras = app.get(TrocasService);
      if (primeiro === 'aprovação') {
        const colecao = regras['connection'].collection('configuracoes');
        const update = colecao.updateOne.bind(colecao);
        let chegouPrimeira!: () => void, chegouSegunda!: () => void, liberar!: () => void;
        const primeiraPronta = new Promise<void>((resolve) => { chegouPrimeira = resolve; });
        const segundaPronta = new Promise<void>((resolve) => { chegouSegunda = resolve; });
        const barreira = new Promise<void>((resolve) => { liberar = resolve; });
        const pausa = jest.spyOn(colecao, 'updateOne').mockImplementation(async (...args) => {
          const atualizacao = args[1] as { $inc?: { revisaoTrocas?: number } };
          if (atualizacao.$inc?.revisaoTrocas === 1) {
            const resultado = await update(...args);
            chegouPrimeira();
            await barreira;
            return resultado;
          }
          chegouSegunda();
          return update(...args);
        });
        const aprovacao = http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).then((res) => res);
        try {
          await primeiraPronta;
          const configuracao = http.put(`/configuracoes/cargas?ano=${ano}&mes=2`).set(auth(tokenCoord))
            .send({ vinculo: 'clt', diasMes: 28, plantoes24h: 5, plantoes12h: 0 }).then((res) => res);
          await segundaPronta;
          liberar();
          const [resultadoAprovacao, resultadoConfiguracao] = await Promise.all([aprovacao, configuracao]);
          expect(resultadoAprovacao.status).toBe(200);
          expect(resultadoConfiguracao.status).toBe(200);
          expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))!.profissionalId)).toBe(String(profA));
          expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(1);
          expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(2);
          expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
        } finally { liberar(); pausa.mockRestore(); }
        return;
      }
      const validar = regras.validarNoBanco.bind(regras);
      let chegou!: () => void, liberar!: () => void;
      const chegouBarreira = new Promise<void>((resolve) => { chegou = resolve; });
      const barreira = new Promise<void>((resolve) => { liberar = resolve; });
      const pausa = jest.spyOn(regras, 'validarNoBanco').mockImplementation(async (...args) => {
        const resultado = await validar(...args);
        if (String(args[0]) === String(troca.id) && args[1]) { chegou(); await barreira; }
        return resultado;
      });
      const aprovacao = http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).then((res) => res);
      try {
        await chegouBarreira;
        const configuracao = await http.put(`/configuracoes/cargas?ano=${ano}&mes=2`).set(auth(tokenCoord))
          .send({ vinculo: 'clt', diasMes: 28, plantoes24h: 5, plantoes12h: 0 });
        expect({ status: configuracao.status, body: configuracao.body }).toMatchObject({ status: 200 });
        liberar();
        const resultado = await aprovacao;
        expect({ status: resultado.status, body: resultado.body }).toMatchObject({ status: 422 });
        expect(JSON.stringify(resultado.body)).toMatch(/carga/i);
        expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(0);
        expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(0);
        expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
        expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))!.profissionalId)).toBe(String(profB));
      } finally { liberar(); pausa.mockRestore(); }
      return;
    }
    if (acao === 'publicação própria' || acao === 'publicação cobertura') {
      const regras = app.get(TrocasService), escalas = app.get(EscalasService);
      let chegou!: () => void, liberar!: () => void;
      const chegouBarreira = new Promise<void>((resolve) => { chegou = resolve; });
      const barreira = new Promise<void>((resolve) => { liberar = resolve; });
      const validar = regras.validarNoBanco.bind(regras);
      const pausaValidacao = jest.spyOn(regras, 'validarNoBanco').mockImplementation(async (...args) => {
        const resultado = await validar(...args);
        if (primeiro === 'edição' && String(args[0]) === String(troca.id) && args[1]) { chegou(); await barreira; }
        return resultado;
      });
      const remover = escalas['removerConteudo'].bind(escalas);
      escalas['removerConteudo'] = async (...args) => {
        if (primeiro === 'aprovação' && String(args[0]) === String(escala)) { chegou(); await barreira; }
        return remover(...args);
      };
      const aprovar = () => http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).then((res) => res);
      const revisar = () => http.post(`/escalas/${escala}/revisao`).set(auth(tokenCoord)).send({ revisaoEsperada: 1 }).then((res) => res);
      try {
        if (primeiro === 'edição') {
          const aprovacao = aprovar();
          await chegouBarreira;
          const revisao = await revisar();
          expect({ status: revisao.status, body: revisao.body }).toMatchObject({ status: 200 });
          const validacao = await http.post(`/escalas/${escala}/validar`).set(auth(tokenCoord)).send({ revisaoEsperada: revisao.body.escala.revisao });
          expect({ status: validacao.status, body: validacao.body }).toMatchObject({ status: 200 });
          const publicacao = await http.post(`/escalas/${escala}/publicar`).set(auth(tokenCoord)).send({ revisaoEsperada: validacao.body.escala.revisao, confirmarPendencias: true });
          expect({ status: publicacao.status, body: publicacao.body }).toMatchObject({ status: 200 });
          liberar();
          expect([409, 422]).toContain((await aprovacao).status);
          expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(0);
          expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(0);
          expect(await db.collection('versoesEscala').countDocuments({ escalaId: escala })).toBe(2);
        } else {
          const revisao = revisar();
          await chegouBarreira;
          await http.post(`/escalas/${escala}/publicar`).set(auth(tokenCoord))
            .send({ revisaoEsperada: 1, confirmarPendencias: true }).expect(409);
          await http.patch(`/escalas/${escala}/plantoes/${pa}`).set(auth(tokenCoord)).send({
            revisaoEsperada: 1, setorId: String(setor), data: `${ano}-02-10`, opcao: coberturaPositiva ? '24h' : '12d',
            tipo: 'regular', equipe: [{ profissionalId: String(profC), funcao: 'enfermeiro' }], coberturaReconhecida: true,
          }).expect(409);
          expect((await aprovar()).status).toBe(200);
          liberar();
          expect((await revisao).status).toBe(409);
          await http.post(`/escalas/${escala}/publicar`).set(auth(tokenCoord))
            .send({ revisaoEsperada: 2, confirmarPendencias: true }).expect(409);
          expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(1);
          expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(2);
          expect(await db.collection('versoesEscala').countDocuments({ escalaId: escala })).toBe(2);
        }
        expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
        if (coberturaPositiva) {
          expect(await db.collection('profissionaisRelacionados').countDocuments({ plantaoId: { $in: [pa, pb] }, lideranca: true, funcao: 'enfermeiro' })).toBe(2);
          expect(await db.collection('profissionaisRelacionados').countDocuments({ plantaoId: { $in: [pa, pb] }, funcao: 'tecnico' })).toBe(2);
        }
      } finally { liberar(); pausaValidacao.mockRestore(); escalas['removerConteudo'] = remover; }
      return;
    }
    const reservaId = new mongoose.Types.ObjectId();
    await db.collection('extrasProgramados').insertOne({ _id: reservaId, substitutoId: profA, setorId: setor,
      data: `${ano}-${mesAnterior ? '02-26' : '03-01'}`, opcao: mesAnterior ? '24h' : '12d',
      situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1, criadoPor: usuarioA });
    const bloqueada = await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200);
    expect(bloqueada.body.impedimentos).toEqual(expect.arrayContaining([expect.objectContaining({ codigo: 'EXTRA_CONFLITANTE' })]));
    await db.collection('extrasProgramados').updateOne({ _id: reservaId }, { $set: { data: `${ano}-${mesAnterior ? '02-25' : '03-02'}` } });
    expect((await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    await db.collection('extrasProgramados').deleteOne({ _id: reservaId });
    let extraParaConciliar = '';
    if (acao === 'conciliação') {
      // Extra pendente em um mês ainda em rascunho (o cadastro pela API exige escala publicada).
      const pendente = new mongoose.Types.ObjectId();
      await db.collection('extrasProgramados').insertOne({ _id: pendente, substitutoId: profA, setorId: setor,
        data: `${ano}-03-10`, opcao: '12d', situacao: 'programado', funcao: 'enfermeiro', motivo: 'reforco', revisao: 1,
        escalaId: null, plantaoId: null, plantaoProfissionalId: null, criadoPor: usuarioA });
      extraParaConciliar = String(pendente);
      expect((await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    }
    let restricaoParaAlterar = '';
    if (acao === 'restrição excluir disponível') {
      const dia = new Date(Date.UTC(ano, 1, 28)).getUTCDay();
      const dados = { tipo: 'disponivel', inicio: `${ano}-02-01T00:00:00.000Z`, fim: `${ano}-02-28T23:59:59.999Z`, turno: 'diurno' };
      const disponivel = await http.post(`/profissionais/${profA}/restricoes`).set(auth(tokenCoord)).send({ ...dados, diasSemana: [dia] });
      expect({ status: disponivel.status, body: disponivel.body }).toMatchObject({ status: 201 });
      restricaoParaAlterar = String(disponivel.body._id);
      const outra = await http.post(`/profissionais/${profA}/restricoes`).set(auth(tokenCoord)).send({ ...dados, diasSemana: [(dia + 1) % 7] });
      expect({ status: outra.status, body: outra.body }).toMatchObject({ status: 201 });
      expect((await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    } else if (acao.startsWith('restrição') && !acao.startsWith('restrição criar')) {
      const restricao = await http.post(`/profissionais/${profA}/restricoes`).set(auth(tokenCoord)).send({
        tipo: 'indisponivel', inicio: `${ano}-02-15T00:00:00.000Z`, fim: `${ano}-02-15T23:59:59.999Z`,
      });
      expect({ status: restricao.status, body: restricao.body }).toMatchObject({ status: 201 });
      restricaoParaAlterar = String(restricao.body._id);
      expect((await http.get(`/trocas/${troca.id}/validacao`).set(auth(tokenCoord)).expect(200)).body.impedimentos).toEqual([]);
    }
    const regras = app.get(TrocasService);
    const original = regras.validarNoBanco.bind(regras);
    let chegou!: () => void, liberar!: () => void;
    const chegouValidacao = new Promise<void>((resolve) => { chegou = resolve; });
    const barreira = new Promise<void>((resolve) => { liberar = resolve; });
    const pausa = jest.spyOn(regras, 'validarNoBanco').mockImplementation(async (...args) => {
      const resultado = await original(...args);
      if (primeiro === 'aprovação' && String(args[0]) === String(troca.id) && args[1]) { chegou(); await barreira; }
      return resultado;
    });
    const escalas = app.get(EscalasService);
    const restricoes = app.get(RestricoesService);
    const vinculosAtuais = restricoes['vinculosAtuais'].bind(restricoes);
    let segundaIniciada!: () => void;
    const chegouSegunda = new Promise<void>((resolve) => { segundaIniciada = resolve; });
    restricoes['vinculosAtuais'] = async (...args) => {
      const resultado = await vinculosAtuais(...args);
      if (primeiro === 'aprovação' && acao.startsWith('restrição')) segundaIniciada();
      return resultado;
    };
    const executarMutacao = restricoes['executarMutacao'].bind(restricoes);
    restricoes['executarMutacao'] = (operacao) => executarMutacao(async (session) => {
      const resultado = await operacao(session);
      if (primeiro === 'edição' && acao.startsWith('restrição')) { chegou(); await barreira; }
      return resultado;
    });
    const extrasService = app.get(ExtrasService);
    const validarExtra = extrasService.validar.bind(extrasService);
    const pausaExtra = jest.spyOn(extrasService, 'validar').mockImplementation(async (...args) => {
      await validarExtra(...args);
      if (primeiro === 'edição' && acao.startsWith('extra fronteira')) { chegou(); await barreira; }
    });
    const executarConciliacao = extrasService['executarConciliacao'].bind(extrasService);
    extrasService['executarConciliacao'] = async (...args) => {
      const resultado = await executarConciliacao(...args);
      if (primeiro === 'edição' && acao === 'conciliação' && String(args[0]._id) === extraParaConciliar) { chegou(); await barreira; }
      return resultado;
    };
    const validarPlantao = escalas['validarPlantao'].bind(escalas);
    const validarEscalaAtual = escalas['validarEscalaAtual'].bind(escalas);
    const errosDoLote = escalas['errosDoLote'].bind(escalas);
    escalas['errosDoLote'] = async (...args) => {
      const resultado = await errosDoLote(...args);
      if (primeiro === 'edição' && acao === 'lote' && String(args[0]._id) === String(adjacente)) { chegou(); await barreira; }
      return resultado;
    };
    escalas['validarPlantao'] = async (...args) => {
      await validarPlantao(...args);
      if (primeiro === 'edição' && String(args[0]._id) === String(adjacente)) { chegou(); await barreira; }
    };
    escalas['validarEscalaAtual'] = async (...args) => {
      const resultado = await validarEscalaAtual(...args);
      if (primeiro === 'edição' && acao === 'publicação' && String(args[0]._id) === String(adjacente)) { chegou(); await barreira; }
      if (primeiro === 'aprovação' && acao === 'publicação' && String(args[0]._id) === String(adjacente)) segundaIniciada();
      return resultado;
    };
    const aprovar = () => http.post(`/trocas/${troca.id}/aprovar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID() }).then((res) => res);
    const editar = () => {
      if (acao === 'publicação') return http.post(`/escalas/${adjacente}/publicar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, confirmarPendencias: true }).then((res) => res);
      if (acao === 'conciliação') return http.post(`/extras/${extraParaConciliar}/conciliar`).set(auth(tokenCoord)).send({ escalaId: String(adjacente) }).then((res) => res);
      if (acao.startsWith('extra fronteira')) return http.post('/extras').set(auth(tokenCoord)).send({
        substitutoId: String(profA), setorId: String(setor), data: acao === 'extra fronteira 24h' ? `${ano}-02-26` : `${ano}-03-01`, opcao: acao === 'extra fronteira 24h' ? '24h' : '12d', funcao: 'enfermeiro', motivo: 'reforco',
      }).then((res) => res);
      if (acao === 'lote') return http.post(`/escalas/${adjacente}/plantoes/lote`).set(auth(tokenCoord)).send({
        revisaoEsperada: 1, alteracoes: [{ setorId: String(setor), data: `${ano}-03-01`, opcao: '12d', tipo: 'regular',
          equipe: [{ profissionalId: String(profA), funcao: 'enfermeiro' }], coberturaReconhecida: true }],
      }).then((res) => res);
      if (acao.startsWith('restrição criar')) return http.post(`/profissionais/${profA}/restricoes`).set(auth(tokenCoord)).send({
        tipo: 'indisponivel', inicio: `${ano}-02-${compativel ? '20' : '28'}T00:00:00.000Z`, fim: `${ano}-02-${compativel ? '20' : '28'}T23:59:59.999Z`,
      }).then((res) => res);
      if (acao.startsWith('restrição excluir')) return http.delete(`/profissionais/${profA}/restricoes/${restricaoParaAlterar}`).set(auth(tokenCoord)).then((res) => res);
      if (acao.startsWith('restrição')) return http.patch(`/profissionais/${profA}/restricoes/${restricaoParaAlterar}`).set(auth(tokenCoord)).send({
        inicio: `${ano}-02-${acao === 'restrição incompatível' ? '28' : '20'}T00:00:00.000Z`,
        fim: `${ano}-02-${acao === 'restrição incompatível' ? '28' : '20'}T23:59:59.999Z`,
      }).then((res) => res);
      const requisicao = acao === 'titularidade' ? http.patch(`/escalas/${adjacente}/plantoes/${plantaoAdjacente}`) : http.post(`/escalas/${adjacente}/plantoes`);
      return requisicao.set(auth(tokenCoord)).send({
        revisaoEsperada: 1, setorId: String(setor), data: `${ano}-${mesAnterior ? '02-28' : compativel ? '03-10' : '03-01'}`, opcao: '12d', tipo: 'regular',
        equipe: [{ profissionalId: String(profA), funcao: 'enfermeiro' }], coberturaReconhecida: true,
      }).then((res) => res);
    };
    let restaurarAgenda: (() => void) | undefined;
    try {
      const primeira = primeiro === 'aprovação' ? aprovar() : editar();
      await chegouValidacao;
      const colecaoAgendas = extrasService['connection'].collection('profissionaisDaSaude');
      let chegouBloqueio!: () => void;
      const segundaNoBloqueio = new Promise<void>((resolve) => { chegouBloqueio = resolve; });
      const updateAgenda = colecaoAgendas.updateOne.bind(colecaoAgendas);
      const usaBarreiraAgenda = primeiro === 'edição' || (!acao.startsWith('restrição') && acao !== 'publicação');
      const interceptacaoAgenda = usaBarreiraAgenda ? jest.spyOn(colecaoAgendas, 'updateOne').mockImplementation((...args) => {
        chegouBloqueio();
        return updateAgenda(...args);
      }) : undefined;
      restaurarAgenda = () => interceptacaoAgenda?.mockRestore();
      const segunda = primeiro === 'aprovação' ? editar() : aprovar();
      if (usaBarreiraAgenda) await segundaNoBloqueio;
      else await chegouSegunda;
      liberar();
      const [resultadoPrimeiro, resultadoSegundo] = await Promise.all([primeira, segunda]);
      interceptacaoAgenda?.mockRestore();
      expect({ status: resultadoPrimeiro.status, body: resultadoPrimeiro.body }).toMatchObject({ status: primeiro === 'aprovação' || acao !== 'inclusão' && !acao.startsWith('extra fronteira') && !acao.startsWith('restrição criar') ? 200 : 201 });
      // Extra não exige descanso: cadastrado depois da troca aprovada, é aceito mesmo sem o intervalo.
      const extraAposTroca = primeiro === 'aprovação' && acao.startsWith('extra fronteira');
      expect({ status: resultadoSegundo.status, body: resultadoSegundo.body }).toMatchObject({
        status: extraAposTroca ? 201 : compativel ? primeiro === 'aprovação' && (acao === 'inclusão' || acao.startsWith('restrição criar')) ? 201 : 200 : acao.includes('restrição') && primeiro === 'aprovação' ? 409 : 422,
      });
      if (!compativel && !extraAposTroca) expect(JSON.stringify(resultadoSegundo.body)).toMatch(/descanso|intervalo insuficiente|indispon|extra/i);
      if (acao.startsWith('extra fronteira')) {
        expect(await db.collection('extrasProgramados').countDocuments({ substitutoId: profA, data: acao === 'extra fronteira 24h' ? `${ano}-02-26` : `${ano}-03-01` })).toBe(1);
      }
      const aprovada = primeiro === 'aprovação' || compativel;
      expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: vb }))!.profissionalId)).toBe(String(aprovada ? profA : profB));
      expect(await db.collection('auditoriaTrocas').countDocuments({ solicitacaoId: troca.id })).toBe(aprovada ? 1 : 0);
      expect(await db.collection('notificacoesTroca').countDocuments({ solicitacaoId: troca.id })).toBe(aprovada ? 2 : 0);
      expect(await db.collection('versoesEscala').countDocuments({ escalaId: escala })).toBe(aprovada ? 2 : 1);
      if (!acao.startsWith('restrição') && !acao.startsWith('extra fronteira')) expect(await db.collection('plantoes').countDocuments({ escalaId: adjacente })).toBe(primeiro === 'edição' || compativel || acao === 'titularidade' ? 1 : 0);
      if (acao.startsWith('restrição')) {
        const restricao = await db.collection('restricoes').findOne(acao.startsWith('restrição criar')
          ? { profissionalId: profA }
          : { _id: new mongoose.Types.ObjectId(restricaoParaAlterar) });
        if (acao === 'restrição excluir' || (acao === 'restrição excluir disponível' && primeiro === 'edição')) expect(restricao).toBeNull();
        else if (acao === 'restrição excluir disponível') expect(restricao).not.toBeNull();
        else if (acao === 'restrição criar incompatível' && primeiro === 'aprovação') expect(restricao).toBeNull();
        else expect(restricao?.inicio.toISOString().slice(0, 10)).toBe(`${ano}-02-${acao === 'restrição incompatível' ? primeiro === 'aprovação' ? '15' : '28' : acao === 'restrição criar incompatível' ? '28' : '20'}`);
      }
      if (acao === 'titularidade') expect(String((await db.collection('profissionaisRelacionados').findOne({ plantaoId: plantaoAdjacente }))!.profissionalId)).toBe(String(primeiro === 'edição' ? profA : profC));
      expect(await db.collection('versoesEscala').findOne({ escalaId: escala, numero: 1 })).toEqual(snapshotAnterior);
      if (acao === 'publicação') expect(await db.collection('versoesEscala').countDocuments({ escalaId: adjacente })).toBe(1);
      if (acao === 'conciliação') {
        const extra = await db.collection('extrasProgramados').findOne({ _id: new mongoose.Types.ObjectId(extraParaConciliar) });
        expect(String(extra?.substitutoId)).toBe(String(profA));
        expect(String((await db.collection('profissionaisRelacionados').findOne({ _id: extra?.plantaoProfissionalId }))?.profissionalId)).toBe(String(profA));
      }
    } finally { liberar(); restaurarAgenda?.(); pausa.mockRestore(); pausaExtra.mockRestore(); escalas['validarPlantao'] = validarPlantao; escalas['validarEscalaAtual'] = validarEscalaAtual; escalas['errosDoLote'] = errosDoLote; extrasService['executarConciliacao'] = executarConciliacao; restricoes['executarMutacao'] = executarMutacao; restricoes['vinculosAtuais'] = vinculosAtuais; }
  });

  it.each([['escala', 2095, false], ['restrição', 2096, false], ['escala', 2090, true], ['restrição', 2092, true]] as const)(
    'revalida restrição concorrente com edição do mesmo plantão: %s primeiro, ano %i, lote %s',
    async (primeiro, ano, lote) => {
      const db = mongo.db();
      const escala = new mongoose.Types.ObjectId();
      const plantao = new mongoose.Types.ObjectId();
      const vinculo = new mongoose.Types.ObjectId();
      await http.get(`/configuracoes?ano=${ano}&mes=5`).set(auth(tokenCoord)).expect(200);
      await db.collection('escalas').insertOne({ _id: escala, administradorId, ano, mes: 5, status: 'rascunho', revisao: 1, versaoPublicada: 0, dataCriacao: new Date(), geracao: {} });
      await db.collection('plantoes').insertOne({ _id: plantao, escalaId: escala, setorId, data: new Date(`${ano}-05-10T00:00:00Z`), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: 'regular' });
      await db.collection('profissionaisRelacionados').insertOne({ _id: vinculo, plantaoId: plantao, profissionalId: ids.profissionalA, funcao: 'enfermeiro', lideranca: false, origemCobertura: 'regular' });
      const escalas = app.get(EscalasService);
      const restricoes = app.get(RestricoesService);
      const validarPlantao = escalas['validarPlantao'].bind(escalas);
      const errosDoLote = escalas['errosDoLote'].bind(escalas);
      const escalaEditavel = escalas['escalaEditavel'].bind(escalas);
      const executarMutacao = restricoes['executarMutacao'].bind(restricoes);
      const vinculosAtuais = restricoes['vinculosAtuais'].bind(restricoes);
      let chegouPrimeira!: () => void, chegouSegunda!: () => void, liberar!: () => void;
      const primeiraPronta = new Promise<void>((resolve) => { chegouPrimeira = resolve; });
      const segundaPronta = new Promise<void>((resolve) => { chegouSegunda = resolve; });
      const barreira = new Promise<void>((resolve) => { liberar = resolve; });
      escalas['validarPlantao'] = async (...args) => {
        const resultado = await validarPlantao(...args);
        if (!lote && primeiro === 'escala' && String(args[0]._id) === String(escala)) { chegouPrimeira(); await barreira; }
        return resultado;
      };
      escalas['errosDoLote'] = async (...args) => {
        const resultado = await errosDoLote(...args);
        if (lote && primeiro === 'escala' && String(args[0]._id) === String(escala)) { chegouPrimeira(); await barreira; }
        return resultado;
      };
      escalas['escalaEditavel'] = async (...args) => {
        const resultado = await escalaEditavel(...args);
        if (primeiro === 'restrição' && String(args[0]) === String(escala)) chegouSegunda();
        return resultado;
      };
      restricoes['executarMutacao'] = async (operacao) => executarMutacao(async (session) => {
        const resultado = await operacao(session);
        if (primeiro === 'restrição') { chegouPrimeira(); await barreira; }
        return resultado;
      });
      restricoes['vinculosAtuais'] = async (...args) => {
        const resultado = await vinculosAtuais(...args);
        if (primeiro === 'escala') chegouSegunda();
        return resultado;
      };
      const editar = () => {
        const alteracao = { setorId: String(setorId), data: `${ano}-05-20`, opcao: '12d', tipo: 'regular',
          equipe: [{ profissionalId: String(ids.profissionalA), funcao: 'enfermeiro' }], coberturaReconhecida: true };
        return lote
          ? http.post(`/escalas/${escala}/plantoes/lote`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, alteracoes: [{ ...alteracao, plantaoId: String(plantao) }] }).then((res) => res)
          : http.patch(`/escalas/${escala}/plantoes/${plantao}`).set(auth(tokenCoord)).send({ ...alteracao, revisaoEsperada: 1 }).then((res) => res);
      };
      const restringir = () => http.post(`/profissionais/${ids.profissionalA}/restricoes`).set(auth(tokenCoord)).send({
        tipo: 'indisponivel', inicio: `${ano}-05-20T00:00:00.000Z`, fim: `${ano}-05-20T23:59:59.999Z`,
      }).then((res) => res);
      try {
        const primeira = primeiro === 'escala' ? editar() : restringir();
        await primeiraPronta;
        const segunda = primeiro === 'escala' ? restringir() : editar();
        await segundaPronta;
        liberar();
        const [resultadoPrimeiro, resultadoSegundo] = await Promise.all([primeira, segunda]);
        expect(resultadoPrimeiro.status).toBe(primeiro === 'escala' ? 200 : 201);
        expect(resultadoSegundo.status).toBe(primeiro === 'escala' ? 409 : 422);
        const plantaoFinal = await db.collection('plantoes').findOne({ _id: plantao });
        const vinculoFinal = await db.collection('profissionaisRelacionados').findOne({ plantaoId: plantao, profissionalId: ids.profissionalA });
        expect(plantaoFinal?.data.toISOString().slice(0, 10)).toBe(`${ano}-05-${primeiro === 'escala' ? '20' : '10'}`);
        expect(String(vinculoFinal?._id) === String(vinculo)).toBe(primeiro === 'restrição');
        expect(await db.collection('restricoes').countDocuments({ profissionalId: ids.profissionalA, inicio: new Date(`${ano}-05-20T00:00:00Z`) })).toBe(primeiro === 'restrição' ? 1 : 0);
      } finally {
        liberar();
        escalas['validarPlantao'] = validarPlantao;
        escalas['errosDoLote'] = errosDoLote;
        escalas['escalaEditavel'] = escalaEditavel;
        restricoes['executarMutacao'] = executarMutacao;
        restricoes['vinculosAtuais'] = vinculosAtuais;
      }
    },
  );

  it('exige confirmação operacional de transações antes de decidir em produção', async () => {
    const troca = await criarSolicitacaoAceitaFixture(mongo.db(), { ano: 2026, mes: 11, solicitanteProfissionalId: ids.profissionalA,
      profissionalSolicitadoId: ids.profissionalB, vinculoSolicitanteId: ids.vinculoA, vinculoSolicitadoId: ids.vinculoB });
    const nodeEnv = process.env.NODE_ENV; const transactionsConfirmed = process.env.MONGO_TRANSACTIONS_CONFIRMED;
    process.env.NODE_ENV = 'production'; delete process.env.MONGO_TRANSACTIONS_CONFIRMED;
    try {
      await http.post(`/trocas/${troca.id}/recusar`).set(auth(tokenCoord)).send({ revisaoEsperada: 1, operacaoId: randomUUID(), justificativa: 'Teste de guarda.' }).expect(503);
    } finally {
      if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
      if (transactionsConfirmed === undefined) delete process.env.MONGO_TRANSACTIONS_CONFIRMED; else process.env.MONGO_TRANSACTIONS_CONFIRMED = transactionsConfirmed;
    }
  });
});

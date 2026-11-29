/**
 * Sistema completo: API NestJS → serviço Python real (CP-SAT) → MongoDB. É o único teste que verifica o
 * contrato entre os dois serviços sem dublê.
 *
 * Opt-in: exige `OPTIMIZER_PYTHON` com o caminho de um Python que tenha `optimizer/requirements.txt` instalado.
 *   OPTIMIZER_PYTHON=/caminho/venv/bin/python npm run test:e2e -- otimizador-contrato
 * Sem a variável, a suíte aparece como ignorada (skipped).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import mongoose from 'mongoose';
import request from 'supertest';
import { configurarApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { TipoUsuario } from '../src/usuarios/schemas/usuario.schema';
import { UsuariosService } from '../src/usuarios/usuarios.service';
import { aplicarMigrations, type BancoDeTeste, iniciarBanco } from './helpers';

const PYTHON = process.env.OPTIMIZER_PYTHON;
const SENHA = 'senha-de-teste-123';
const HORA = 3_600_000;

const portaLivre = () =>
  new Promise<number>((resolver, rejeitar) => {
    const servidor = createServer();
    servidor.once('error', rejeitar);
    servidor.listen(0, '127.0.0.1', () => {
      const { port } = servidor.address() as { port: number };
      servidor.close(() => resolver(port));
    });
  });

(PYTHON ? describe : describe.skip)('Geração com o otimizador real (e2e)', () => {
  let banco: BancoDeTeste;
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let mongo: mongoose.mongo.MongoClient;
  let processo: ChildProcess;
  let token: string;
  let setorId: string;
  const enfermeiros: string[] = [];
  const tecnicos: string[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    const porta = await portaLivre();
    let saida = '';
    processo = spawn(PYTHON!, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(porta)], {
      cwd: resolve(process.cwd(), '..', 'optimizer'),
    });
    processo.stderr?.on('data', (parte) => (saida += parte));
    processo.on('error', (erro) => (saida += erro.message));
    const url = `http://127.0.0.1:${porta}`;
    const limite = Date.now() + 60_000;
    while (!(await fetch(`${url}/saude`).then((r) => r.ok, () => false))) {
      if (processo.exitCode !== null || Date.now() > limite) throw new Error(`Otimizador não iniciou:\n${saida}`);
      await new Promise((r) => setTimeout(r, 200));
    }

    banco = await iniciarBanco('nurseflow_contrato_otimizador');
    await aplicarMigrations(banco.uri);
    process.env.MONGODB_URI = banco.uri;
    process.env.JWT_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
    process.env.PROFISSIONAL_SENHA_PADRAO = SENHA;
    process.env.OPTIMIZER_URL = url;
    process.env.OPTIMIZER_TIME_LIMIT_SECONDS = '10';

    const { AppModule } = await import('../src/app.module.js');
    const modulo = await Test.createTestingModule({ imports: [AppModule] }).compile();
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
    await usuarios.criarAdministrador(coord._id);
    token = (await http.post('/auth/login').send({ email: 'coordenacao@nurseflow.com', senha: SENHA }).expect(200)).body.accessToken;
    setorId = (await http.post('/setores').set(auth()).send({ nome: 'UTI', plantao24h: { enfermeiros: 1, tecnicos: 1 } }).expect(201)).body.id;

    // Em 24x72, cada posto precisa de 4 pessoas.
    const cpfs = ['52998224725', '39053344705', '16899535009', '12345678062', '98765432029', '93000000127', '93000000208', '93000000399'];
    for (const [i, cpf] of cpfs.entries()) {
      const formacao = i < 4 ? 'enfermeiro' : 'tecnico';
      const res = await http
        .post('/profissionais')
        .set(auth())
        .send({ nome: `Pessoa ${i}`, cpf, coren: `COREN-CE ${i}00`, formacao, tipoVinculo: 'clt', email: `p${i}@nurseflow.com`, setorId });
      expect({ cpf, status: res.status }).toEqual({ cpf, status: 201 });
      (i < 4 ? enfermeiros : tecnicos).push(res.body.id);
    }
    await http.patch('/configuracoes/limites?ano=2031&mes=4').set(auth())
      .send({ maxExtras: 0, maxExtrasClt: 0, maxExtrasConcursado: 0, limitePlantoes: 10 }).expect(200);
    await http.put('/configuracoes/cargas?ano=2031&mes=4').set(auth())
      .send({ vinculo: 'clt', diasMes: 30, plantoes24h: 8, plantoes12h: 0 }).expect(200);
  });

  afterAll(async () => {
    await mongo?.close();
    await app?.close();
    await banco?.parar();
    processo?.kill();
  });

  it('gera, persiste e publica um mês coberto respeitando férias, setor, formação e descanso de 72h', async () => {
    await http.post(`/profissionais/${enfermeiros[0]}/restricoes`).set(auth())
      .send({ tipo: 'ferias', inicio: '2031-04-10T00:00:00.000Z', fim: '2031-04-11T23:59:59.999Z' }).expect(201);

    const gerada = await http.post('/escalas/gerar').set(auth()).send({ ano: 2031, mes: 4 });
    expect({ status: gerada.status, erros: gerada.body.erros }).toEqual({ status: 201, erros: undefined });
    expect(gerada.body.escala.status).toBe('rascunho');

    const escalaId = new mongoose.Types.ObjectId(gerada.body.escala.id as string);
    const db = mongo.db();
    const plantoes = await db.collection('plantoes').find({ escalaId }).toArray();
    const vinculos = await db.collection('profissionaisRelacionados').find({ plantaoId: { $in: plantoes.map((p) => p._id) } }).toArray();
    const porId = new Map(plantoes.map((p) => [String(p._id), p]));
    expect(plantoes.length).toBeGreaterThan(0);
    expect(plantoes.every((p) => String(p.setorId) === setorId)).toBe(true);

    const agenda = new Map<string, { inicio: number; horas: number; dia: number }[]>();
    for (const v of vinculos) {
      const id = String(v.profissionalId);
      expect(v.funcao).toBe(enfermeiros.includes(id) ? 'enfermeiro' : 'tecnico');
      const p = porId.get(String(v.plantaoId))!;
      const inicio = (p.data as Date).getTime() + Number(String(p.horarioInicio).split(':')[0]) * HORA;
      agenda.set(id, [...(agenda.get(id) ?? []), { inicio, horas: p.duracaoHoras as number, dia: (p.data as Date).getUTCDate() }]);
    }
    for (const turnos of agenda.values()) {
      turnos.sort((a, b) => a.inicio - b.inicio);
      for (let i = 1; i < turnos.length; i++) {
        const anterior = turnos[i - 1];
        const descanso = (turnos[i].inicio - anterior.inicio) / HORA - anterior.horas;
        expect(descanso).toBeGreaterThanOrEqual(anterior.horas === 24 ? 72 : 36);
      }
    }
    const diasDeFerias = (agenda.get(enfermeiros[0]) ?? []).filter((t) => t.dia === 10 || t.dia === 11);
    expect(diasDeFerias).toEqual([]);

    // Quatro pessoas por posto bastam para cobrir o mês; as férias de uma delas podem abrir, no máximo, lacunas de enfermagem.
    expect(gerada.body.pendencias.filter((p: { funcao: string }) => p.funcao === 'tecnicos')).toEqual([]);
    expect(gerada.body.pendencias.length).toBeLessThanOrEqual(4);

    const validada = await http.post(`/escalas/${gerada.body.escala.id}/revisao`).set(auth())
      .send({ revisaoEsperada: gerada.body.escala.revisao }).expect(200);
    expect(validada.body.escala.status).toBe('em_revisao');
  });
});

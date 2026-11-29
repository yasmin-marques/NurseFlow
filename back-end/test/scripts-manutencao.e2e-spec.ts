/**
 * Scripts operacionais que gravam ou apagam dados, executados como na linha de comando contra bancos em memória.
 * Cada processo roda num diretório temporário vazio: o `dotenv` dos scripts nunca alcança o `.env` do projeto.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { aplicarMigrations } from './helpers';

const SCRIPTS = resolve(process.cwd(), 'scripts');

describe('scripts de manutenção (e2e)', () => {
  let servidor: MongoMemoryReplSet;
  let client: mongoose.mongo.MongoClient;
  let pasta: string;

  const uri = (banco: string) => servidor.getUri(banco);
  const db = (banco: string) => client.db(banco);

  const executar = (script: string, env: Record<string, string>, args: string[] = []) => {
    const base = Object.fromEntries(
      ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP'].flatMap((k) => (process.env[k] ? [[k, process.env[k] as string]] : [])),
    );
    const r = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
      cwd: pasta,
      env: { ...base, ...env },
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { codigo: r.status, saida: `${r.stdout}${r.stderr}` };
  };

  beforeAll(async () => {
    // O nome rs0 é exigido pela limpeza da homologação.
    servidor = await MongoMemoryReplSet.create({ replSet: { count: 1, name: 'rs0' } });
    client = new mongoose.mongo.MongoClient(servidor.getUri());
    await client.connect();
    pasta = mkdtempSync(join(tmpdir(), 'nurseflow-scripts-'));
  });

  afterAll(async () => {
    await client?.close();
    await servidor?.stop();
    if (pasta) rmSync(pasta, { recursive: true, force: true });
  });

  describe('seed-coordenacao', () => {
    const BANCO = 'scripts_coordenacao';
    const env = (extra: Record<string, string> = {}) => ({
      MONGODB_URI: uri(BANCO),
      SEED_COORDENACAO_NOME: 'Coordenação',
      SEED_COORDENACAO_EMAIL: '  Coord@NurseFlow.com ',
      SEED_COORDENACAO_CPF: '111.444.777-35',
      SEED_COORDENACAO_SENHA: 'senha-inicial-123',
      ...extra,
    });

    beforeAll(async () => aplicarMigrations(uri(BANCO)));

    it.each([
      ['SEED_COORDENACAO_EMAIL', '', /SEED_COORDENACAO_EMAIL/],
      ['SEED_COORDENACAO_SENHA', 'curta', /8 a 72/],
    ])('falha sem gravar quando %s é inválida', async (nome, valor, mensagem) => {
      const r = executar('seed-coordenacao.js', env({ [nome]: valor }));
      expect(r.codigo).toBe(1);
      expect(r.saida).toMatch(mensagem);
      expect(await db(BANCO).collection('usuarios').countDocuments()).toBe(0);
    });

    it('cria a conta normalizada, com senha em hash e vínculo de administrador', async () => {
      const r = executar('seed-coordenacao.js', env());
      expect(r.codigo).toBe(0);
      expect(r.saida).not.toContain('senha-inicial-123');
      const usuario = await db(BANCO).collection('usuarios').findOne({ email: 'coord@nurseflow.com' });
      expect(usuario).toMatchObject({ cpf: '11144477735', tipoUsuario: 'administrador' });
      expect(await bcrypt.compare('senha-inicial-123', usuario!.senha as string)).toBe(true);
      expect(await db(BANCO).collection('administradores').countDocuments({ usuarioId: usuario!._id })).toBe(1);
    });

    it('é idempotente, não troca a senha existente e repara só o vínculo ausente', async () => {
      const antes = await db(BANCO).collection('usuarios').findOne({});
      await db(BANCO).collection('administradores').deleteMany({});
      expect(executar('seed-coordenacao.js', env({ SEED_COORDENACAO_SENHA: 'outra-senha-456' })).codigo).toBe(0);
      expect(await db(BANCO).collection('usuarios').find().toArray()).toEqual([antes]);
      expect(await db(BANCO).collection('administradores').countDocuments({ usuarioId: antes!._id })).toBe(1);
    });

    it('não promove a administrador um profissional que já usa o e-mail', async () => {
      await db(BANCO).collection('administradores').deleteMany({});
      await db(BANCO).collection('usuarios').updateOne({}, { $set: { tipoUsuario: 'profissionalDaSaude' } });
      expect(executar('seed-coordenacao.js', env()).codigo).toBe(0);
      expect(await db(BANCO).collection('administradores').countDocuments()).toBe(0);
      expect(await db(BANCO).collection('usuarios').findOne({})).toMatchObject({ tipoUsuario: 'profissionalDaSaude' });
    });
  });

  describe('exigir-setor-fixo', () => {
    const BANCO = 'scripts_setor_fixo';
    const profissional = (extra: Record<string, unknown> = {}) => ({
      usuarioId: new mongoose.Types.ObjectId(),
      coren: `COREN-${new mongoose.Types.ObjectId().toString()}`,
      tipoVinculo: 'clt',
      status: 'ativo',
      formacao: 'tecnico',
      sincronizaAgenda: false,
      ...extra,
    });
    const rodar = (...args: string[]) => executar('exigir-setor-fixo.js', { MONGODB_URI: uri(BANCO) }, args);
    const semSetor = () => db(BANCO).collection('profissionaisDaSaude').insertOne(profissional());

    beforeAll(async () => {
      await aplicarMigrations(uri(BANCO));
      // Um profissional sem setor e outro apontando para um setor inexistente.
      await db(BANCO).collection('profissionaisDaSaude').insertMany([
        profissional({ coren: 'SEM-SETOR' }),
        profissional({ coren: 'SETOR-FANTASMA', setorId: new mongoose.Types.ObjectId() }),
      ]);
    });

    it('--listar mostra as pendências sem falhar nem alterar o validator', async () => {
      const r = rodar('--listar');
      expect(r.codigo).toBe(0);
      expect(r.saida).toContain('SEM-SETOR');
      expect(r.saida).toContain('SETOR-FANTASMA');
      await expect(semSetor()).resolves.toBeDefined();
    });

    it('termina com código 1 e não torna o setor obrigatório enquanto houver pendências', async () => {
      const r = rodar();
      expect(r.codigo).toBe(1);
      await expect(semSetor()).resolves.toBeDefined();
    });

    it('sem pendências, passa a exigir setorId no banco', async () => {
      const { insertedId } = await db(BANCO)
        .collection('setores')
        .insertOne({ nome: 'UTI', ativo: true, plantao24h: { enfermeiros: 1, tecnicos: 1 } });
      await db(BANCO).collection('profissionaisDaSaude').updateMany({}, { $set: { setorId: insertedId } });
      expect(rodar().codigo).toBe(0);
      await expect(semSetor()).rejects.toThrow(/validation/i);
    });
  });

  describe('cleanup-demo-trocas', () => {
    const BANCO = 'scripts_demo_trocas';
    const idDemo = (n: number) => new mongoose.mongo.ObjectId(`6ff000000000000000000${String(n).padStart(3, '0')}`);
    const solicitacoes = () => db(BANCO).collection('solicitacoesTroca');
    const rodar = (...args: string[]) => executar('cleanup-demo-trocas.js', { MONGODB_URI: uri(BANCO) }, args);
    const semear = async (quantas: number) => {
      await solicitacoes().deleteMany({});
      await solicitacoes().insertMany([
        ...Array.from({ length: quantas }, (_, i) => ({ _id: idDemo(50 + i), origemDemo: 'demo-trocas-2027-01-v1', ano: 2027, mes: 1 })),
        // Registro real do mesmo período: nunca pode ser removido.
        { _id: new mongoose.mongo.ObjectId(), ano: 2027, mes: 1 },
      ]);
    };

    it('sem --confirm apenas conta, sem excluir', async () => {
      await semear(7);
      const r = rodar();
      expect(r.codigo).toBe(0);
      expect(r.saida).toContain('Solicitações: 7/7');
      expect(await solicitacoes().countDocuments()).toBe(8);
    });

    it('com --confirm cancela a exclusão se o cenário não estiver completo', async () => {
      await semear(6);
      const r = rodar('--confirm');
      expect(r.codigo).toBe(1);
      expect(await solicitacoes().countDocuments()).toBe(7);
    });

    it('com --confirm remove somente os documentos marcados como demonstração', async () => {
      await semear(7);
      expect(rodar('--confirm').codigo).toBe(0);
      const restantes = await solicitacoes().find().toArray();
      expect(restantes).toHaveLength(1);
      expect(restantes[0]).not.toHaveProperty('origemDemo');
    });
  });

  describe('cleanup-extras-homologacao', () => {
    const ALVO = 'nurseflow_extras_homolog_teste';
    const env = (banco: string, extra: Record<string, string> = {}) => {
      const url = new URL(uri(banco));
      url.searchParams.set('replicaSet', 'rs0');
      return { EXTRAS_HOMOLOG_MONGODB_URI: url.toString(), EXTRAS_HOMOLOG_CONFIRM: 'DELETE_EXCLUSIVE_DATABASE', ...extra };
    };
    const rodar = (variaveis: Record<string, string>) => executar('cleanup-extras-homologacao.js', variaveis);
    const total = (banco: string) => db(banco).collection('marcador').countDocuments();

    beforeAll(async () => {
      for (const banco of [ALVO, 'nurseflow']) await db(banco).collection('marcador').insertOne({ ok: true });
    });

    it.each([
      ['em produção', () => env(ALVO, { NODE_ENV: 'production' }), ALVO],
      ['sem a confirmação explícita', () => env(ALVO, { EXTRAS_HOMOLOG_CONFIRM: 'sim' }), ALVO],
      ['contra um banco que não é exclusivo de homologação', () => env('nurseflow'), 'nurseflow'],
    ])('recusa a exclusão %s', async (_caso, variaveis, banco) => {
      expect(rodar(variaveis()).codigo).not.toBe(0);
      expect(await total(banco)).toBe(1);
    });

    it('remove apenas o banco exclusivo quando todas as proteções são atendidas', async () => {
      expect(rodar(env(ALVO)).codigo).toBe(0);
      expect(await total(ALVO)).toBe(0);
      expect(await total('nurseflow')).toBe(1);
    });
  });
});

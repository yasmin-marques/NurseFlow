/**
 * Matriz de autorização de TODA a API. A tabela abaixo é a especificação (independente dos decorators do código):
 * qualquer rota nova ou mudança de perfil precisa ser refletida aqui, ou o teste falha.
 */
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { configurarApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { TipoUsuario } from '../src/usuarios/schemas/usuario.schema';
import { UsuariosService } from '../src/usuarios/usuarios.service';
import { aplicarMigrations, type BancoDeTeste, iniciarBanco } from './helpers';

const SENHA = 'senha-de-teste-123';
const ID = '64b7f0f0f0f0f0f0f0f0f0f0';

type Perfil = 'coordenacao' | 'enfermeiro' | 'tecnico';
type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';

const TODOS: Perfil[] = ['coordenacao', 'enfermeiro', 'tecnico'];
const COORD: Perfil[] = ['coordenacao'];
const PROF: Perfil[] = ['enfermeiro', 'tecnico'];

/** [método, rota no formato OpenAPI, perfis autorizados] */
const MATRIZ: [Metodo, string, Perfil[]][] = [
  ['get', '/auth/me', TODOS],
  ['get', '/auth/me/perfil', TODOS],
  ['patch', '/auth/me/perfil', TODOS],

  ['get', '/profissionais', COORD],
  ['post', '/profissionais', COORD],
  ['get', '/profissionais/todos', COORD],
  ['get', '/profissionais/importacao/modelo', COORD],
  ['post', '/profissionais/importacao/previa', COORD],
  ['post', '/profissionais/importacao', COORD],
  ['get', '/profissionais/{id}', COORD],
  ['patch', '/profissionais/{id}', COORD],
  ['patch', '/profissionais/{id}/desativar', COORD],

  ['get', '/profissionais/{profissionalId}/restricoes', COORD],
  ['post', '/profissionais/{profissionalId}/restricoes', COORD],
  ['get', '/profissionais/{profissionalId}/restricoes/conflitos', COORD],
  ['patch', '/profissionais/{profissionalId}/restricoes/{restricaoId}', COORD],
  ['delete', '/profissionais/{profissionalId}/restricoes/{restricaoId}', COORD],
  ['get', '/restricoes', COORD],

  ['get', '/setores', COORD],
  ['post', '/setores', COORD],
  ['get', '/setores/{id}', COORD],
  ['patch', '/setores/{id}', COORD],
  ['patch', '/setores/{id}/inativar', COORD],
  ['patch', '/setores/{id}/ativar', COORD],
  ['post', '/setores/{id}/subsetores', COORD],
  ['patch', '/setores/{id}/subsetores/{subsetorId}', COORD],
  ['patch', '/setores/{id}/subsetores/{subsetorId}/inativar', COORD],
  ['patch', '/setores/{id}/subsetores/{subsetorId}/ativar', COORD],

  ['get', '/configuracoes', COORD],
  ['patch', '/configuracoes/limites', COORD],
  ['put', '/configuracoes/cargas', COORD],
  ['get', '/configuracoes/cargas/{vinculo}', COORD],

  ['get', '/escalas', COORD],
  ['post', '/escalas', COORD],
  ['get', '/escalas/historico', COORD],
  ['post', '/escalas/gerar', COORD],
  ['delete', '/escalas/gerar/{operacaoId}', COORD],
  ['get', '/escalas/{id}', COORD],
  ['delete', '/escalas/{id}', COORD],
  ['delete', '/escalas/{id}/publicada', COORD],
  ['post', '/escalas/{id}/plantoes', COORD],
  ['post', '/escalas/{id}/plantoes/validar-lote', COORD],
  ['post', '/escalas/{id}/plantoes/lote', COORD],
  ['patch', '/escalas/{id}/plantoes/{plantaoId}', COORD],
  ['post', '/escalas/{id}/revisao', COORD],
  ['post', '/escalas/{id}/validar', COORD],
  ['post', '/escalas/{id}/publicar', COORD],
  ['get', '/escalas/{id}/versao-oficial', COORD],
  ['get', '/escalas/{id}/pdf', COORD],
  ['get', '/escalas/{id}/auditoria', COORD],

  // Leitura da escala oficial: exige vínculo de profissional (a Coordenação não tem).
  ['get', '/escala-profissional/meus-plantoes', PROF],
  ['get', '/escala-profissional/geral', PROF],
  ['get', '/escala-profissional/geral/dia', PROF],
  ['get', '/minha-escala/plantoes', PROF],

  ['get', '/notificacoes/escalas', TODOS],
  ['get', '/notificacoes/escalas/{escalaId}/versoes/{numero}', TODOS],
  ['patch', '/notificacoes/escalas/{id}/lida', TODOS],
  ['get', '/notificacoes/trocas', TODOS],
  ['patch', '/notificacoes/trocas/{id}/lida', TODOS],

  ['get', '/trocas', COORD],
  ['get', '/trocas/historico', COORD],
  ['get', '/trocas/{id}', COORD],
  ['get', '/trocas/{id}/validacao', COORD],
  ['post', '/trocas/{id}/aprovar', COORD],
  ['post', '/trocas/{id}/recusar', COORD],

  ['get', '/trocas/minhas', PROF],
  ['post', '/trocas/minhas', PROF],
  ['get', '/trocas/minhas/contagem', PROF],
  ['get', '/trocas/minhas/plantoes', PROF],
  ['get', '/trocas/minhas/plantoes/{vinculoId}/candidatos', PROF],
  ['get', '/trocas/minhas/{id}', PROF],
  ['post', '/trocas/minhas/{id}/aceite', PROF],
  ['post', '/trocas/minhas/{id}/recusar', PROF],
  ['post', '/trocas/minhas/{id}/cancelar', PROF],

  // Extras: consulta liberada a qualquer usuário autenticado; mutações só pela Coordenação.
  ['get', '/extras', TODOS],
  ['get', '/extras/resumo', TODOS],
  ['get', '/extras/cobertura', COORD],
  ['get', '/extras/{id}', TODOS],
  ['post', '/extras', COORD],
  ['patch', '/extras/{id}', COORD],
  ['post', '/extras/{id}/cancelar', COORD],
  ['post', '/extras/{id}/conciliar', COORD],
  ['post', '/extras/{id}/desconciliar', COORD],

  ['get', '/integracoes/google-agenda', PROF],
  ['post', '/integracoes/google-agenda/conectar', PROF],
  ['post', '/integracoes/google-agenda/sincronizar', PROF],
  ['post', '/integracoes/google-agenda/desativar', PROF],
];

/** Únicas rotas que respondem sem autenticação. */
const PUBLICAS = [
  'post /auth/login',
  'post /auth/recuperar-senha',
  'post /auth/redefinir-senha',
  'get /integracoes/google-agenda/callback',
];

/** Parâmetros de consulta válidos para rotas que só verificam o vínculo profissional depois da validação. */
const CONSULTAS: Record<string, string> = {
  '/escala-profissional/geral': '?ano=2027&mes=1',
  '/escala-profissional/geral/dia': '?data=2027-01-01',
};

const concreta = (rota: string) =>
  rota.replace('{numero}', '1').replace('{vinculo}', 'clt').replace(/\{\w+\}/g, ID) + (CONSULTAS[rota] ?? '');

describe('Matriz de autorização da API (e2e)', () => {
  let banco: BancoDeTeste;
  let app: INestApplication;
  const tokens = {} as Record<Perfil, string>;

  const chamar = (metodo: Metodo, rota: string, token?: string) => {
    const chamada = request(app.getHttpServer())[metodo](concreta(rota));
    if (token) chamada.set('Authorization', `Bearer ${token}`);
    // Corpo vazio e ids inexistentes: perfis autorizados param na validação, sem alterar dados.
    return metodo === 'get' ? chamada : chamada.send({});
  };

  beforeAll(async () => {
    banco = await iniciarBanco('nurseflow_autorizacao');
    await aplicarMigrations(banco.uri);
    process.env.MONGODB_URI = banco.uri;
    process.env.JWT_SECRET = 'segredo-de-teste-com-mais-de-16-caracteres';
    process.env.PROFISSIONAL_SENHA_PADRAO = SENHA;

    const { AppModule } = await import('../src/app.module.js');
    const modulo = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = modulo.createNestApplication();
    configurarApp(app);
    await app.init();

    const usuarios = app.get(UsuariosService);
    const coord = await usuarios.criar({
      nome: 'Coordenação',
      email: 'coordenacao@nurseflow.com',
      cpf: '11144477735',
      senha: await AuthService.gerarHashSenha(SENHA),
      tipoUsuario: TipoUsuario.ADMINISTRADOR,
    });
    await usuarios.criarAdministrador(coord._id);

    const http = request(app.getHttpServer());
    const login = async (email: string) =>
      (await http.post('/auth/login').send({ email, senha: SENHA }).expect(200)).body.accessToken as string;
    tokens.coordenacao = await login('coordenacao@nurseflow.com');
    const auth = { Authorization: `Bearer ${tokens.coordenacao}` };
    const setorId = (
      await http.post('/setores').set(auth).send({ nome: 'UTI', plantao24h: { enfermeiros: 1, tecnicos: 1 } }).expect(201)
    ).body.id as string;
    for (const [formacao, cpf, coren] of [
      ['enfermeiro', '52998224725', 'COREN-CE 111111'],
      ['tecnico', '39053344705', 'COREN-CE 222222'],
    ] as const) {
      await http
        .post('/profissionais')
        .set(auth)
        .send({ nome: `Pessoa ${formacao}`, cpf, coren, formacao, tipoVinculo: 'clt', email: `${formacao}@nurseflow.com`, setorId })
        .expect(201);
      tokens[formacao] = await login(`${formacao}@nurseflow.com`);
    }
  });

  afterAll(async () => {
    await app?.close();
    await banco?.parar();
  });

  it('cobre todas as rotas expostas pela aplicação (nenhuma fica fora da matriz)', () => {
    const documento = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    const expostas = Object.entries(documento.paths).flatMap(([rota, operacoes]) =>
      Object.keys(operacoes as object).map((metodo) => `${metodo} ${rota}`),
    );
    const esperadas = [...PUBLICAS, ...MATRIZ.map(([metodo, rota]) => `${metodo} ${rota}`)];
    expect(expostas.sort()).toEqual(esperadas.sort());
  });

  it.each(MATRIZ)('%s %s responde 401 sem token e com token adulterado', async (metodo, rota) => {
    await chamar(metodo, rota).expect(401);
    await chamar(metodo, rota, `${tokens.coordenacao}x`).expect(401);
  });

  it.each(MATRIZ)('%s %s aplica o perfil exigido', async (metodo, rota, permitidos) => {
    for (const perfil of TODOS) {
      const resposta = await chamar(metodo, rota, tokens[perfil]);
      if (permitidos.includes(perfil)) {
        // Autorizado: pode falhar por validação/ausência (400, 404, 409, 422, 503), nunca por permissão ou erro interno.
        expect({ perfil, status: resposta.status }).not.toEqual({ perfil, status: 401 });
        expect({ perfil, status: resposta.status }).not.toEqual({ perfil, status: 403 });
        expect({ perfil, status: resposta.status }).not.toEqual({ perfil, status: 500 });
      } else {
        expect({ perfil, status: resposta.status }).toEqual({ perfil, status: 403 });
      }
    }
  });
});

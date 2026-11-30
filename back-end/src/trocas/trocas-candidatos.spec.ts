import { Types } from 'mongoose';
import { jest } from '@jest/globals';
import { TrocasService, type ContextoValidacaoCandidatos } from './trocas.service';
import { MinhasTrocasService } from './minhas-trocas.service';
import { chaveCompatibilidade } from './compatibilidade-troca';
import { Perfil } from '../common/enums/perfil.enum';
import { Formacao, StatusProfissional, TipoVinculo } from '../profissionais/profissionais.enums';
import { OrigemCobertura, StatusEscala, TipoPlantao } from '../escalas/schemas';
import { TipoRestricao, type Restricao } from '../restricoes/restricao.schema';
import { inicioPlantaoFortaleza, periodoFortaleza } from '../common/utils/date';
import { candidatoNaJanela, plantaoFuturo } from './janela-troca';

type Item = Record<string, any>;

class QueryFake {
  private getResult: () => any;
  constructor(getResult: () => any) { this.getResult = getResult; }
  lean() { return this; }
  select() { return this; }
  sort() { return this; }
  skip() { return this; }
  limit() { return this; }
  session() { return this; }
  exec() { return Promise.resolve(this.getResult()); }
}

function corresponde(item: Item, filtro: Item = {}) {
  for (const [campo, valor] of Object.entries(filtro)) {
    if (campo === '$or') {
      if (!(valor as Item[]).some((parte) => corresponde(item, parte))) return false;
      continue;
    }
    if (valor && typeof valor === 'object' && '$in' in valor) {
      if (!(valor as any).$in.some((v: any) => String(v) === String(item[campo]))) return false;
      continue;
    }
    if (valor && typeof valor === 'object' && '$ne' in valor) {
      if (String(item[campo]) === String((valor as any).$ne)) return false;
      continue;
    }
    if (campo === 'inicio' || campo === 'fim') continue;
    if (String(item[campo]) !== String(valor)) return false;
  }
  return true;
}

function collection(items: Item[]) {
  return {
    find: (filtro: Item = {}) => new QueryFake(() => items.filter((item) => corresponde(item, filtro))),
    findById: (id: any) => new QueryFake(() => items.find((item) => String(item._id) === String(id)) ?? null),
    findOne: (filtro: Item = {}) => new QueryFake(() => items.find((item) => corresponde(item, filtro)) ?? null),
    countDocuments: (filtro: Item = {}) => new QueryFake(() => items.filter((item) => {
      if (filtro.status && String(item.status) !== String(filtro.status)) return false;
      if (filtro.$or) return filtro.$or.some((parte: Item) => corresponde(item, parte));
      return corresponde(item, filtro);
    }).length),
  };
}

function regraNormalizada(codigo: string, mensagem: string) {
  if (codigo === 'COMPETENCIAS_DIFERENTES' || codigo === 'ESCALAS_DIFERENTES') return 'TROCA_ENTRE_MESES';
  if (codigo === 'COBERTURA_INSUFICIENTE') return 'COBERTURA_MINIMA';
  if (codigo === 'PROFISSIONAL_INATIVO') return 'PROFISSIONAL_INATIVO';
  if (mensagem.includes('formação') || mensagem.includes('categoria') || codigo === 'CATEGORIA_DIFERENTE') return 'CATEGORIA_DIFERENTE';
  if (mensagem.includes('já está escalado')) return 'JA_ESCALADO_NO_DIA';
  if (mensagem.includes('descanso') || mensagem.includes('sobreposto') || mensagem.includes('intervalo insuficiente')) return 'DESCANSO';
  if (mensagem.includes('turno') || mensagem.includes('indisponível') || mensagem.includes('não pode fazer')) return 'RESTRICAO_TURNO_DATA';
  if (mensagem.includes('carga regular') || mensagem.includes('horas')) return 'CARGA_HORARIA';
  if (mensagem.includes('extras')) return 'LIMITE_EXTRAS';
  if (mensagem.includes('limite total') || mensagem.includes('RPA')) return 'CARGA_MENSAL';
  if (mensagem.includes('cobertura') || codigo === 'COBERTURA_INSUFICIENTE') return 'COBERTURA_MINIMA';
  return `${codigo}:${mensagem}`;
}

describe('descanso na busca e no banco', () => {
  it.each([
    ['12h no mesmo dia', '2026-11-12', '07:00', 12, '2026-11-12', '19:00', 12, false, false],
    ['12h em dias diferentes', '2026-11-11', '07:00', 12, '2026-11-12', '19:00', 12, false, true],
    ['24h insuficiente', '2026-11-08', '07:00', 24, '2026-11-11', '07:00', 24, false, true],
    ['24h suficiente', '2026-11-08', '07:00', 24, '2026-11-12', '07:00', 24, false, false],
    ['turnos consecutivos', '2026-11-11', '19:00', 12, '2026-11-12', '07:00', 12, false, true],
    ['12h na virada do mês', '2026-10-31', '07:00', 12, '2026-11-01', '19:00', 12, true, true],
    ['24h na virada insuficiente', '2026-10-30', '07:00', 24, '2026-11-02', '07:00', 24, true, true],
    ['24h na virada suficiente', '2026-10-28', '07:00', 24, '2026-11-01', '07:00', 24, true, false],
    ['36h menos um minuto', '2026-11-08', '07:00', 12, '2026-11-10', '06:59', 12, false, true],
    ['36h exatas', '2026-11-08', '07:00', 12, '2026-11-10', '07:00', 12, false, false],
    ['36h mais um minuto', '2026-11-08', '07:00', 12, '2026-11-10', '07:01', 12, false, false],
    ['72h menos um minuto', '2026-11-08', '07:00', 24, '2026-11-12', '06:59', 24, false, true],
    ['72h exatas', '2026-11-08', '07:00', 24, '2026-11-12', '07:00', 24, false, false],
    ['72h mais um minuto', '2026-11-08', '07:00', 24, '2026-11-12', '07:01', 24, false, false],
  ])('%s', async (_nome, diaAnterior, horaAnterior, duracaoAnterior, diaDestino, horaDestino, duracaoDestino, adjacente, conflito) => {
    const escalaId = new Types.ObjectId(), anteriorId = new Types.ObjectId(), setorId = new Types.ObjectId();
    const a = new Types.ObjectId(), b = new Types.ObjectId(), ua = new Types.ObjectId(), ub = new Types.ObjectId();
    const escala = { _id: escalaId, ano: 2026, mes: 11, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1 };
    const plantao = (dia: string, hora: string, duracao: number, escala = escalaId) => ({
      _id: new Types.ObjectId(), escalaId: escala, setorId, data: new Date(`${dia}T00:00:00Z`),
      horarioInicio: hora, horarioFim: '07:00', duracaoHoras: duracao, tipo: TipoPlantao.REGULAR,
    });
    const original = plantao('2026-11-25', '07:00', 12);
    const destino = plantao(diaDestino, horaDestino, duracaoDestino);
    const anterior = plantao(diaAnterior, horaAnterior, duracaoAnterior, adjacente ? anteriorId : escalaId);
    const vinculo = (p: typeof original, profissionalId: Types.ObjectId) => ({
      _id: new Types.ObjectId(), plantaoId: p._id, profissionalId, funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: OrigemCobertura.REGULAR,
    });
    const va = vinculo(original, a), vb = vinculo(destino, b), vn = vinculo(anterior, a);
    const profissionais = [a, b].map((id, i) => ({ _id: id, usuarioId: i ? ub : ua, formacao: Formacao.ENFERMEIRO, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId, subsetorId: null }));
    const configuracoes = [{ chave: '2026-11', limiteTrocas: 99, maxExtras: 99, limitePlantoes: 99, maxExtrasClt: 99, maxExtrasConcursado: 99, cargas: { clt_30: { plantoes24h: 99, plantoes12h: 99 } } }];
    const service = new TrocasService({} as never, collection([]) as never, {} as never, {} as never, {} as never, {} as never,
      collection([va, vb, vn]) as never, collection([original, destino, anterior]) as never,
      collection([escala, { _id: anteriorId, ano: 2026, mes: 10, status: StatusEscala.PUBLICADA }]) as never,
      collection(profissionais) as never, collection([{ _id: ua, nome: 'Ana' }, { _id: ub, nome: 'Bea' }]) as never,
      collection([{ _id: setorId, nome: 'Setor', plantao24h: { enfermeiros: 0, tecnicos: 0 } }]) as never,
      collection([]) as never, {} as never, collection(configuracoes) as never, {} as never, collection([]) as never, collection([]) as never);
    const contexto = await service.prepararContextoValidacaoCandidatos(String(escalaId));
    const memoria = await service.validarParEmMemoria(String(va._id), String(vb._id), contexto);
    const troca = { _id: new Types.ObjectId(), status: 'aguardando_resposta', mes: 11, ano: 2026, solicitanteProfissionalId: a,
      profissionalSolicitadoId: b, vinculoSolicitanteId: va._id, vinculoSolicitadoId: vb._id, criadaEm: new Date(), aceite: null };
    const banco = await service.validarNoBanco(troca._id, undefined, false, troca as never, false);
    const temDescanso = (items: { mensagem: string }[]) => items.some(item => item.mensagem.includes('intervalo insuficiente'));
    expect({ memoria: temDescanso(memoria.impedimentos), banco: temDescanso(banco.impedimentos) }).toEqual({ memoria: conflito, banco: conflito });
  });
});

describe('restrições conservadoras de trocas', () => {
  it.each([
    { nome: 'regular e regular no mesmo dia', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.REGULAR, ocupado: true, referencia: 'nenhuma', bloqueioExtra: false },
    { nome: 'regular e extra inferido no mesmo dia', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: true, referencia: 'nenhuma', bloqueioExtra: false },
    { nome: 'regular e extra com referência inexistente', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: true, referencia: 'inexistente', bloqueioExtra: true },
    { nome: 'regular e extra programado para o destinatário', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: true, referencia: 'destinatario', bloqueioExtra: true },
    { nome: 'programação de outro profissional', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: true, referencia: 'outro', bloqueioExtra: true },
    { nome: 'extra diurno e regular noturno', diurno: TipoPlantao.EXTRA, noturno: TipoPlantao.REGULAR, ocupado: true, referencia: 'nenhuma', bloqueioExtra: false },
    { nome: 'extra e extra no mesmo dia', diurno: TipoPlantao.EXTRA, noturno: TipoPlantao.EXTRA, ocupado: true, referencia: 'valida', bloqueioExtra: true },
    { nome: 'transferência programada em data livre', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: false, referencia: 'valida', bloqueioExtra: true },
    { nome: 'programação com vínculo reverso sem referência direta', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: false, referencia: 'reversa', bloqueioExtra: true },
    { nome: 'referência reversa de programação cancelada', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: false, referencia: 'cancelada', bloqueioExtra: true },
    { nome: 'extra inferido em data livre', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.EXTRA, ocupado: false, referencia: 'nenhuma', bloqueioExtra: false },
    { nome: 'troca regular em data livre', diurno: TipoPlantao.REGULAR, noturno: TipoPlantao.REGULAR, ocupado: false, referencia: 'nenhuma', bloqueioExtra: false },
  ])('$nome', async ({ diurno, noturno, ocupado, referencia, bloqueioExtra }) => {
    const escalaId = new Types.ObjectId(), setorId = new Types.ObjectId(), extraId = new Types.ObjectId();
    const profissionais = [0, 1].map(() => ({ _id: new Types.ObjectId(), usuarioId: new Types.ObjectId(),
      formacao: Formacao.ENFERMEIRO, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId, subsetorId: null }));
    const plantao = (dia: number, hora: string, tipo: TipoPlantao) => ({ _id: new Types.ObjectId(), escalaId, setorId,
      data: new Date(Date.UTC(2027, 0, dia)), horarioInicio: hora, horarioFim: hora === '07:00' ? '19:00' : '07:00', duracaoHoras: 12, tipo });
    const plantoes = [plantao(5, '07:00', TipoPlantao.REGULAR), plantao(20, '19:00', noturno), plantao(ocupado ? 20 : 10, '07:00', diurno)];
    const vinculos: Item[] = plantoes.map((p, i) => ({ _id: new Types.ObjectId(), plantaoId: p._id,
      profissionalId: profissionais[i === 1 ? 1 : 0]._id, funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: 'regular' }));
    if (!['nenhuma', 'reversa', 'cancelada'].includes(referencia)) vinculos[1].extraProgramadoId = extraId;
    const extras = ['outro', 'destinatario', 'valida', 'reversa', 'cancelada'].includes(referencia) ? [{
      _id: extraId, plantaoProfissionalId: vinculos[1]._id, substitutoId: referencia === 'outro' ? new Types.ObjectId() : referencia === 'destinatario' ? profissionais[0]._id : profissionais[1]._id,
      situacao: referencia === 'cancelada' ? 'cancelado' : 'programado', data: '2027-01-20', opcao: '12n',
    }] : [];
    const escala = { _id: escalaId, ano: 2027, mes: 1, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1 };
    const config = { chave: '2027-01', limiteTrocas: 5, maxExtras: 10, limitePlantoes: 20, maxExtrasClt: 10, maxExtrasConcursado: 10,
      cargas: { clt_31: { plantoes24h: 10, plantoes12h: 20 } } };
    const service = new TrocasService({} as never, collection([]) as never, {} as never, {} as never, {} as never, {} as never,
      collection(vinculos) as never, collection(plantoes) as never, collection([escala]) as never,
      collection(profissionais) as never, collection(profissionais.map((p) => ({ _id: p.usuarioId, nome: 'Profissional' }))) as never,
      collection([{ _id: setorId, nome: 'Setor', plantao24h: { enfermeiros: 0, tecnicos: 0 } }]) as never,
      collection([]) as never, {} as never, collection([config]) as never, {} as never, collection(extras) as never, collection([]) as never);
    const contexto = await service.prepararContextoValidacaoCandidatos(String(escalaId));
    const memoria = await service.validarParEmMemoria(String(vinculos[0]._id), String(vinculos[1]._id), contexto);
    const banco = await service.validarPar(String(vinculos[0]._id), String(vinculos[1]._id), 1, 2027);
    for (const result of [memoria, banco]) {
      expect(result.impedimentos.some((item) => item.mensagem.includes('já está escalado'))).toBe(ocupado);
      expect(result.impedimentos.some((item) => item.codigo === 'EXTRA_PROGRAMADO')).toBe(bloqueioExtra);
      if (!ocupado && !bloqueioExtra) expect(result.impedimentos).toEqual([]);
    }
  });
});

describe('horário local dos plantões de troca', () => {
  afterEach(() => jest.useRealTimers());

  it('respeita início e limites configurados da janela com horário de Fortaleza', () => {
    const minAnterior = process.env.TROCA_JANELA_MIN_DIAS;
    const maxAnterior = process.env.TROCA_JANELA_MAX_DIAS;
    process.env.TROCA_JANELA_MIN_DIAS = '1';
    process.env.TROCA_JANELA_MAX_DIAS = '2';
    try {
      const plantao = { data: new Date('2026-12-01T00:00:00Z'), horarioInicio: '07:00' };
      expect(plantaoFuturo(plantao, new Date('2026-12-01T09:59:59.999Z'))).toBe(true);
      expect(plantaoFuturo(plantao, new Date('2026-12-01T10:00:00Z'))).toBe(false);
      expect(candidatoNaJanela(plantao, new Date('2026-11-30T10:00:00Z'))).toBe(true);
      expect(candidatoNaJanela(plantao, new Date('2026-11-30T10:00:00.001Z'))).toBe(false);
      expect(candidatoNaJanela(plantao, new Date('2026-11-29T10:00:00Z'))).toBe(true);
      expect(candidatoNaJanela(plantao, new Date('2026-11-29T09:59:59.999Z'))).toBe(false);
    } finally {
      if (minAnterior === undefined) delete process.env.TROCA_JANELA_MIN_DIAS; else process.env.TROCA_JANELA_MIN_DIAS = minAnterior;
      if (maxAnterior === undefined) delete process.env.TROCA_JANELA_MAX_DIAS; else process.env.TROCA_JANELA_MAX_DIAS = maxAnterior;
    }
  });

  it('converte 07h locais para 10h UTC e usa o mês local na virada', () => {
    const inicio = inicioPlantaoFortaleza(new Date('2026-11-01T00:00:00Z'), '07:00');
    expect(inicio.toISOString()).toBe('2026-11-01T10:00:00.000Z');
    expect(inicio.getTime() > new Date('2026-11-01T09:59:00Z').getTime()).toBe(true);
    expect(inicio.getTime() > new Date('2026-11-01T10:00:00Z').getTime()).toBe(false);
    expect(periodoFortaleza(new Date('2026-12-01T02:59:00Z'))).toEqual({ ano: 2026, mes: 11 });
    expect(periodoFortaleza(new Date('2026-12-01T03:00:00Z'))).toEqual({ ano: 2026, mes: 12 });
    expect(inicioPlantaoFortaleza(new Date('2026-11-01T00:00:00Z'), '00:00').toISOString()).toBe('2026-11-01T03:00:00.000Z');
  });

  it('aplica a janela padrão de 60 dias e exclui candidato que já começou', async () => {
    const escalaId = new Types.ObjectId(), setorId = new Types.ObjectId();
    const profissionais = [0, 1].map(() => ({ _id: new Types.ObjectId(), usuarioId: new Types.ObjectId(),
      formacao: Formacao.ENFERMEIRO, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId, subsetorId: null }));
    const plantoes = [20, 5].map(dia => ({ _id: new Types.ObjectId(), escalaId, setorId, data: new Date(Date.UTC(2027, 0, dia)),
      horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR }));
    const vinculos = plantoes.map((p, i) => ({ _id: new Types.ObjectId(), plantaoId: p._id, profissionalId: profissionais[i]._id,
      funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: OrigemCobertura.REGULAR }));
    const escala = { _id: escalaId, ano: 2027, mes: 1, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1 };
    const modelos = { profissionais: collection(profissionais), usuarios: collection(profissionais.map(p => ({ _id: p.usuarioId, nome: 'Teste' }))),
      escalas: collection([escala]), versoes: collection([{ escalaId, numero: 1, snapshot: { plantoes, profissionaisRelacionados: vinculos } }]),
      plantoes: collection(plantoes), vinculos: collection(vinculos), setores: collection([{ _id: setorId, nome: 'Setor', plantao24h: { enfermeiros: 0, tecnicos: 0 } }]),
      configuracoes: collection([{ chave: '2027-01', limiteTrocas: 5, maxExtras: 10, limitePlantoes: 20, maxExtrasConcursado: 10, maxExtrasClt: 10, cargas: { clt_31: { plantoes24h: 10, plantoes12h: 20 } } }]) };
    const regras = new TrocasService({} as never, collection([]) as never, {} as never, {} as never, {} as never, modelos.versoes as never,
      modelos.vinculos as never, modelos.plantoes as never, modelos.escalas as never, modelos.profissionais as never,
      modelos.usuarios as never, modelos.setores as never, collection([]) as never, {} as never, modelos.configuracoes as never, {} as never, collection([]) as never, collection([]) as never);
    const busca = new MinhasTrocasService({} as never, modelos.profissionais as never, modelos.usuarios as never, {} as never,
      modelos.escalas as never, modelos.versoes as never, modelos.plantoes as never, modelos.vinculos as never,
      {} as never, {} as never, {} as never, modelos.setores as never, regras);
    const usuario = { id: String(profissionais[0].usuarioId), profissionalId: String(profissionais[0]._id), perfil: Perfil.ENFERMEIRO, nome: '', email: '' };
    const inicio = Date.parse('2027-01-05T10:00:00Z');
    jest.useFakeTimers();
    for (const [agora, esperado] of [[inicio - 60 * 86400000 - 1, 0], [inicio - 60 * 86400000, 1],
      [inicio - 60 * 86400000 + 1, 1], [inicio - 1, 1], [inicio, 0], [inicio + 1, 0]]) {
      jest.setSystemTime(agora);
      expect((await busca.candidatos(usuario, String(vinculos[0]._id))).itens).toHaveLength(esperado);
    }
  });
});

describe('equivalência completa candidatos antigos x in-memory', () => {
  it('percorre todos os pares do seed e falha listando cada divergência', async () => {
    const escalaA = new Types.ObjectId();
    const escalaAnterior = new Types.ObjectId();
    const setor1 = new Types.ObjectId();
    const setor2 = new Types.ObjectId();
    const profA = new Types.ObjectId();
    const profB = new Types.ObjectId();
    const profC = new Types.ObjectId();
    const profD = new Types.ObjectId();
    const profE = new Types.ObjectId();
    const profF = new Types.ObjectId();
    const usuarioA = new Types.ObjectId();
    const usuarios = [profA, profB, profC, profD, profE, profF].map((id, indice) => ({
      _id: new Types.ObjectId(), usuarioId: id, coren: `${indice}`, formacao: indice === 2 ? Formacao.TECNICO : Formacao.ENFERMEIRO,
      tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId: indice === 3 ? setor2 : setor1, subsetorId: null,
    }));
    usuarios[0]._id = profA;
    usuarios[1]._id = profB;
    usuarios[2]._id = profC;
    usuarios[3]._id = profD;
    usuarios[4]._id = profE;
    usuarios[5]._id = profF;
    const usuarioDocs = usuarios.map((prof) => ({ _id: prof._id === profA ? usuarioA : new Types.ObjectId(), nome: `Prof ${String(prof._id).slice(-4)}`, profissionalId: prof._id }));
    const profDocs = usuarios.map((prof) => ({ ...prof, usuarioId: usuarioDocs.find((u) => u.profissionalId === prof._id)!._id }));

    const dataBase = new Date('2026-10-20T00:00:00.000Z');
    const plantaoA = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1, data: dataBase, horarioInicio: '19:00', horarioFim: '07:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const dataB = new Date('2026-10-14T00:00:00.000Z');
    const plantaoB = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1, data: dataB, horarioInicio: '07:00', horarioFim: '07:00', duracaoHoras: 24, tipo: TipoPlantao.REGULAR };
    const plantaoC = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1, data: new Date('2026-10-23T00:00:00.000Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const plantaoD = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor2, data: new Date('2026-10-17T00:00:00.000Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const plantaoE = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1, data: new Date('2026-10-24T00:00:00.000Z'), horarioInicio: '19:00', horarioFim: '07:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const plantaoF = { _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1, data: new Date('2026-10-20T00:00:00.000Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const plantoesBordas = [-4, -3, 3, 4].map((delta) => ({
      _id: new Types.ObjectId(), escalaId: escalaA, setorId: setor1,
      data: new Date(Date.UTC(2026, 9, 20 + delta)),
      horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR,
    }));
    const plantaoAnteriorMes = { _id: new Types.ObjectId(), escalaId: escalaAnterior, setorId: setor1, data: new Date('2026-09-30T00:00:00.000Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR };
    const plantoes = [plantaoA, plantaoB, plantaoC, plantaoD, plantaoE, plantaoF, ...plantoesBordas, plantaoAnteriorMes];

    const vinculo = (plantao: Item, profissionalId: Types.ObjectId, funcao: Formacao) =>
      ({ _id: new Types.ObjectId(), plantaoId: plantao._id, profissionalId, funcao, lideranca: false, origemCobertura: 'regular' });
    const vinculoA = vinculo(plantaoA, profA, Formacao.ENFERMEIRO);
    const vinculoB = vinculo(plantaoB, profB, Formacao.ENFERMEIRO);
    const vinculoC = vinculo(plantaoC, profC, Formacao.TECNICO);
    const vinculoD = vinculo(plantaoD, profD, Formacao.ENFERMEIRO);
    const vinculoE = vinculo(plantaoE, profE, Formacao.ENFERMEIRO);
    const vinculoF = vinculo(plantaoF, profF, Formacao.ENFERMEIRO);
    const vinculosBordas = plantoesBordas.map((plantao, i) => vinculo(plantao, [profB, profD, profE, profF][i], i === 0 ? Formacao.ENFERMEIRO : i === 1 ? Formacao.ENFERMEIRO : i === 2 ? Formacao.ENFERMEIRO : Formacao.ENFERMEIRO));
    const vinculoAnterior = vinculo(plantaoAnteriorMes, profB, Formacao.ENFERMEIRO);
    const vinculos = [vinculoA, vinculoB, vinculoC, vinculoD, vinculoE, vinculoF, ...vinculosBordas, vinculoAnterior];

    const escalas = [
      { _id: escalaA, mes: 10, ano: 2026, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1, administradorId: new Types.ObjectId() },
      { _id: escalaAnterior, mes: 9, ano: 2026, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1, administradorId: new Types.ObjectId() },
    ];
    const setores = [
      { _id: setor1, nome: 'Setor 1', plantao24h: { enfermeiros: 0, tecnicos: 0 } },
      { _id: setor2, nome: 'Setor 2', plantao24h: { enfermeiros: 0, tecnicos: 0 } },
    ];
    const restricoes = [
      { _id: new Types.ObjectId(), profissionalId: profE, tipo: TipoRestricao.INDISPONIVEL, inicio: new Date('2026-10-01T00:00:00Z'), fim: new Date('2026-10-31T23:59:59Z'), turno: 'noturno' },
    ];
    const configuracoes = [{
      chave: '2026-10', limiteTrocas: 3, maxExtras: 4, limitePlantoes: 8,
      maxExtrasConcursado: 4, maxExtrasClt: 4,
      cargas: { clt_31: { plantoes24h: 2, plantoes12h: 6 } },
    }];

    const modeloVinculos = collection(vinculos);
    const modeloPlantoes = collection(plantoes);
    const modeloEscalas = collection(escalas);
    const modeloProfissionais = collection(profDocs);
    const modeloUsuarios = collection(usuarioDocs);
    const modeloSetores = collection(setores);
    const modeloRestricoes = collection(restricoes);
    const modeloConfiguracoes = collection(configuracoes);
    const modeloTrocas = collection([]);

    const service = new TrocasService(
      {} as never,
      modeloTrocas as never, {} as never, {} as never, {} as never, {} as never,
      modeloVinculos as never, modeloPlantoes as never, modeloEscalas as never,
      modeloProfissionais as never, modeloUsuarios as never, modeloSetores as never,
      modeloRestricoes as never, {} as never, modeloConfiguracoes as never, {} as never, collection([]) as never, collection([]) as never,
    );
    const contexto = await service.prepararContextoValidacaoCandidatos(String(escalaA));

    const pares: [typeof vinculoA, typeof vinculoA][] = [
      [vinculoA, vinculoB],
      [vinculoA, vinculoC],
      [vinculoA, vinculoD],
      [vinculoA, vinculoE],
      [vinculoA, vinculoF],
      ...vinculosBordas.map((v): [typeof vinculoA, typeof vinculoA] => [vinculoA, v]),
      [vinculoA, vinculoAnterior],
    ];
    const divergencias: string[] = [];

    for (const [va, vb] of pares) {
      const solicitanteId = String(va.profissionalId);
      const solicitadoId = String(vb.profissionalId);
      const temporaria = {
        _id: new Types.ObjectId(), status: 'aguardando_resposta', mes: 10, ano: 2026,
        solicitanteProfissionalId: new Types.ObjectId(solicitanteId),
        profissionalSolicitadoId: new Types.ObjectId(solicitadoId),
        vinculoSolicitanteId: va._id, vinculoSolicitadoId: vb._id,
        criadaEm: new Date(), aceite: null,
      } as any;
      const antigo = await service.validarNoBanco(temporaria._id, undefined, false, temporaria, false);
      const novo = await service.validarParEmMemoria(String(va._id), String(vb._id), contexto);
      // Compara também os filtros baratos que a busca antiga aplicava fora de validarNoBanco.
      const plantaoA = contexto.plantaoPorId.get(String(va.plantaoId));
      const plantaoB = contexto.plantaoPorId.get(String(vb.plantaoId));
      const profASeed = contexto.profissionaisPorId.get(String(va.profissionalId));
      const profBSeed = contexto.profissionaisPorId.get(String(vb.profissionalId));
      if (plantaoA && plantaoB) {
        if (profASeed?.formacao !== vb.funcao) {
          antigo.impedimentos.push({ codigo: 'REGRA_ESCALA', mensagem: 'A formação do profissional é incompatível com a função do posto.' });
        }
        if (profBSeed?.formacao !== va.funcao) {
          antigo.impedimentos.push({ codigo: 'REGRA_ESCALA', mensagem: 'A formação do profissional é incompatível com a função do posto.' });
        }
        const ocupadoA = (contexto.plantoesPorProfissional.get(String(va.profissionalId)) ?? [])
          .some((item) => String(item.vinculo._id) !== String(va._id)
            && String(item.vinculo._id) !== String(vb._id)
            && new Date(item.plantao.data).toISOString().slice(0, 10) === new Date(plantaoB.data).toISOString().slice(0, 10));
        const ocupadoB = (contexto.plantoesPorProfissional.get(String(vb.profissionalId)) ?? [])
          .some((item) => String(item.vinculo._id) !== String(va._id)
            && String(item.vinculo._id) !== String(vb._id)
            && new Date(item.plantao.data).toISOString().slice(0, 10) === new Date(plantaoA.data).toISOString().slice(0, 10));
        if (ocupadoA || ocupadoB) {
          antigo.impedimentos.push({ codigo: 'REGRA_ESCALA', mensagem: 'O profissional já está escalado na data selecionada.' });
        }
      }
      const regrasAntigas = new Set(antigo.impedimentos.map((item) => regraNormalizada(item.codigo, item.mensagem)));
      const regrasNovas = new Set(novo.impedimentos.map((item) => regraNormalizada(item.codigo, item.mensagem)));

      for (const regra of new Set([...regrasAntigas, ...regrasNovas])) {
        if (regrasAntigas.has(regra) !== regrasNovas.has(regra)) {
          const msgAntigo = antigo.impedimentos.find((item) => regraNormalizada(item.codigo, item.mensagem) === regra)?.mensagem ?? '(nenhum)';
          const msgNovo = novo.impedimentos.find((item) => regraNormalizada(item.codigo, item.mensagem) === regra)?.mensagem ?? '(nenhum)';
          divergencias.push(`par ${String(va._id)} ↔ ${String(vb._id)} | ${regra} | antigo: ${msgAntigo} | novo: ${msgNovo}`);
        }
      }
    }

    expect(divergencias).toEqual([]);
  });

  describe('filtros baratos da busca de candidatos', () => {
    afterEach(() => jest.useRealTimers());

    it.each([
      { nome: 'restrição no plantão original do colega, mas não no destino', mesmoDia: false, diaRestricao: 20, elegivel: true },
      { nome: 'plantões trocados no mesmo dia', mesmoDia: true, diaRestricao: null, elegivel: true },
      { nome: 'restrição no plantão de destino do colega', mesmoDia: false, diaRestricao: 5, elegivel: false },
    ])('aplica a regra de destino: $nome', async ({ mesmoDia, diaRestricao, elegivel }) => {
      jest.useFakeTimers().setSystemTime(new Date('2027-01-01T00:00:00Z'));
      const escalaId = new Types.ObjectId();
      const setorId = new Types.ObjectId();
      const profissionais = [0, 1].map(() => ({
        _id: new Types.ObjectId(), usuarioId: new Types.ObjectId(), formacao: Formacao.ENFERMEIRO,
        setorId, subsetorId: null, status: StatusProfissional.ATIVO, tipoVinculo: TipoVinculo.CLT,
      }));
      const plantoes = [5, mesmoDia ? 5 : 20].map((dia) => ({
        _id: new Types.ObjectId(), escalaId, setorId, data: new Date(Date.UTC(2027, 0, dia)),
        horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR,
      }));
      const vinculos = plantoes.map((plantao, i) => ({
        _id: new Types.ObjectId(), plantaoId: plantao._id, profissionalId: profissionais[i]._id,
        funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: 'regular',
      }));
      const escala = { _id: escalaId, mes: 1, ano: 2027, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1 };
      const restricoes = diaRestricao ? [{
        profissionalId: profissionais[1]._id, tipo: TipoRestricao.INDISPONIVEL,
        inicio: new Date(Date.UTC(2027, 0, diaRestricao)), fim: new Date(Date.UTC(2027, 0, diaRestricao, 23, 59, 59)), turno: 'diurno',
      }] : [];
      const modelos = {
        profissionais: collection(profissionais), usuarios: collection(profissionais.map((p) => ({ _id: p.usuarioId, nome: 'Profissional' }))),
        escalas: collection([escala]), versoes: collection([{ escalaId, numero: 1, snapshot: { plantoes, profissionaisRelacionados: vinculos } }]),
        plantoes: collection(plantoes), vinculos: collection(vinculos), setores: collection([{ _id: setorId, nome: 'Setor', plantao24h: { enfermeiros: 0, tecnicos: 0 } }]),
        restricoes: collection(restricoes), configuracoes: collection([{ chave: '2027-01', limiteTrocas: 5, maxExtras: 5, limitePlantoes: 20, maxExtrasConcursado: 5, maxExtrasClt: 5, cargas: { clt_31: { plantoes24h: 10, plantoes12h: 20 } } }]),
      };
      const regras = new TrocasService(
        {} as never, collection([]) as never, {} as never, {} as never, {} as never, modelos.versoes as never,
        modelos.vinculos as never, modelos.plantoes as never, modelos.escalas as never, modelos.profissionais as never,
        modelos.usuarios as never, modelos.setores as never, modelos.restricoes as never, {} as never, modelos.configuracoes as never, {} as never, collection([]) as never, collection([]) as never,
      );
      const busca = new MinhasTrocasService(
        {} as never, modelos.profissionais as never, modelos.usuarios as never, {} as never, modelos.escalas as never,
        modelos.versoes as never, modelos.plantoes as never, modelos.vinculos as never, {} as never, {} as never, {} as never,
        modelos.setores as never, regras,
      );
      const validarMemoria = jest.spyOn(regras, 'validarParEmMemoria');
      const resultado = await busca.candidatos({
        id: String(profissionais[0].usuarioId), profissionalId: String(profissionais[0]._id),
        perfil: Perfil.ENFERMEIRO, nome: '', email: '',
      }, String(vinculos[0]._id));
      const banco = await regras.validarPar(String(vinculos[0]._id), String(vinculos[1]._id), 1, 2027);
      if (elegivel) {
        expect(banco.impedimentos).toEqual([]);
        expect(resultado.itens).toEqual([expect.objectContaining({ vinculoId: String(vinculos[1]._id) })]);
      } else {
        expect(banco.impedimentos.length).toBeGreaterThan(0);
        expect(resultado.itens).toEqual([]);
        expect(validarMemoria).not.toHaveBeenCalled();
      }
    });
  });

  it('mantém equivalência por formação, setor fixo e subsetor em ambos os sentidos', async () => {
    const setorA = new Types.ObjectId();
    const setorB = new Types.ObjectId();
    const subA = new Types.ObjectId();
    const subB = new Types.ObjectId();
    type Id = Types.ObjectId | string | { _id: Types.ObjectId | string } | null | undefined;
    const casos: { nome: string; formacaoA: Formacao; formacaoB: Formacao; setorA: Id; setorB: Id; subA: Id; subB: Id; esperado: string | null }[] = [
      { nome: 'enfermeiros no mesmo setor', formacaoA: Formacao.ENFERMEIRO, formacaoB: Formacao.ENFERMEIRO, setorA, setorB: setorA, subA: null, subB: null, esperado: null },
      { nome: 'enfermeiros em setores diferentes', formacaoA: Formacao.ENFERMEIRO, formacaoB: Formacao.ENFERMEIRO, setorA, setorB, subA: null, subB: null, esperado: 'SETOR_DIFERENTE' },
      { nome: 'técnicos no mesmo subsetor', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA, subB: subA, esperado: null },
      { nome: 'técnicos em subsetores diferentes', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA, subB, esperado: 'SETOR_SUBSETOR_DIFERENTE' },
      { nome: 'técnicos em setores diferentes', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB, subA: null, subB: null, esperado: 'SETOR_SUBSETOR_DIFERENTE' },
      { nome: 'técnico com e sem subsetor', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA, subB: null, esperado: 'SETOR_SUBSETOR_DIFERENTE' },
      { nome: 'técnicos sem subsetor', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA: null, subB: null, esperado: null },
      { nome: 'IDs em formatos diferentes', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: String(setorA), subA, subB: String(subA), esperado: null },
      { nome: 'IDs populados', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: { _id: setorA }, subA, subB: { _id: subA }, esperado: null },
      { nome: 'subsetor vazio e ausente', formacaoA: Formacao.TECNICO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA: '', subB: undefined, esperado: null },
      { nome: 'enfermeiro e técnico', formacaoA: Formacao.ENFERMEIRO, formacaoB: Formacao.TECNICO, setorA, setorB: setorA, subA: null, subB: null, esperado: 'CATEGORIA_DIFERENTE' },
      { nome: 'técnico e enfermeiro', formacaoA: Formacao.TECNICO, formacaoB: Formacao.ENFERMEIRO, setorA, setorB: setorA, subA: null, subB: null, esperado: 'CATEGORIA_DIFERENTE' },
      { nome: 'sem setor fixo', formacaoA: Formacao.ENFERMEIRO, formacaoB: Formacao.ENFERMEIRO, setorA: null, setorB: null, subA: null, subB: null, esperado: 'SETOR_AUSENTE' },
    ];
    const divergencias: string[] = [];
    for (const caso of casos) {
      const escalaId = new Types.ObjectId();
      const profissionais = [caso.formacaoA, caso.formacaoB].map((formacao, i) => ({
        _id: new Types.ObjectId(), usuarioId: new Types.ObjectId(), formacao,
        setorId: i === 0 ? caso.setorA : caso.setorB, subsetorId: i === 0 ? caso.subA : caso.subB,
        status: StatusProfissional.ATIVO, tipoVinculo: TipoVinculo.CLT,
      }));
      const plantoes = [5, 20].map((dia) => ({
        _id: new Types.ObjectId(), escalaId, setorId: setorA,
        data: new Date(Date.UTC(2027, 0, dia)), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR,
      }));
      const vinculos = plantoes.map((plantao, i) => ({
        _id: new Types.ObjectId(), plantaoId: plantao._id, profissionalId: profissionais[i]._id,
        funcao: profissionais[i].formacao, lideranca: false, origemCobertura: 'regular',
      }));
      const escala = { _id: escalaId, mes: 1, ano: 2027, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1 };
      const configuracao = { chave: '2027-01', limiteTrocas: 5, maxExtras: 10, limitePlantoes: 20, maxExtrasConcursado: 10, maxExtrasClt: 10, cargas: { clt_31: { plantoes24h: 10, plantoes12h: 20 } } };
      const setores = [setorA, setorB].map((_id) => ({ _id, nome: 'Setor', plantao24h: { enfermeiros: 0, tecnicos: 0 } }));
      const service = new TrocasService(
        {} as never, collection([]) as never, {} as never, {} as never, {} as never, {} as never,
        collection(vinculos) as never, collection(plantoes) as never, collection([escala]) as never,
        collection(profissionais) as never, collection(profissionais.map((p) => ({ _id: p.usuarioId, nome: 'Profissional' }))) as never,
        collection(setores) as never, collection([]) as never, {} as never, collection([configuracao]) as never, {} as never, collection([]) as never, collection([]) as never,
      );
      const contexto = await service.prepararContextoValidacaoCandidatos(String(escalaId));
      const chaveA = chaveCompatibilidade(profissionais[0]);
      const indexados = chaveA ? contexto.profissionaisPorCategoriaSetorSubsetor.get(chaveA) ?? [] : [];
      if (indexados.some((p) => String(p._id) === String(profissionais[1]._id)) !== !caso.esperado) {
        divergencias.push(`${caso.nome}: índice incompatível com o resultado esperado`);
      }
      const banco = await service.validarPar(String(vinculos[0]._id), String(vinculos[1]._id), 1, 2027);
      const memoria = await service.validarParEmMemoria(String(vinculos[0]._id), String(vinculos[1]._id), contexto);
      const relevantes = ['SETOR_AUSENTE', 'SETOR_DIFERENTE', 'SETOR_SUBSETOR_DIFERENTE', 'CATEGORIA_DIFERENTE'];
      const noBanco = banco.impedimentos.filter((item) => relevantes.includes(item.codigo)).map((item) => item.codigo);
      const naMemoria = memoria.impedimentos.filter((item) => relevantes.includes(item.codigo)).map((item) => item.codigo);
      const esperado = caso.esperado ? [caso.esperado] : [];
      if (JSON.stringify(noBanco) !== JSON.stringify(esperado) || JSON.stringify(naMemoria) !== JSON.stringify(esperado)) {
        divergencias.push(`${caso.nome}: esperado ${esperado}, banco ${noBanco}, memória ${naMemoria}`);
      }
      if (!caso.esperado && (banco.impedimentos.length || memoria.impedimentos.length)) {
        divergencias.push(`${caso.nome}: impedimentos inesperados: ${JSON.stringify({ banco: banco.impedimentos, memoria: memoria.impedimentos })}`);
      }
    }
    expect(divergencias).toEqual([]);
  });

  it('aprova Ana Beatriz Lima ↔ Igor Vasconcelos Assis em Emergência nos dias 18 e 19/12/2026', async () => {
    const escalaId = new Types.ObjectId();
    const setorId = new Types.ObjectId();
    const anaId = new Types.ObjectId();
    const igorId = new Types.ObjectId();
    const vaId = new Types.ObjectId();
    const vbId = new Types.ObjectId();
    const paId = new Types.ObjectId();
    const pbId = new Types.ObjectId();

    const timestamps = { createdAt: new Date(), updatedAt: new Date() };
    const ana = { _id: anaId, usuarioId: new Types.ObjectId(), coren: 'CE-10001', formacao: Formacao.ENFERMEIRO, tipoVinculo: TipoVinculo.CONCURSADO, status: StatusProfissional.ATIVO, setorId, subsetorId: null, sincronizaAgenda: false, desativadoEm: null, ...timestamps };
    const igor = { _id: igorId, usuarioId: new Types.ObjectId(), coren: 'CE-EXTRA-IGOR', formacao: Formacao.ENFERMEIRO, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId, subsetorId: null, sincronizaAgenda: false, desativadoEm: null, ...timestamps };
    const plantaoAna = { _id: paId, escalaId, setorId, data: new Date('2026-12-18T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR, ...timestamps };
    const plantaoIgor = { _id: pbId, escalaId, setorId, data: new Date('2026-12-19T00:00:00Z'), horarioInicio: '19:00', horarioFim: '07:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR, ...timestamps };
    const vinculoAna = { _id: vaId, plantaoId: paId, profissionalId: anaId, funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: OrigemCobertura.REGULAR, ...timestamps };
    const vinculoIgor = { _id: vbId, plantaoId: pbId, profissionalId: igorId, funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: OrigemCobertura.REGULAR, ...timestamps };
    const setor = { _id: setorId, nome: 'Emergência', ativo: true, possuiSubsetores: false, plantao24h: { enfermeiros: 1, tecnicos: 0 }, ...timestamps };

    const contexto: ContextoValidacaoCandidatos = {
      escala: { _id: escalaId, mes: 12, ano: 2026, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1, administradorId: new Types.ObjectId(), dataCriacao: timestamps.createdAt, ...timestamps },
      configuracao: {
        periodo: '2026-12', limiteTrocas: 3, maxExtras: 4, limitePlantoes: 12,
        maxExtrasConcursado: 4, maxExtrasClt: 4,
        cargas: { concursado_31: { plantoes24h: 6, plantoes12h: 1 }, clt_31: { plantoes24h: 5, plantoes12h: 2 } },
      },
      profissionaisPorId: new Map([[String(anaId), ana], [String(igorId), igor]]),
      profissionaisPorCategoria: new Map([[Formacao.ENFERMEIRO, [ana, igor]]]),
      profissionaisPorCategoriaSetorSubsetor: new Map(),
      setoresPorId: new Map([[String(setorId), setor]]),
      restricoesPorProfissional: new Map(),
      plantoesPorProfissional: new Map([
        [String(anaId), [{ vinculo: vinculoAna, plantao: plantaoAna }]],
        [String(igorId), [{ vinculo: vinculoIgor, plantao: plantaoIgor }]],
      ]),
      plantoesPorDataTurno: new Map(),
      vinculosComExtraProgramado: new Set(),
      extrasPorProfissional: new Map(),
      vinculosPorId: new Map([[String(vaId), vinculoAna], [String(vbId), vinculoIgor]]),
      plantaoPorId: new Map([[String(paId), plantaoAna], [String(pbId), plantaoIgor]]),
      cargaMensalPorProfissional: new Map([
        [String(anaId), { horas: 12, regulares24h: 0, regulares12h: 1, extras: 0, total: 1 }],
        [String(igorId), { horas: 12, regulares24h: 0, regulares12h: 1, extras: 0, total: 1 }],
      ]),
      coberturaPorSetorDataTurnoFuncao: new Map([
        [`${setorId}|2026-12-18|diurno|enfermeiro`, 1],
        [`${setorId}|2026-12-19|noturno|enfermeiro`, 1],
      ]),
      nomePorProfissionalId: new Map([[String(anaId), 'Ana'], [String(igorId), 'Igor']]),
    };

    const hoje = new Date(Date.UTC(2026, 10, 21));
    const inicioJanela = hoje.getTime();
    const fimJanela = hoje.getTime() + 60 * 24 * 60 * 60 * 1000;
    const divergencias: string[] = [];

    if (igor.formacao !== ana.formacao) divergencias.push('Igor removido por: categoria');
    const inicioIgor = plantaoIgor.data.getTime();
    if (inicioIgor < inicioJanela || inicioIgor > fimJanela) divergencias.push('Igor removido por: janela de datas');
    if (contexto.restricoesPorProfissional.get(String(igorId))?.length) divergencias.push('Igor removido por: turno');
    const ocupadoAnaDiaIgor = contexto.plantoesPorProfissional.get(String(anaId))
      ?.some((item) => item.plantao.data.toISOString().slice(0, 10) === plantaoIgor.data.toISOString().slice(0, 10));
    const ocupadoIgorDiaAna = contexto.plantoesPorProfissional.get(String(igorId))
      ?.some((item) => item.plantao.data.toISOString().slice(0, 10) === plantaoAna.data.toISOString().slice(0, 10));
    if (ocupadoAnaDiaIgor || ocupadoIgorDiaAna) divergencias.push('Igor removido por: não escalado no dia');

    const novoServico = new TrocasService(
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, collection([]) as never,
    );
    const validacao = await novoServico.validarParEmMemoria(String(vaId), String(vbId), contexto);
    if (validacao.impedimentos.length) divergencias.push(`Igor removido por: validação in-memory (${validacao.impedimentos.map((item) => item.mensagem).join('; ')})`);

    console.log('[troca-filtro] Ana Beatriz Lima | plantão 18/12/2026 | Emergência', {
      categoria: divergencias.some((item) => item.includes('categoria')) ? 0 : 1,
      setor: divergencias.some((item) => item.includes('setor')) ? 0 : 1,
      janela: divergencias.some((item) => item.includes('janela')) ? 0 : 1,
      turno: divergencias.some((item) => item.includes('turno')) ? 0 : 1,
      naoEscaladoNoDia: divergencias.some((item) => item.includes('não escalado')) ? 0 : 1,
      validacaoInMemory: validacao.impedimentos.length === 0 ? 1 : 0,
      inicioJanelaUTC: inicioJanela,
      fimJanelaUTC: fimJanela,
    });

    expect(divergencias).toEqual([]);
  });

  it('bloqueia combinações incompatíveis e preserva descanso/restrição em troca entre setores', async () => {
    const escalaId = new Types.ObjectId();
    const setorA = new Types.ObjectId();
    const setorB = new Types.ObjectId();

    const criarContexto = (
      formacaoA: Formacao,
      formacaoB: Formacao,
      liderancaB = false,
      restricoesA: Restricao[] = [],
      horarioA = '07:00',
      horarioB = '07:00',
    ) => {
      const profAId = new Types.ObjectId();
      const profBId = new Types.ObjectId();
      const vinculoAId = new Types.ObjectId();
      const vinculoBId = new Types.ObjectId();
      const plantaoAId = new Types.ObjectId();
      const plantaoBId = new Types.ObjectId();
      const timestamps = { createdAt: new Date(), updatedAt: new Date() };
      const profA = { _id: profAId, usuarioId: new Types.ObjectId(), coren: 'CE-A', formacao: formacaoA, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId: setorA, subsetorId: null, sincronizaAgenda: false, desativadoEm: null, ...timestamps };
      const profB = { _id: profBId, usuarioId: new Types.ObjectId(), coren: 'CE-B', formacao: formacaoB, tipoVinculo: TipoVinculo.CLT, status: StatusProfissional.ATIVO, setorId: setorA, subsetorId: null, sincronizaAgenda: false, desativadoEm: null, ...timestamps };
      const vinculoA = { _id: vinculoAId, plantaoId: plantaoAId, profissionalId: profAId, funcao: formacaoA, lideranca: false, origemCobertura: OrigemCobertura.REGULAR, ...timestamps };
      const vinculoB = { _id: vinculoBId, plantaoId: plantaoBId, profissionalId: profBId, funcao: formacaoB, lideranca: liderancaB, origemCobertura: OrigemCobertura.REGULAR, ...timestamps };
      const plantaoA = { _id: plantaoAId, escalaId, setorId: setorA, data: new Date('2026-12-18T00:00:00Z'), horarioInicio: horarioA, horarioFim: horarioA === '19:00' ? '07:00' : '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR, ...timestamps };
      const plantaoB = { _id: plantaoBId, escalaId, setorId: setorB, data: new Date('2026-12-19T00:00:00Z'), horarioInicio: horarioB, horarioFim: horarioB === '19:00' ? '07:00' : '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR, ...timestamps };
      return {
        profAId, profBId, vinculoAId, vinculoBId, plantaoA, plantaoB,
        contexto: {
          escala: { _id: escalaId, mes: 12, ano: 2026, status: StatusEscala.PUBLICADA, revisao: 1, versaoPublicada: 1, administradorId: new Types.ObjectId(), dataCriacao: timestamps.createdAt, ...timestamps },
          configuracao: { periodo: '2026-12', limiteTrocas: 3, maxExtras: 4, limitePlantoes: 12, maxExtrasConcursado: 4, maxExtrasClt: 4, cargas: { clt_31: { plantoes24h: 5, plantoes12h: 2 } } },
          profissionaisPorId: new Map([[String(profAId), profA], [String(profBId), profB]]),
          profissionaisPorCategoria: new Map([[formacaoA, [profA]], [formacaoB, [profB]]]),
          profissionaisPorCategoriaSetorSubsetor: new Map(),
          setoresPorId: new Map([
            [String(setorA), { _id: setorA, nome: 'A', ativo: true, possuiSubsetores: false, plantao24h: { enfermeiros: 0, tecnicos: 0 }, ...timestamps }],
            [String(setorB), { _id: setorB, nome: 'B', ativo: true, possuiSubsetores: false, plantao24h: { enfermeiros: 0, tecnicos: 0 }, ...timestamps }],
          ]),
          restricoesPorProfissional: new Map([[String(profAId), restricoesA]]),
          plantoesPorProfissional: new Map([
            [String(profAId), [{ vinculo: vinculoA, plantao: plantaoA }]],
            [String(profBId), [{ vinculo: vinculoB, plantao: plantaoB }]],
          ]),
          plantoesPorDataTurno: new Map(),
          vinculosComExtraProgramado: new Set(),
          extrasPorProfissional: new Map(),
          vinculosPorId: new Map([[String(vinculoAId), vinculoA], [String(vinculoBId), vinculoB]]),
          plantaoPorId: new Map([[String(plantaoAId), plantaoA], [String(plantaoBId), plantaoB]]),
          cargaMensalPorProfissional: new Map([
            [String(profAId), { horas: 12, regulares24h: 0, regulares12h: 1, extras: 0, total: 1 }],
            [String(profBId), { horas: 12, regulares24h: 0, regulares12h: 1, extras: 0, total: 1 }],
          ]),
          coberturaPorSetorDataTurnoFuncao: new Map(),
          nomePorProfissionalId: new Map([[String(profAId), 'Profissional A'], [String(profBId), 'Profissional B']]),
        } satisfies ContextoValidacaoCandidatos,
      };
    };

    const service = new TrocasService(
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, collection([]) as never,
    );

    const misto = criarContexto(Formacao.ENFERMEIRO, Formacao.TECNICO);
    expect((await service.validarParEmMemoria(String(misto.vinculoAId), String(misto.vinculoBId), misto.contexto)).impedimentos.length).toBeGreaterThan(0);

    const lideranca = criarContexto(Formacao.TECNICO, Formacao.TECNICO, true);
    expect((await service.validarParEmMemoria(String(lideranca.vinculoAId), String(lideranca.vinculoBId), lideranca.contexto)).impedimentos.map((item) => item.mensagem).join(' ')).toMatch(/liderança|Enfermeiro-chefe/);

    const descanso = criarContexto(Formacao.ENFERMEIRO, Formacao.ENFERMEIRO, false, [], '19:00', '07:00');
    const extraPlantaoId = new Types.ObjectId();
    const extraVinculoId = new Types.ObjectId();
    const timestamps = { createdAt: new Date(), updatedAt: new Date() };
    const extraPlantao = { _id: extraPlantaoId, escalaId: escalaId, setorId: setorA, data: new Date('2026-12-20T00:00:00Z'), horarioInicio: '07:00', horarioFim: '19:00', duracaoHoras: 12, tipo: TipoPlantao.REGULAR, ...timestamps };
    const extraVinculo = { _id: extraVinculoId, plantaoId: extraPlantaoId, profissionalId: descanso.profAId, funcao: Formacao.ENFERMEIRO, lideranca: false, origemCobertura: OrigemCobertura.REGULAR, ...timestamps };
    descanso.contexto.plantoesPorProfissional.get(String(descanso.profAId))!.push({ vinculo: extraVinculo, plantao: extraPlantao });
    descanso.contexto.vinculosPorId.set(String(extraVinculoId), extraVinculo);
    descanso.contexto.plantaoPorId.set(String(extraPlantaoId), extraPlantao);
    expect((await service.validarParEmMemoria(String(descanso.vinculoAId), String(descanso.vinculoBId), descanso.contexto)).impedimentos.map((item) => item.mensagem).join(' ')).toMatch(/intervalo insuficiente|descanso/i);

    const restricao = criarContexto(Formacao.ENFERMEIRO, Formacao.ENFERMEIRO, false, [{
      profissionalId: new Types.ObjectId(),
      tipo: TipoRestricao.INDISPONIVEL,
      inicio: new Date('2026-12-19T00:00:00Z'),
      fim: new Date('2026-12-19T23:59:59Z'),
      turno: 'noturno',
      ...timestamps,
    }], '07:00', '19:00');
    restricao.contexto.restricoesPorProfissional.get(String(restricao.profAId))![0].profissionalId = restricao.profAId;
    expect((await service.validarParEmMemoria(String(restricao.vinculoAId), String(restricao.vinculoBId), restricao.contexto)).impedimentos.map((item) => item.mensagem).join(' ')).toMatch(/turno|indisponível/i);
  });
});

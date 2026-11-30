import { chaveCarga } from '../configuracoes/configuracao.schema';
import { Formacao, StatusProfissional, TipoVinculo } from '../profissionais/profissionais.enums';
import {
  type ConfiguracaoVigente,
  type PlantaoAnterior,
  type ProfissionalEntrada,
  type RestricaoEntrada,
  type TurnoEscalaTipo,
  calcularBloqueiosDoProfissional,
  diasDoMes,
} from './montar-problema';
import { TipoPlantao } from './schemas';
import { utcDate } from '../common/utils/date';
import type { Types } from 'mongoose';

export function mapearSetoresCobertura(
  setores: { _id: Types.ObjectId; nome: string; plantao24h: { enfermeiros: number; tecnicos: number } }[],
  subsetores: { _id: Types.ObjectId; setorId: Types.ObjectId; nome: string; plantao24h: { tecnicos: number } }[],
) {
  return setores.map((setor) => ({
    id: String(setor._id),
    nome: setor.nome,
    plantao24h: setor.plantao24h,
    subsetores: subsetores.filter((subsetor) => String(subsetor.setorId) === String(setor._id))
      .map((subsetor) => ({ id: String(subsetor._id), nome: subsetor.nome, tecnicos: subsetor.plantao24h.tecnicos })),
  }));
}

export interface AlocacaoPlantaoValidacao {
  profissional: ProfissionalEntrada;
  funcao: Formacao;
  data: Date;
  horarioInicio: string;
  duracaoHoras: number;
  tipo: TipoPlantao;
  /** Alocação originada de um extra programado (que não exige descanso, apenas ausência de sobreposição). */
  extraProgramado?: boolean;
  emergencia?: boolean;
}

/** Um vínculo de extra programado conta como extra mesmo quando substitui alguém em um plantão regular. */
export function origemDaAlocacao(
  vinculo: { extraProgramadoId?: unknown; emergencia?: boolean },
  tipoDoPlantao: TipoPlantao,
) {
  const extraProgramado = Boolean(vinculo.extraProgramadoId);
  return { tipo: extraProgramado ? TipoPlantao.EXTRA : tipoDoPlantao, extraProgramado, emergencia: vinculo.emergencia === true };
}

export interface PendenciaCobertura {
  setorId: string;
  setor: string;
  subsetorId?: string;
  subsetor?: string;
  data: string;
  turno: '24h' | 'diurno' | 'noturno';
  funcao: 'enfermeiros' | 'tecnicos';
  necessario: number;
  alocado: number;
  faltam: number;
  motivo: string;
}

export interface ResumoCobertura {
  posicoesExigidas: number;
  posicoesPreenchidas: number;
  percentual: number | null;
}

// Limite de extras por profissional em cada mês (não acumula entre meses).
export function limiteExtrasMensal(
  vinculo: TipoVinculo,
  configuracao: { maxExtras: number; maxExtrasConcursado: number; maxExtrasClt: number },
): number {
  if (vinculo === TipoVinculo.CONCURSADO && configuracao.maxExtrasConcursado > 0) return configuracao.maxExtrasConcursado;
  if (vinculo === TipoVinculo.CLT && configuracao.maxExtrasClt > 0) return configuracao.maxExtrasClt;
  return configuracao.maxExtras;
}

export function validarAlocacoesPlantao(input: {
  ano: number;
  mes: number;
  configuracao: ConfiguracaoVigente;
  restricoes: RestricaoEntrada[];
  anteriores: PlantaoAnterior[];
  existentes: AlocacaoPlantaoValidacao[];
  candidatas: AlocacaoPlantaoValidacao[];
  /** Quando informado, apenas estes profissionais geram erros (os demais só compõem a agenda). */
  foco?: ReadonlySet<string>;
  /** Validação e publicação: não bloqueia conflitos já confirmados como emergência. */
  aceitarEmergencias?: boolean;
}): string[] {
  const erros: string[] = [];
  const candidatasPorProfissional = new Map<string, AlocacaoPlantaoValidacao[]>();
  for (const alocacao of input.candidatas) {
    const profissional = alocacao.profissional;
    if (input.foco && !input.foco.has(profissional.id)) continue;
    if (profissional.status !== StatusProfissional.ATIVO) {
      erros.push(`${profissional.nome} não está ativo.`);
    }
    if (alocacao.funcao !== profissional.formacao) {
      erros.push(`${profissional.nome} não possui a formação exigida (${alocacao.funcao}).`);
    }
    const restricoes = input.restricoes.filter((item) => item.profissionalId === profissional.id);
    const bloqueios = calcularBloqueiosDoProfissional(restricoes, input.ano, input.mes);
    const diaAlocacao = alocacao.data.getUTCDate();
    if (bloqueios.diasBloqueados.includes(diaAlocacao)) {
      erros.push(`${profissional.nome} está indisponível na data selecionada.`);
    } else {
      const turnosAlocacao: TurnoEscalaTipo[] =
        alocacao.duracaoHoras >= 24
          ? ['diurno', 'noturno']
          : alocacao.horarioInicio === '07:00'
            ? ['diurno']
            : ['noturno'];
      for (const t of turnosAlocacao) {
        if (bloqueios.turnosBloqueados.some((tb) => tb.dia === diaAlocacao && tb.turno === t)) {
          erros.push(`${profissional.nome} está indisponível no turno ${t} na data selecionada.`);
        }
      }
    }
    candidatasPorProfissional.set(profissional.id, [...(candidatasPorProfissional.get(profissional.id) ?? []), alocacao]);
  }

  for (const [profissionalId, candidatas] of candidatasPorProfissional) {
    const profissional = candidatas[0].profissional;
    const agenda = [
      ...input.anteriores
        .filter((item) => item.profissionalId === profissionalId)
        .map((item) => ({
          data: item.data,
          horarioInicio: item.horarioInicio,
          duracaoHoras: item.duracaoHoras,
          tipo: TipoPlantao.REGULAR,
          extraProgramado: item.extraProgramado,
          emergencia: item.emergencia,
        })),
      ...input.existentes
        .filter((item) => item.profissional.id === profissionalId)
        .map((item) => item),
      ...candidatas,
    ].sort((a, b) => inicioEmMs(a.data, a.horarioInicio) - inicioEmMs(b.data, b.horarioInicio));

    for (let index = 0; index < agenda.length - 1; index++) {
      const anterior = agenda[index];
      const seguinte = agenda[index + 1];
      if (parDiurnoNoturnoPermitido(anterior, seguinte)) continue;
      const inicioProximo = inicioEmMs(seguinte.data, seguinte.horarioInicio);
      const fimAnterior = inicioEmMs(anterior.data, anterior.horarioInicio) + anterior.duracaoHoras * MS_HORA;
      const descansoObrigatorio = anterior.duracaoHoras >= 24 ? 72 : 36;
      if (input.aceitarEmergencias && (anterior.emergencia || seguinte.emergencia)) continue;
      if (inicioProximo >= fimAnterior && (anterior.extraProgramado || seguinte.extraProgramado)) continue;
      if (inicioProximo < fimAnterior + descansoObrigatorio * MS_HORA) {
        erros.push(`${profissional.nome} não respeita o descanso obrigatório ou possui plantões sobrepostos.`);
        break;
      }
    }

    const mesAtual = [
      ...input.existentes.filter((item) => item.profissional.id === profissionalId),
      ...candidatas,
    ];
    const naCarga = mesAtual.filter((item) => item.tipo === TipoPlantao.REGULAR && !(input.aceitarEmergencias && item.emergencia));
    const regulares24h = naCarga.filter((item) => item.duracaoHoras === 24).length;
    const regulares12h = naCarga.filter((item) => item.duracaoHoras === 12).length;
    const extras = mesAtual.filter((item) => item.tipo === TipoPlantao.EXTRA).length;
    const carga = input.configuracao.cargas[chaveCarga(profissional.tipoVinculo, diasDoMes(input.ano, input.mes))];
    if (regulares24h > (carga?.plantoes24h ?? 0) || regulares12h > (carga?.plantoes12h ?? 0)) {
      erros.push(`${profissional.nome} excede a carga regular configurada.`);
    }
    const maxExtras = limiteExtrasMensal(profissional.tipoVinculo, input.configuracao);
    if (extras > maxExtras) erros.push(`${profissional.nome} excede o limite de plantões extras.`);
    const total = mesAtual.length;
    if (input.configuracao.limitePlantoes > 0 && total > input.configuracao.limitePlantoes) {
      erros.push(`${profissional.nome} excede o limite total de plantões do período.`);
    }
    if (profissional.tipoVinculo === TipoVinculo.RPA && mesAtual.some((item) => item.tipo !== TipoPlantao.EXTRA)) {
      erros.push(`${profissional.nome} possui vínculo RPA e deve ser escalado somente em plantões extras.`);
    }
  }
  return [...new Set(erros)];
}

export function calcularPendenciasCobertura(input: {
  ano: number;
  mes: number;
  setores: {
    id: string;
    nome: string;
    plantao24h: { enfermeiros: number; tecnicos: number };
    subsetores?: { id: string; nome: string; tecnicos: number }[];
  }[];
  alocacoes: (AlocacaoPlantaoValidacao & { setorId: string })[];
}): PendenciaCobertura[] {
  const setorPorId = new Map(input.setores.map((setor) => [setor.id, setor]));
  const contagem = new Map<string, number>();
  for (const alocacao of input.alocacoes) {
    const funcao = alocacao.funcao === Formacao.ENFERMEIRO ? 'enfermeiros' : 'tecnicos';
    const setor = setorPorId.get(alocacao.setorId);
    const subsetorId = funcao === 'tecnicos' && setor?.subsetores?.length
      ? alocacao.profissional.subsetorId
      : undefined;
    if (funcao === 'tecnicos' && setor?.subsetores?.length && !setor.subsetores.some((item) => item.id === subsetorId)) continue;
    const turnos: ('diurno' | 'noturno')[] = alocacao.duracaoHoras >= 24
      ? ['diurno', 'noturno']
      : [alocacao.horarioInicio === '07:00' ? 'diurno' : 'noturno'];
    for (const turno of turnos) {
      const chave = `${alocacao.setorId}|${subsetorId ?? ''}|${alocacao.data.toISOString().slice(0, 10)}|${turno}|${funcao}`;
      contagem.set(chave, (contagem.get(chave) ?? 0) + 1);
    }
  }

  const pendencias: PendenciaCobertura[] = [];
  for (const setor of input.setores) {
    for (let dia = 1; dia <= diasDoMes(input.ano, input.mes); dia++) {
      const data = utcDate(input.ano, input.mes - 1, dia).toISOString().slice(0, 10);
      const alvos = [
        { funcao: 'enfermeiros' as const, necessario: setor.plantao24h.enfermeiros, subsetor: undefined },
        ...(setor.subsetores?.length
          ? setor.subsetores.map((subsetor) => ({ funcao: 'tecnicos' as const, necessario: subsetor.tecnicos, subsetor }))
          : [{ funcao: 'tecnicos' as const, necessario: setor.plantao24h.tecnicos, subsetor: undefined }]),
      ];
      for (const alvo of alvos) {
        const { funcao, necessario, subsetor } = alvo;
        for (const turno of ['diurno', 'noturno'] as const) {
          const alocado = contagem.get(`${setor.id}|${subsetor?.id ?? ''}|${data}|${turno}|${funcao}`) ?? 0;
          if (necessario > alocado) {
            pendencias.push({
              setorId: setor.id,
              setor: setor.nome,
              ...(subsetor ? { subsetorId: subsetor.id, subsetor: subsetor.nome } : {}),
              data,
              turno,
              funcao,
              necessario,
              alocado,
              faltam: necessario - alocado,
              motivo: 'Quantitativo mínimo não atingido sem violar as restrições obrigatórias.',
            });
          }
        }
      }
    }
  }
  return pendencias;
}

export function resumirCobertura(input: {
  ano: number;
  mes: number;
  setores: {
    plantao24h: { enfermeiros: number; tecnicos: number };
    subsetores?: { tecnicos: number }[];
  }[];
  pendencias: PendenciaCobertura[];
}): ResumoCobertura {
  const posicoesExigidas = input.setores.reduce(
    (total, setor) =>
      total +
      diasDoMes(input.ano, input.mes) * 2 *
        (setor.plantao24h.enfermeiros +
          (setor.subsetores?.length
            ? setor.subsetores.reduce((subtotal, subsetor) => subtotal + subsetor.tecnicos, 0)
            : setor.plantao24h.tecnicos)),
    0,
  );
  const vagas = input.pendencias.reduce((total, item) => total + item.faltam, 0);
  const posicoesPreenchidas = Math.max(0, posicoesExigidas - vagas);
  return {
    posicoesExigidas,
    posicoesPreenchidas,
    percentual: posicoesExigidas === 0 ? null : Math.min(100, Math.floor((100 * posicoesPreenchidas) / posicoesExigidas)),
  };
}

const MS_HORA = 3_600_000;

function inicioEmMs(data: Date, horario: string): number {
  const [hora, minuto] = horario.split(':').map(Number);
  return utcDate(data.getUTCFullYear(), data.getUTCMonth(), data.getUTCDate(), hora, minuto).getTime();
}

export function parDiurnoNoturnoPermitido(
  anterior: Pick<AlocacaoPlantaoValidacao, 'data' | 'horarioInicio' | 'duracaoHoras'>,
  seguinte: Pick<AlocacaoPlantaoValidacao, 'data' | 'horarioInicio' | 'duracaoHoras'>,
): boolean {
  const mesmaData = anterior.data.getTime() === seguinte.data.getTime();
  return mesmaData && anterior.duracaoHoras === 12 && anterior.horarioInicio === '07:00' && seguinte.horarioInicio === '19:00' && seguinte.duracaoHoras === 12;
}

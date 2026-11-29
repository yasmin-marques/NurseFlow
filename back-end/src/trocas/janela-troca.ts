import { inicioPlantaoFortaleza } from '../common/utils/date';

type HorarioPlantao = { data: Date; horarioInicio: string };

const diaEmMs = 24 * 60 * 60 * 1000;

export function plantaoFuturo(plantao: HorarioPlantao, agora: Date): boolean {
  return inicioPlantaoFortaleza(plantao.data, plantao.horarioInicio).getTime() > agora.getTime();
}

export function candidatoNaJanela(plantao: HorarioPlantao, agora: Date): boolean {
  const minimoBruto = Number(process.env.TROCA_JANELA_MIN_DIAS ?? 0);
  const maximoBruto = Number(process.env.TROCA_JANELA_MAX_DIAS ?? 60);
  const minimo = Number.isFinite(minimoBruto) && minimoBruto >= 0 ? minimoBruto : 0;
  const maximo = Number.isFinite(maximoBruto) ? maximoBruto : 60;
  const inicio = inicioPlantaoFortaleza(plantao.data, plantao.horarioInicio).getTime();
  return inicio > agora.getTime()
    && inicio >= agora.getTime() + minimo * diaEmMs
    && inicio <= agora.getTime() + maximo * diaEmMs;
}

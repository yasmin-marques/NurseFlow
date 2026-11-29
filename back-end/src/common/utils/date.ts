export function utcDate(
  year: number,
  month: number,
  day = 1,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date;
}

const OFFSET_FORTALEZA_MS = 3 * 3_600_000;

export function inicioPlantaoFortaleza(data: Date, horario: string): Date {
  const dia = new Date(data);
  const [hora, minuto] = horario.split(':').map(Number);
  return new Date(utcDate(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate(), hora, minuto).getTime() + OFFSET_FORTALEZA_MS);
}

export function periodoFortaleza(instante: Date): { ano: number; mes: number } {
  const local = new Date(instante.getTime() - OFFSET_FORTALEZA_MS);
  return { ano: local.getUTCFullYear(), mes: local.getUTCMonth() + 1 };
}

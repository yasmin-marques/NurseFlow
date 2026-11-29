/**
 * Profissionais com setor fixo só podem ser escalados nele. RPA não possui setor fixo
 * e pode ser alocado no setor do plantão.
 */
export interface AlocacaoSetor {
  profissionalId: string;
  /** Nome para a mensagem de erro (opcional). */
  profissional?: string;
  /** Setor da vaga/plantão/escala. */
  setorId: string;
  tipoVinculo?: string;
}

export interface SetorFixoProfissional {
  setorId?: string | null;
}

/** Erros (vazio = ok) para alocações que violam o setor fixo do profissional. */
export function errosSetorFixo(
  alocacoes: AlocacaoSetor[],
  setorDoProfissional: ReadonlyMap<string, string | null | undefined>,
  nomesSetor?: ReadonlyMap<string, string>,
): string[] {
  const erros = new Set<string>();
  const rotulo = (id: string) => nomesSetor?.get(id) ?? id;
  for (const alocacao of alocacoes) {
    if (alocacao.tipoVinculo === 'rpa') continue;
    const nome = alocacao.profissional ?? alocacao.profissionalId;
    const fixo = setorDoProfissional.get(alocacao.profissionalId);
    if (!fixo) {
      erros.add(`${nome} não possui setor fixo cadastrado e não pode ser escalado.`);
    } else if (fixo !== alocacao.setorId) {
      erros.add(
        `${nome} pertence ao setor ${rotulo(fixo)} e não pode ser escalado no setor ${rotulo(alocacao.setorId)}.`,
      );
    }
  }
  return [...erros];
}

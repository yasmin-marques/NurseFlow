import { Formacao } from '../profissionais/profissionais.enums';
import { Types } from 'mongoose';

type Id = Types.ObjectId | string | { _id: Types.ObjectId | string } | null | undefined;
type VinculoFixo = { formacao: Formacao; setorId?: Id; subsetorId?: Id };

function normalizarId(id: Id): string {
  if (id == null || id === '') return '';
  if (typeof id === 'string' || id instanceof Types.ObjectId) return String(id);
  return String(id._id);
}

export function chaveCompatibilidade(profissional: VinculoFixo): string | null {
  const setor = normalizarId(profissional.setorId);
  if (!setor) return null;
  const subsetor = profissional.formacao === Formacao.TECNICO ? normalizarId(profissional.subsetorId) : '';
  return `${profissional.formacao}|${setor}|${subsetor}`;
}

export function impedimentoCompatibilidade(a: VinculoFixo, b: VinculoFixo): { codigo: string; mensagem: string } | null {
  if (a.formacao !== b.formacao) {
    return { codigo: 'CATEGORIA_DIFERENTE', mensagem: 'Só é possível trocar com profissionais da mesma formação.' };
  }
  if (!normalizarId(a.setorId) || !normalizarId(b.setorId)) {
    return { codigo: 'SETOR_AUSENTE', mensagem: 'Os dois profissionais precisam ter setor fixo cadastrado.' };
  }
  if (chaveCompatibilidade(a) !== chaveCompatibilidade(b)) {
    return a.formacao === Formacao.TECNICO
      ? { codigo: 'SETOR_SUBSETOR_DIFERENTE', mensagem: 'Técnicos só trocam com quem está no mesmo setor e sub-setor.' }
      : { codigo: 'SETOR_DIFERENTE', mensagem: 'Só é possível trocar com profissionais do mesmo setor.' };
  }
  return null;
}

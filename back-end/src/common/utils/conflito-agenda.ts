import { ConflictException } from '@nestjs/common';
import { Types, type ClientSession, type Connection } from 'mongoose';

export async function protegerAgendas(connection: Connection, session: ClientSession, profissionais: Types.ObjectId[]): Promise<void> {
  const ids = [...new Set(profissionais.map(String))].sort();
  for (const id of ids) {
    const resultado = await connection.collection('profissionaisDaSaude').updateOne(
      { _id: new Types.ObjectId(id) },
      { $inc: { revisaoAgendaTrocas: 1 } },
      { session },
    );
    if (resultado.matchedCount !== 1) throw new ConflictException('O cadastro profissional mudou. Atualize e tente novamente.');
  }
}

export async function protegerConfiguracao(connection: Connection, session: ClientSession, ano: number, mes: number): Promise<void> {
  // A escrita posterior à leitura força retry se a configuração mudou durante a validação.
  const chave = `${String(ano).padStart(4, '0')}-${String(mes).padStart(2, '0')}`;
  const resultado = await connection.collection('configuracoes').updateOne(
    { chave }, { $inc: { revisaoTrocas: 1 } }, { session },
  );
  if (resultado.matchedCount !== 1) throw new ConflictException('A configuração do mês mudou. Atualize e tente novamente.');
}

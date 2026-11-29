import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { Profissional, ProfissionalSchema } from '../src/profissionais/schemas/profissional.schema';
import { Restricao, RestricaoSchema, TipoRestricao } from '../src/restricoes/restricao.schema';
import { RestricoesService } from '../src/restricoes/restricoes.service';

it('preserva criação, edição e exclusão de restrições em MongoDB standalone', async () => {
  const banco = await MongoMemoryServer.create();
  const conexao = await mongoose.createConnection(banco.getUri()).asPromise();
  try {
    const profissionais = conexao.model(Profissional.name, ProfissionalSchema);
    const restricoes = conexao.model(Restricao.name, RestricaoSchema);
    const profissionalId = new Types.ObjectId();
    await conexao.collection('profissionaisDaSaude').insertOne({ _id: profissionalId });
    const service = new RestricoesService(restricoes, profissionais);
    const criada = await service.criar(String(profissionalId), {
      tipo: TipoRestricao.INDISPONIVEL, inicio: '2027-01-05T00:00:00Z', fim: '2027-01-05T23:59:59Z',
    });
    const atualizada = await service.atualizar(String(profissionalId), String(criada._id), { observacao: 'Atualizada' });
    expect(atualizada.observacao).toBe('Atualizada');
    expect(await service.excluir(String(profissionalId), String(criada._id))).toEqual({ removida: true });
  } finally {
    await conexao.close();
    await banco.stop();
  }
});

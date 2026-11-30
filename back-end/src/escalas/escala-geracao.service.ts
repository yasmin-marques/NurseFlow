import { ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { type ClientSession, type Connection, Model, Types } from 'mongoose';
import type { UsuarioAutenticado } from '../common/auth/usuario-autenticado';
import { executarTransacao } from '../common/utils/mongo-transaction';
import { utcDate } from '../common/utils/date';
import type { AppConfig } from '../config/configuration';
import { ConfiguracoesService } from '../configuracoes/configuracoes.service';
import { Formacao } from '../profissionais/profissionais.enums';
import { Profissional } from '../profissionais/schemas/profissional.schema';
import { Restricao } from '../restricoes/restricao.schema';
import { ExtraOpcao, ExtraProgramado, ExtraProgramadoSituacao } from '../extras/extras.schema';
import { Setor } from '../setores/schemas/setor.schema';
import { Subsetor } from '../setores/schemas/subsetor.schema';
import { Administrador } from '../usuarios/schemas/administrador.schema';
import { Usuario } from '../usuarios/schemas/usuario.schema';
import type { GerarEscalaDto } from './dto/gerar-escala.dto';
import {
  type ConfiguracaoVigente,
  diasDoMes,
  montarProblema,
  type PlantaoAnterior,
  type ProfissionalEntrada,
  validarEntrada,
} from './montar-problema';
import { OtimizadorEscala, VERSAO_CONTRATO_OTIMIZADOR, type OpcaoPlantao, type ProblemaOtimizacao, type SolucaoOtimizacao } from './otimizador/otimizador';
import { calcularPendenciasCobertura, resumirCobertura } from './regras-plantao';
import {
  Escala,
  Plantao,
  PlantaoProfissional,
  OrigemCobertura,
  StatusEscala,
  TipoPlantao,
} from './schemas';
import { EscalaSnapshotService } from './escala-snapshot.service';
import { errosSetorFixo } from './setor-fixo';

const MS_DIA = 86_400_000;
const HORARIOS: Record<OpcaoPlantao, { inicio: string; fim: string; horas: number }> = {
  '24h': { inicio: '07:00', fim: '07:00', horas: 24 },
  '12d': { inicio: '07:00', fim: '19:00', horas: 12 },
  '12n': { inicio: '19:00', fim: '07:00', horas: 12 },
};
const rotuloPeriodo = (ano: number, mes: number) => `${String(mes).padStart(2, '0')}/${String(ano).padStart(4, '0')}`;
const isoDia = (data: Date) => data.toISOString().slice(0, 10);

interface GeracaoEmAndamento {
  controller: AbortController;
  estado: 'otimizando' | 'cancelando' | 'salvando';
}

@Injectable()
export class EscalaGeracaoService {
  private readonly logger = new Logger(EscalaGeracaoService.name);
  private readonly emAndamento = new Set<string>();
  private readonly geracoes = new Map<string, GeracaoEmAndamento>();

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Escala.name) private readonly escalas: Model<Escala>,
    @InjectModel(Plantao.name) private readonly plantoes: Model<Plantao>,
    @InjectModel(PlantaoProfissional.name) private readonly relacionados: Model<PlantaoProfissional>,
    @InjectModel(Profissional.name) private readonly profissionais: Model<Profissional>,
    @InjectModel(Usuario.name) private readonly usuarios: Model<Usuario>,
    @InjectModel(Administrador.name) private readonly administradores: Model<Administrador>,
    @InjectModel(Setor.name) private readonly setores: Model<Setor>,
    @InjectModel(Subsetor.name) private readonly subsetores: Model<Subsetor>,
    @InjectModel(Restricao.name) private readonly restricoes: Model<Restricao>,
    @InjectModel(ExtraProgramado.name) private readonly extrasProgramados: Model<ExtraProgramado>,
    private readonly configuracoes: ConfiguracoesService,
    private readonly otimizador: OtimizadorEscala,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly snapshots: EscalaSnapshotService,
  ) {}

  async gerar(dto: GerarEscalaDto, usuario: UsuarioAutenticado) {
    const periodo = `${dto.ano}-${dto.mes}`;
    if (this.emAndamento.has(periodo)) {
      throw new ConflictException(`Já existe uma geração em andamento para ${rotuloPeriodo(dto.ano, dto.mes)}.`);
    }
    const operacaoId = dto.operacaoId ?? randomUUID();
    if (this.geracoes.has(operacaoId)) {
      throw new ConflictException('Já existe uma geração em andamento com esse identificador.');
    }
    const geracao: GeracaoEmAndamento = { controller: new AbortController(), estado: 'otimizando' };
    this.emAndamento.add(periodo);
    this.geracoes.set(operacaoId, geracao);
    try {
      return await this.gerarPeriodo({ ...dto, operacaoId }, usuario, geracao);
    } catch (erro) {
      if (geracao.estado === 'cancelando' || geracao.controller.signal.aborted) {
        throw new ConflictException('Geração cancelada. Nenhuma escala foi salva.');
      }
      throw erro;
    } finally {
      this.emAndamento.delete(periodo);
      this.geracoes.delete(operacaoId);
    }
  }

  async cancelar(operacaoId: string) {
    const geracao = this.geracoes.get(operacaoId);
    if (!geracao) throw new NotFoundException('Não há geração em andamento com esse identificador.');
    if (geracao.estado !== 'otimizando') {
      throw new ConflictException('A geração já está finalizando e não pode mais ser cancelada.');
    }

    geracao.estado = 'cancelando';
    try {
      await this.otimizador.cancelar(operacaoId);
    } finally {
      geracao.controller.abort();
    }
    return { operacaoId, cancelamentoSolicitado: true };
  }

  private async gerarPeriodo(
    dto: GerarEscalaDto & { operacaoId: string },
    usuario: UsuarioAutenticado,
    operacao: GeracaoEmAndamento,
  ) {
    const { ano, mes } = dto;
    const rotulo = rotuloPeriodo(ano, mes);

    const existente = await this.escalas.findOne({ ano, mes, status: { $ne: StatusEscala.EXCLUIDA } }).lean().exec();
    const substituivel =
      existente?.status === StatusEscala.RASCUNHO ||
      existente?.status === StatusEscala.EM_REVISAO ||
      existente?.status === StatusEscala.VALIDADA;
    if (existente && !substituivel) {
      throw new ConflictException(`Já existe uma escala ${existente.status} para ${rotulo} (id ${existente._id}). Ela não pode ser substituída.`);
    }
    if (existente && !dto.substituirRascunho) {
      throw new ConflictException(
        `Já existe uma escala em ${existente.status} para ${rotulo} (id ${existente._id}). Envie "substituirRascunho": true para gerar novamente.`,
      );
    }

    const configuracao = (await this.configuracoes.consultar(ano, mes)) as ConfiguracaoVigente;
    const inicioMes = utcDate(ano, mes - 1, 1);
    const fimMes = utcDate(ano, mes - 1, diasDoMes(ano, mes), 23, 59, 59, 999);

    const profissionaisDocs = await this.profissionais.find().lean().exec();
    const nomes = await this.nomesDosUsuarios(profissionaisDocs.map((profissional) => profissional.usuarioId));
    const profissionais: ProfissionalEntrada[] = profissionaisDocs.map((profissional) => ({
      id: String(profissional._id),
      nome: nomes.get(String(profissional.usuarioId)) ?? String(profissional._id),
      formacao: profissional.formacao,
      tipoVinculo: profissional.tipoVinculo,
      status: profissional.status,
      setorId: profissional.setorId ? String(profissional.setorId) : null,
      subsetorId: profissional.subsetorId ? String(profissional.subsetorId) : null,
    }));

    const setoresAtivos = await this.setores.find({ ativo: true }).sort({ nome: 1 }).lean().exec();
    const idsSetoresSolicitados = dto.setorIds ? new Set(dto.setorIds) : undefined;
    const setoresDocs = idsSetoresSolicitados
      ? setoresAtivos.filter((setor) => idsSetoresSolicitados.has(String(setor._id)))
      : setoresAtivos;
    if (dto.setorIds && setoresDocs.length !== dto.setorIds.length) {
      throw new UnprocessableEntityException({
        message: 'Um ou mais setores selecionados não estão ativos.',
        erros: ['Selecione somente setores ativos cadastrados.'],
      });
    }
    const subsetoresDocs = await this.subsetores
      .find({ setorId: { $in: setoresAtivos.map((setor) => setor._id) }, ativo: true })
      .sort({ nome: 1 })
      .lean()
      .exec();
    const subsetoresPorSetor = new Map<string, typeof subsetoresDocs>();
    for (const subsetor of subsetoresDocs) {
      const setorId = String(subsetor.setorId);
      subsetoresPorSetor.set(setorId, [...(subsetoresPorSetor.get(setorId) ?? []), subsetor]);
    }
    const setorEntrada = (setor: (typeof setoresAtivos)[number]) => ({
      id: String(setor._id),
      nome: setor.nome,
      plantao24h: { enfermeiros: setor.plantao24h.enfermeiros, tecnicos: setor.plantao24h.tecnicos },
      subsetores: (subsetoresPorSetor.get(String(setor._id)) ?? []).map((subsetor) => ({
        id: String(subsetor._id),
        nome: subsetor.nome,
        tecnicos: subsetor.plantao24h.tecnicos,
      })),
    });
    const setores = setoresDocs.map(setorEntrada);
    const todosSetores = setoresAtivos.map(setorEntrada);
    const inicioMesIso = `${String(ano).padStart(4, '0')}-${String(mes).padStart(2, '0')}-01`;
    const fimMesIso = `${String(ano).padStart(4, '0')}-${String(mes).padStart(2, '0')}-${String(diasDoMes(ano, mes)).padStart(2, '0')}`;
    const extrasDoMes = await this.extrasProgramados.find({
      situacao: ExtraProgramadoSituacao.PROGRAMADO,
      data: { $gte: inicioMesIso, $lte: fimMesIso },
    }).lean().exec();
    const fingerprintExtras = extrasDoMes.map((extra) => `${String(extra._id)}:${extra.revisao}`).sort();

    const erros = validarEntrada({ ano, mes, profissionais, setores, configuracao });
    if (erros.length > 0) {
      throw new UnprocessableEntityException({ message: 'Dados insuficientes para gerar a escala.', erros });
    }

    const restricoes = (
      await this.restricoes
        .find({ profissionalId: { $in: profissionaisDocs.map((profissional) => profissional._id) }, inicio: { $lte: fimMes }, fim: { $gte: inicioMes } })
        .lean()
        .exec()
    ).map((restricao) => ({
      profissionalId: String(restricao.profissionalId),
      tipo: restricao.tipo,
      inicio: restricao.inicio,
      fim: restricao.fim,
      diaSemana: restricao.diaSemana,
    }));

    const { problema, conflitos, avisos } = montarProblema({
      ano,
      mes,
      profissionais,
      setores,
      restricoes,
      configuracao,
      plantoesAnteriores: await this.plantoesDoMesAnterior(ano, mes, inicioMes),
      tempoLimiteSegundos: this.config.get('otimizador', { infer: true }).tempoLimiteSegundos,
    });

    const setoresDoEscopo = new Set(setores.map((setor) => setor.id));
    if (dto.setorIds !== undefined && existente) {
      await this.incluirAgendaProtegida(problema, existente._id, setoresDoEscopo, extrasDoMes);
    }
    await this.incluirDescansoDoMesSeguinte(problema, ano, mes);
    const extrasFixos = extrasDoMes.filter((extra) => setoresDoEscopo.has(String(extra.setorId)));
    problema.alocacoes_fixas = extrasFixos.map((extra) => ({
      extra_id: String(extra._id),
      profissional_id: String(extra.substitutoId),
      setor_id: String(extra.setorId),
      dia: Number(extra.data.slice(8, 10)),
      opcao: extra.opcao as OpcaoPlantao,
      tipo: 'extra' as const,
    }));
    problema.operacao_id = dto.operacaoId;
    this.exigirGeracaoAtiva(operacao);
    const solucao = await this.otimizador.resolver(problema, operacao.controller.signal);
    this.exigirGeracaoAtiva(operacao);
    this.validarSolucaoGerada(solucao);
    const extrasAtuais = await this.extrasProgramados.find({
      situacao: ExtraProgramadoSituacao.PROGRAMADO,
      data: { $gte: inicioMesIso, $lte: fimMesIso },
    }).select('_id revisao').lean().exec();
    if (extrasAtuais.map((extra) => `${String(extra._id)}:${extra.revisao}`).sort().join('|') !== fingerprintExtras.join('|')) {
      throw new ConflictException('Uma programação de plantão extra mudou durante a geração. Tente novamente.');
    }
    const faltandoExtraFixo = extrasFixos.find((extra) => !solucao.alocacoes.some((alocacao) => alocacao.extra_id === String(extra._id)));
    if (faltandoExtraFixo) throw new ConflictException(`O otimizador não retornou o extra programado ${String(faltandoExtraFixo._id)}.`);
    if (solucao.alocacoes.some((alocacao) => alocacao.extra_id && !extrasFixos.some((extra) => String(extra._id) === alocacao.extra_id))) {
      throw new ConflictException('O otimizador associou uma alocação a um extra programado desconhecido.');
    }

    const porId = new Map(profissionais.map((profissional) => [profissional.id, profissional]));
    const nomeSetor = new Map(todosSetores.map((setor) => [setor.id, setor.nome]));
    const nomeSubsetor = new Map(todosSetores.flatMap((setor) => setor.subsetores.map((subsetor) => [subsetor.id, subsetor.nome] as const)));
    const pendencias = solucao.descobertos.map((descoberto) => ({
      setorId: descoberto.setor_id,
      setor: nomeSetor.get(descoberto.setor_id) ?? descoberto.setor_id,
      ...(descoberto.subsetor_id ? {
        subsetorId: descoberto.subsetor_id,
        subsetor: nomeSubsetor.get(descoberto.subsetor_id) ?? descoberto.subsetor_id,
      } : {}),
      data: isoDia(utcDate(ano, mes - 1, descoberto.dia)),
      turno: descoberto.turno,
      funcao: descoberto.funcao,
      necessario: descoberto.necessario,
      alocado: descoberto.alocado,
      faltam: descoberto.faltam,
      motivo: 'Quantitativo mínimo não atingido sem violar as restrições obrigatórias.',
    }));
    const cobertura = resumirCobertura({ ano, mes, setores, pendencias });

    const cargas = solucao.estatisticas.cargas.map((carga) => {
      const profissional = porId.get(carga.profissional_id)!;
      const esperada = problema.profissionais.find((item) => item.id === carga.profissional_id)!;
      if (carga.extras > esperada.max_extras) {
        avisos.push({
          tipo: 'EXTRAS_ALOCADOS',
          profissionalId: profissional.id,
          profissional: profissional.nome,
          motivo: `${carga.extras} plantão(ões) extra(s), acima do limite mensal de ${esperada.max_extras}.`,
        });
      }
      return {
        profissionalId: profissional.id,
        profissional: profissional.nome,
        vinculo: profissional.tipoVinculo,
        esperada: { plantoes24h: esperada.carga_24h, plantoes12h: esperada.carga_12h },
        atribuida: { plantoes24h: carga.plantoes_24h, plantoes12h: carga.plantoes_12h },
        faltam: { plantoes24h: carga.faltam_24h, plantoes12h: carga.faltam_12h },
        extras: carga.extras,
      };
    });

    const geracao = {
      geradaEm: new Date(),
      geradaPor: usuario.id,
      configuracao,
      escopo: { setorIds: setores.map((setor) => setor.id), turnos: ['diurno', 'noturno'] },
      resumo: {
        alocacoes: solucao.estatisticas.total_alocacoes,
        vagasDescobertas: solucao.estatisticas.total_descobertos,
        extras: cargas.reduce((total, carga) => total + carga.extras, 0),
        cobertura,
        solver: {
          status: solucao.estatisticas.status,
          otimo: solucao.estatisticas.otimo,
          objetivo: solucao.estatisticas.objetivo,
          melhorLimite: solucao.estatisticas.melhor_limite,
          tempoSegundos: solucao.estatisticas.tempo_segundos,
        },
      },
      pendencias,
      conflitos,
      avisos,
      cargas,
    };

    const administradorId = await this.administradorDe(usuario.id);
    this.exigirGeracaoAtiva(operacao);
    operacao.estado = 'salvando';
    const escalaId = await this.gravar(
      existente?._id,
      existente?.revisao,
      { ano, mes, administradorId, geracao },
      solucao.alocacoes,
      porId,
      new Map(setores.map((setor) => [setor.id, setor.nome])),
      extrasFixos,
      setores.map((setor) => setor.id),
      dto.setorIds !== undefined,
      todosSetores,
    );
    const escala = await this.escalas.findById(escalaId).lean().exec();
    if (!escala) throw new NotFoundException('Escala não encontrada após a geração.');
    return this.snapshots.montarResposta(escala);
  }

  private exigirGeracaoAtiva(operacao: GeracaoEmAndamento) {
    if (operacao.estado !== 'otimizando' || operacao.controller.signal.aborted) {
      throw new ConflictException('Geração cancelada. Nenhuma escala foi salva.');
    }
  }

  private validarSolucaoGerada(solucao: SolucaoOtimizacao) {
    const resposta = solucao as Partial<SolucaoOtimizacao> | null;
    if (!resposta || resposta.versao_contrato !== VERSAO_CONTRATO_OTIMIZADOR ||
      !Array.isArray(resposta.capacidades) || !resposta.capacidades.includes('alocacoes_fixas') ||
      !Array.isArray(resposta.alocacoes) || !Array.isArray(resposta.descobertos) ||
      !resposta.estatisticas || !Array.isArray(resposta.estatisticas.cargas)) {
      throw new ConflictException('O otimizador devolveu um resultado incompatível ou incompleto. Nenhuma escala foi salva.');
    }
  }

  private async incluirAgendaProtegida(
    problema: ProblemaOtimizacao,
    escalaId: Types.ObjectId,
    setoresDoEscopo: Set<string>,
    extrasDoMes: (ExtraProgramado & { _id: Types.ObjectId })[],
  ): Promise<void> {
    const idsSetores = [...setoresDoEscopo].map((id) => new Types.ObjectId(id));
    const plantoes = await this.plantoes
      .find({ escalaId, setorId: { $nin: idsSetores } })
      .lean()
      .exec();
    const plantoesPorId = new Map(plantoes.map((plantao) => [String(plantao._id), plantao]));
    const vinculos = plantoes.length
      ? await this.relacionados.find({ plantaoId: { $in: plantoes.map((plantao) => plantao._id) } }).lean().exec()
      : [];
    const extrasVinculados = new Set(
      vinculos.flatMap((vinculo) => vinculo.extraProgramadoId ? [String(vinculo.extraProgramadoId)] : []),
    );
    const profissionalPorId = new Map(problema.profissionais.map((profissional) => [profissional.id, profissional]));

    const registrar = (
      profissionalId: string,
      data: Date | string,
      inicio: string,
      duracaoHoras: number,
      opcao: OpcaoPlantao,
      tipo: TipoPlantao,
    ) => {
      const profissional = profissionalPorId.get(profissionalId);
      if (!profissional) return;
      const dia = typeof data === 'string' ? Number(data.slice(8, 10)) : data.getUTCDate();
      const [hora, minuto] = inicio.split(':').map(Number);
      const inicioHoras = (dia - 1) * 24 + hora + minuto / 60;
      profissional.horarios_bloqueados.push({
        inicio_horas: inicioHoras,
        fim_horas: inicioHoras + duracaoHoras,
        descanso_apos_horas: duracaoHoras >= 24 ? 72 : 36,
        opcao,
      });
      profissional.plantoes_fora_escopo += 1;
      if (tipo === TipoPlantao.EXTRA) {
        profissional.extras_fora_escopo += 1;
      } else if (duracaoHoras >= 24) {
        profissional.plantoes_regulares24_fora_escopo += 1;
      } else {
        profissional.plantoes_regulares12_fora_escopo += 1;
      }
    };

    for (const vinculo of vinculos) {
      const plantao = plantoesPorId.get(String(vinculo.plantaoId));
      if (!plantao) continue;
      const opcao: OpcaoPlantao = plantao.duracaoHoras >= 24
        ? '24h'
        : plantao.horarioInicio === '07:00' ? '12d' : '12n';
      registrar(
        String(vinculo.profissionalId),
        plantao.data,
        plantao.horarioInicio,
        plantao.duracaoHoras,
        opcao,
        plantao.tipo,
      );
    }

    for (const extra of extrasDoMes) {
      if (setoresDoEscopo.has(String(extra.setorId)) || extrasVinculados.has(String(extra._id))) continue;
      const opcao = extra.opcao as OpcaoPlantao;
      registrar(
        String(extra.substitutoId),
        extra.data,
        HORARIOS[opcao].inicio,
        HORARIOS[opcao].horas,
        opcao,
        TipoPlantao.EXTRA,
      );
    }
  }

  private async gravar(
    existenteId: Types.ObjectId | undefined,
    revisaoExistente: number | undefined,
    base: { ano: number; mes: number; administradorId: Types.ObjectId; geracao: Record<string, unknown> },
    alocacoes: { profissional_id: string; setor_id: string; dia: number; opcao: OpcaoPlantao; extra: boolean; extra_id?: string | null }[],
    porId: Map<string, ProfissionalEntrada>,
    nomesSetor: Map<string, string>,
    extrasFixos: (ExtraProgramado & { _id: Types.ObjectId })[],
    setorIdsEscopo: string[],
    preservarForaEscopo: boolean,
    todosSetores: {
      id: string;
      nome: string;
      plantao24h: { enfermeiros: number; tecnicos: number };
      subsetores: { id: string; nome: string; tecnicos: number }[];
    }[],
  ): Promise<Types.ObjectId> {
    // Última barreira antes de gravar: nenhuma alocação pode contrariar o setor fixo do cadastro.
    const errosSetor = errosSetorFixo(
      alocacoes.map((alocacao) => ({
        profissionalId: alocacao.profissional_id,
        profissional: porId.get(alocacao.profissional_id)?.nome,
        setorId: alocacao.setor_id,
        tipoVinculo: porId.get(alocacao.profissional_id)?.tipoVinculo,
      })),
      new Map([...porId].map(([id, profissional]) => [id, profissional.setorId])),
      nomesSetor,
    );
    if (errosSetor.length > 0) {
      throw new UnprocessableEntityException({
        message: 'A escala gerada contém alocações fora do setor fixo dos profissionais. Nada foi salvo.',
        erros: errosSetor,
      });
    }
    try {
      return await executarTransacao(this.connection, async (session) => {
        const escalaId = existenteId ?? new Types.ObjectId();
        const setorIdsObj = setorIdsEscopo.map((id) => new Types.ObjectId(id));
        const filtroEscopo = preservarForaEscopo ? { setorId: { $in: setorIdsObj } } : {};
        let geracaoAnterior: Record<string, unknown> = {};
        let statusFinal = StatusEscala.RASCUNHO;
        if (existenteId) {
          const atual = await this.escalas.findById(escalaId).session(session).lean().exec();
          if (!atual) throw new NotFoundException('Escala não encontrada.');
          geracaoAnterior = (atual.geracao ?? {}) as Record<string, unknown>;
          statusFinal = atual.versaoPublicada > 0 ? StatusEscala.EM_REVISAO : StatusEscala.RASCUNHO;
          await this.removerConteudo(escalaId, session, preservarForaEscopo ? setorIdsObj : undefined);
          await this.extrasProgramados.updateMany(
            { escalaId, ...filtroEscopo, _id: { $nin: extrasFixos.map((extra) => extra._id) } },
            { $set: { escalaId: null, plantaoId: null, plantaoProfissionalId: null }, $inc: { revisao: 1 } },
            { session },
          );
          const atualizada = await this.escalas.updateOne(
            {
              _id: escalaId,
              status: { $in: [StatusEscala.RASCUNHO, StatusEscala.EM_REVISAO, StatusEscala.VALIDADA] },
              revisao: revisaoExistente,
            },
            {
              $set: {
                administradorId: base.administradorId,
                dataCriacao: new Date(),
                geracao: base.geracao,
                status: statusFinal,
              },
              $unset: { validacao: 1 },
              $inc: { revisao: 1 },
            },
            { session },
          );
          if (atualizada.matchedCount !== 1) {
            throw new ConflictException('A escala deixou de ser um rascunho, uma escala em revisão ou uma escala validada não publicada e não pode ser substituída.');
          }
        } else {
          await this.escalas.create([{ _id: escalaId, ...base, status: StatusEscala.RASCUNHO }], { session });
        }

        const agrupados = new Map<string, {
          doc: Partial<Plantao> & { _id: Types.ObjectId };
          opcao: string;
          profissionais: { id: string; extraId?: string }[];
        }>();
        for (const alocacao of alocacoes) {
          const chave = `${alocacao.setor_id}|${alocacao.dia}|${alocacao.opcao}|${alocacao.extra}`;
          let grupo = agrupados.get(chave);
          if (!grupo) {
            const horario = HORARIOS[alocacao.opcao];
            grupo = {
              doc: {
                _id: new Types.ObjectId(),
                escalaId,
                setorId: new Types.ObjectId(alocacao.setor_id),
                data: utcDate(base.ano, base.mes - 1, alocacao.dia),
                horarioInicio: horario.inicio,
                horarioFim: horario.fim,
                duracaoHoras: horario.horas,
                tipo: alocacao.extra ? TipoPlantao.EXTRA : TipoPlantao.REGULAR,
              },
              opcao: alocacao.opcao,
              profissionais: [],
            };
            agrupados.set(chave, grupo);
          }
          grupo.profissionais.push({ id: alocacao.profissional_id, ...(alocacao.extra_id ? { extraId: alocacao.extra_id } : {}) });
        }
        const docs = [...agrupados.values()];
        const setorDia = (grupo: (typeof docs)[number]) => `${String(grupo.doc.setorId)}|${grupo.doc.data!.getTime()}`;
        const setorEhInternamento = new Set(todosSetores
          .filter((setor) => setor.nome.trim().toLocaleLowerCase('pt-BR') === 'internamento')
          .map((setor) => setor.id));
        const enfermeiroDe = (grupo: (typeof docs)[number]) =>
          grupo.profissionais.find((membro) => porId.get(membro.id)!.formacao === Formacao.ENFERMEIRO)?.id;
        // A liderança geral do plantão pertence apenas ao Internamento.
        const gruposInternamento = docs.filter((grupo) => setorEhInternamento.has(String(grupo.doc.setorId)));
        const comChefe = new Set(gruposInternamento.filter((grupo) => grupo.opcao === '24h' && enfermeiroDe(grupo)).map(setorDia));
        const chefes = new Map<(typeof docs)[number], string>();
        for (const grupo of gruposInternamento) {
          const enfermeiro = enfermeiroDe(grupo);
          if (!enfermeiro) continue;
          if (grupo.opcao === '24h') chefes.set(grupo, enfermeiro);
          else if (grupo.opcao === '12d' && !comChefe.has(setorDia(grupo))) {
            chefes.set(grupo, enfermeiro);
            comChefe.add(setorDia(grupo));
          }
        }
        if (docs.length > 0) {
          await this.plantoes.insertMany(docs.map((grupo) => grupo.doc), { session });
          const vinculos = docs.flatMap((grupo) => {
              const chefe = chefes.get(grupo);
              return grupo.profissionais.map((membro) => ({
                _id: new Types.ObjectId(),
                plantaoId: grupo.doc._id,
                profissionalId: new Types.ObjectId(membro.id),
                funcao: porId.get(membro.id)!.formacao,
                lideranca: membro.id === chefe,
                origemCobertura: membro.extraId ? OrigemCobertura.COMPLEMENTAR : OrigemCobertura.REGULAR,
                ...(membro.extraId ? { extraProgramadoId: new Types.ObjectId(membro.extraId) } : {}),
              }));
          });
          await this.relacionados.insertMany(vinculos, { session });
          for (const vinculo of vinculos.filter((item) => item.extraProgramadoId)) {
            if (!vinculo.extraProgramadoId) continue;
            const extra = extrasFixos.find((item) => String(item._id) === String(vinculo.extraProgramadoId));
            const atualizado = await this.extrasProgramados.updateOne(
              { _id: vinculo.extraProgramadoId, situacao: ExtraProgramadoSituacao.PROGRAMADO, revisao: extra?.revisao },
              { $set: { escalaId, plantaoId: vinculo.plantaoId, plantaoProfissionalId: vinculo._id }, $inc: { revisao: 1 } },
              { session },
            );
            if (atualizado.matchedCount !== 1) throw new ConflictException('Um extra programado mudou antes de ser conciliado com a escala. Gere novamente.');
          }
        }

        const todosPlantoes = await this.plantoes.find({ escalaId }).session(session).lean().exec();
        const idsTodosPlantoes = todosPlantoes.map((plantao) => plantao._id);
        const todosVinculos = idsTodosPlantoes.length
          ? await this.relacionados.find({ plantaoId: { $in: idsTodosPlantoes } }).session(session).lean().exec()
          : [];
        const plantaoPorId = new Map(todosPlantoes.map((plantao) => [String(plantao._id), plantao]));
        const alocacoesPersistidas = todosVinculos.flatMap((vinculo) => {
          const plantao = plantaoPorId.get(String(vinculo.plantaoId));
          const profissional = porId.get(String(vinculo.profissionalId));
          if (!plantao || !profissional) return [];
          return [{
            profissional,
            funcao: vinculo.funcao as Formacao,
            data: plantao.data,
            horarioInicio: plantao.horarioInicio,
            duracaoHoras: plantao.duracaoHoras,
            tipo: plantao.tipo,
            setorId: String(plantao.setorId),
          }];
        });
        const pendencias = calcularPendenciasCobertura({
          ano: base.ano,
          mes: base.mes,
          setores: todosSetores,
          alocacoes: alocacoesPersistidas,
        });
        const cobertura = resumirCobertura({ ano: base.ano, mes: base.mes, setores: todosSetores, pendencias });
        const dadosGeracao = base.geracao as {
          escopo?: { setorIds?: string[]; turnos?: ('diurno' | 'noturno')[] };
          resumo?: Record<string, unknown>;
          pendencias?: Record<string, unknown>[];
          conflitos?: Record<string, unknown>[];
          avisos?: Record<string, unknown>[];
          cargas?: { profissionalId?: string; extras?: number }[];
        };
        const setoresGerados = new Set(todosSetores.map((setor) => setor.id));
        const turnosGerados = new Set(dadosGeracao.escopo?.turnos ?? ['diurno', 'noturno']);
        const preservarMetadado = (itens: unknown, novos: Record<string, unknown>[] = []) => {
          const anteriores = Array.isArray(itens) ? itens as Record<string, unknown>[] : [];
          const mantidos = preservarForaEscopo
            ? anteriores.filter((item) => {
                if (item.tipo === 'CARGA_ABAIXO_DO_ESPERADO') return false;
                const setorId = typeof item.setorId === 'string'
                  ? item.setorId
                  : typeof item.profissionalId === 'string' ? porId.get(item.profissionalId)?.setorId : null;
                return !setorId || !setorIdsEscopo.includes(setorId);
              })
            : [];
          return [...mantidos, ...novos];
        };
        const conflitos = preservarMetadado(geracaoAnterior.conflitos, dadosGeracao.conflitos);
        const avisos = preservarMetadado(geracaoAnterior.avisos, dadosGeracao.avisos);
        const cargas = dadosGeracao.cargas ?? [];
        const geracaoFinal = {
          ...base.geracao,
          escopo: { setorIds: [...setoresGerados], turnos: [...turnosGerados] },
          resumo: {
            ...dadosGeracao.resumo,
            alocacoes: todosVinculos.length,
            vagasDescobertas: pendencias.reduce((total, item) => total + item.faltam, 0),
            extras: cargas.reduce((total, carga) => total + (carga.extras ?? 0), 0),
            cobertura,
          },
          pendencias,
          conflitos,
          avisos,
          cargas,
        };
        const metadadosAtualizados = await this.escalas.updateOne(
          { _id: escalaId },
          { $set: { geracao: geracaoFinal } },
          { session },
        );
        if (metadadosAtualizados.matchedCount !== 1) throw new ConflictException('A escala deixou de existir durante a geração.');
        return escalaId;
      });
    } catch (erro) {
      this.logger.error(`Falha ao gravar a escala ${rotuloPeriodo(base.ano, base.mes)}: ${(erro as Error).message}`);
      if ((erro as { code?: number }).code === 11000 && !existenteId) {
        throw new ConflictException(`Já existe uma escala para ${rotuloPeriodo(base.ano, base.mes)}.`);
      }
      throw erro;
    }
  }

  private async removerConteudo(escalaId: Types.ObjectId, session: ClientSession, setorIds?: Types.ObjectId[]) {
    const filtro = { escalaId, ...(setorIds ? { setorId: { $in: setorIds } } : {}) };
    const ids = (await this.plantoes.find(filtro, { _id: 1 }).session(session).lean().exec()).map((plantao) => plantao._id);
    if (ids.length > 0) await this.relacionados.deleteMany({ plantaoId: { $in: ids } }, { session });
    await this.plantoes.deleteMany(filtro, { session });
  }

  private async administradorDe(usuarioId: string): Promise<Types.ObjectId> {
    const admin = await this.administradores.findOne({ usuarioId }).lean().exec();
    return admin?._id ?? new Types.ObjectId(usuarioId);
  }

  private async nomesDosUsuarios(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    const lista = await this.usuarios.find({ _id: { $in: ids } }, { nome: 1 }).lean().exec();
    return new Map(lista.map((usuario) => [String(usuario._id), usuario.nome]));
  }

  /** Bloqueia no fim do mês os horários que não deixam descanso até os plantões já escalados no mês seguinte. */
  private async incluirDescansoDoMesSeguinte(problema: ProblemaOtimizacao, ano: number, mes: number): Promise<void> {
    const seguinte = mes === 12 ? { ano: ano + 1, mes: 1 } : { ano, mes: mes + 1 };
    const inicioSeguinte = utcDate(ano, mes, 1);
    const plantoes = await this.plantoesDaEscalaEntre(seguinte, inicioSeguinte, new Date(inicioSeguinte.getTime() + 5 * MS_DIA));
    const profissionalPorId = new Map(problema.profissionais.map((profissional) => [profissional.id, profissional]));
    for (const plantao of plantoes) {
      const profissional = profissionalPorId.get(plantao.profissionalId);
      if (!profissional) continue;
      // Horas contadas desde o dia 1 do mês gerado.
      const inicio = (problema.dias_mes + plantao.data.getUTCDate() - 1) * 24 + Number(plantao.horarioInicio.slice(0, 2));
      profissional.horarios_bloqueados.push({
        inicio_horas: inicio,
        fim_horas: inicio + plantao.duracaoHoras,
        descanso_apos_horas: plantao.duracaoHoras >= 24 ? 72 : 36,
        opcao: plantao.duracaoHoras >= 24 ? '24h' : plantao.horarioInicio === '07:00' ? '12d' : '12n',
      });
    }
  }

  private plantoesDoMesAnterior(ano: number, mes: number, inicioMes: Date): Promise<PlantaoAnterior[]> {
    const anterior = mes === 1 ? { ano: ano - 1, mes: 12 } : { ano, mes: mes - 1 };
    return this.plantoesDaEscalaEntre(anterior, new Date(inicioMes.getTime() - 5 * MS_DIA), inicioMes);
  }

  private async plantoesDaEscalaEntre(periodo: { ano: number; mes: number }, de: Date, ate: Date): Promise<PlantaoAnterior[]> {
    const escala = await this.escalas.findOne({ ...periodo, status: { $ne: StatusEscala.EXCLUIDA } }, { _id: 1 }).lean().exec();
    if (!escala) return [];
    const plantoes = await this.plantoes
      .find({ escalaId: escala._id, data: { $gte: de, $lt: ate } })
      .lean()
      .exec();
    if (plantoes.length === 0) return [];
    const vinculos = await this.relacionados.find({ plantaoId: { $in: plantoes.map((plantao) => plantao._id) } }).lean().exec();
    const porPlantao = new Map(plantoes.map((plantao) => [String(plantao._id), plantao]));
    return vinculos.map((vinculo) => {
      const plantao = porPlantao.get(String(vinculo.plantaoId))!;
      return {
        profissionalId: String(vinculo.profissionalId),
        data: plantao.data,
        horarioInicio: plantao.horarioInicio,
        duracaoHoras: plantao.duracaoHoras,
      };
    });
  }
}

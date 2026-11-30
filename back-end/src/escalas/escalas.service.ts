import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type ClientSession, type Connection, Model, Types } from 'mongoose';
import type { UsuarioAutenticado } from '../common/auth/usuario-autenticado';
import { executarTransacao } from '../common/utils/mongo-transaction';
import { protegerAgendas } from '../common/utils/conflito-agenda';
import { utcDate } from '../common/utils/date';
import { chaveCarga } from '../configuracoes/configuracao.schema';
import { ConfiguracoesService } from '../configuracoes/configuracoes.service';
import { StatusProfissional } from '../profissionais/profissionais.enums';
import { Profissional } from '../profissionais/schemas/profissional.schema';
import { Restricao } from '../restricoes/restricao.schema';
import { Setor } from '../setores/schemas/setor.schema';
import { Subsetor } from '../setores/schemas/subsetor.schema';
import { Administrador } from '../usuarios/schemas/administrador.schema';
import { Usuario } from '../usuarios/schemas/usuario.schema';
import type { LotePlantoesDto, PlantaoAlteracaoDto, PlantaoDto } from './dto/plantao.dto';
import type { PeriodoEscalaDto, PublicarEscalaDto } from './dto/escala.dto';
import {
  type ConfiguracaoVigente,
  diasDoMes,
  type Mensagem,
  type PlantaoAnterior,
  type ProfissionalEntrada,
} from './montar-problema';
import type { OpcaoPlantao } from './otimizador/otimizador';
import {
  calcularPendenciasCobertura,
  mapearSetoresCobertura,
  type AlocacaoPlantaoValidacao,
  type PendenciaCobertura,
  type ResumoCobertura,
  limiteExtrasMensal,
  origemDaAlocacao,
  resumirCobertura,
  validarAlocacoesPlantao,
} from './regras-plantao';
import {
  Escala,
  OrigemCobertura,
  Plantao,
  PlantaoProfissional,
  StatusEscala,
  TipoPlantao,
  VersaoEscala,
} from './schemas';
import { EscalaAuditoriaService } from './escala-auditoria.service';
import { errosSetorFixo } from './setor-fixo';
import { EscalaSnapshotService, isSnapshotEscala } from './escala-snapshot.service';
import { GoogleAgendaSincronizacaoService } from '../google-agenda/google-agenda-sincronizacao.service';
import { NotificacoesEscalaService } from '../notificacoes/notificacoes-escalas.service';
import { ExtraProgramado } from '../extras/extras.schema';

const MS_DIA = 86_400_000;

const HORARIOS: Record<OpcaoPlantao, { inicio: string; fim: string; horas: number }> = {
  '24h': { inicio: '07:00', fim: '07:00', horas: 24 },
  '12d': { inicio: '07:00', fim: '19:00', horas: 12 },
  '12n': { inicio: '19:00', fim: '07:00', horas: 12 },
};

const rotuloPeriodo = (ano: number, mes: number) => `${String(mes).padStart(2, '0')}/${String(ano).padStart(4, '0')}`;
const conflitoEmergencialPodeSerForcado = (erro: string) =>
  erro.includes('não respeita o descanso obrigatório ou possui plantões sobrepostos') ||
  erro.includes('excede a carga regular configurada');

interface AlteracaoPlantaoPreparada {
  dto: PlantaoAlteracaoDto;
  plantaoId: Types.ObjectId;
  novo: boolean;
  setorId: Types.ObjectId;
  data: Date;
  horarioInicio: string;
  horarioFim: string;
  duracaoHoras: number;
}

/** Restrições já respeitadas pelo otimizador: informam, mas não bloqueiam. Violações reais são revalidadas na publicação. */
const TIPOS_CONFLITO_INFORMATIVO = new Set([
  'CARGA_ABAIXO_DO_ESPERADO',
  'PROFISSIONAL_INDISPONIVEL',
  'PROFISSIONAL_RPA_FORA_GERACAO',
  'INDISPONIBILIDADE',
  'DESCANSO_MES_ANTERIOR',
]);

/** Profissionais alocados em um snapshot de versão oficial (ids como string). */
function profissionaisDoSnapshot(snapshot: Record<string, unknown> | undefined): string[] {
  const vinculos = snapshot?.profissionaisRelacionados;
  if (!Array.isArray(vinculos)) return [];
  return vinculos.map((vinculo: { profissionalId?: unknown }) => String(vinculo.profissionalId));
}

@Injectable()
export class EscalasService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Escala.name) private readonly escalas: Model<Escala>,
    @InjectModel(VersaoEscala.name) private readonly versoes: Model<VersaoEscala>,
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
    private readonly auditoria: EscalaAuditoriaService,
    private readonly snapshots: EscalaSnapshotService,
    private readonly notificacoesEscala: NotificacoesEscalaService,
    private readonly googleAgenda: GoogleAgendaSincronizacaoService,
  ) {}

  async obter(id: string) {
    const escala = await this.escalas.findById(id).lean().exec();
    if (!escala) throw new NotFoundException('Escala não encontrada.');
    if (escala.status === StatusEscala.EXCLUIDA) throw new NotFoundException('Escala não encontrada.');
    return this.snapshots.montarResposta(escala);
  }

  async listarPorPeriodo(ano: number, mes: number) {
    const escala = await this.escalas.findOne({ ano, mes, status: { $ne: StatusEscala.EXCLUIDA } }).lean().exec();
    return escala ? [await this.snapshots.montarResposta(escala)] : [];
  }

  async listarHistorico(ano: number) {
    const excluidas = await this.escalas.find({ ano, status: StatusEscala.EXCLUIDA }, { _id: 1 }).lean().exec();
    const versoes = await this.versoes
      .find({ ano, escalaId: { $nin: excluidas.map((escala) => escala._id) } })
      .sort({ mes: 1, numero: -1 })
      .lean()
      .exec();
    const ultimaPorMes = new Map<number, (typeof versoes)[number]>();
    for (const versao of versoes) {
      if (!ultimaPorMes.has(versao.mes)) ultimaPorMes.set(versao.mes, versao);
    }

    return {
      ano,
      itens: [...ultimaPorMes.values()].map((versao) => {
        const snapshot = versao.snapshot as Record<string, unknown> | undefined;
        const visualizacao =
          typeof snapshot?.visualizacao === 'object' && snapshot.visualizacao !== null
            ? snapshot.visualizacao as Record<string, unknown>
            : undefined;
        const cobertura =
          typeof visualizacao?.cobertura === 'object' && visualizacao.cobertura !== null
            ? visualizacao.cobertura as Record<string, unknown>
            : undefined;
        const plantoes = Array.isArray(snapshot?.plantoes)
          ? snapshot.plantoes
          : Array.isArray(visualizacao?.plantoes)
            ? visualizacao.plantoes
            : [];
        return {
          escalaId: String(versao.escalaId),
          ano: versao.ano,
          mes: versao.mes,
          numeroVersao: versao.numero,
          publicadoEm: versao.publicadoEm,
          totalPlantoes: plantoes.length,
          percentualCobertura:
            typeof cobertura?.percentual === 'number' ? cobertura.percentual : null,
        };
      }),
    };
  }

  async criarRascunho(periodo: PeriodoEscalaDto, usuario: UsuarioAutenticado) {
    const administradorId = await this.administradorDe(usuario.id);
    const configuracao = await this.configuracoes.consultar(periodo.ano, periodo.mes);
    const setoresAtivos = await this.setores.find({ ativo: true }).lean().exec();
    const setoresComSubsetores = await this.setoresParaCobertura(setoresAtivos);
    const pendencias = calcularPendenciasCobertura({
      ...periodo,
      setores: setoresComSubsetores,
      alocacoes: [],
    });
    const cobertura = resumirCobertura({ ...periodo, setores: setoresComSubsetores, pendencias });
    try {
      const escala = await this.escalas.create({
        ...periodo,
        administradorId,
        status: StatusEscala.RASCUNHO,
        geracao: {
          origem: 'manual',
          configuracao,
          escopo: { setorIds: setoresAtivos.map((setor) => String(setor._id)), turnos: ['diurno', 'noturno'] },
          resumo: { alocacoes: 0, vagasDescobertas: pendencias.length, extras: 0, cobertura },
          pendencias,
        },
      });
      return this.obter(String(escala._id));
    } catch (erro) {
      if ((erro as { code?: number }).code === 11000) {
        throw new ConflictException(`Já existe uma escala para ${rotuloPeriodo(periodo.ano, periodo.mes)}.`);
      }
      throw erro;
    }
  }

  async removerRascunho(id: string, confirmado: boolean, revisaoEsperada: number): Promise<void> {
    if (!confirmado) throw new ConflictException('A remoção exige confirmação explícita.');
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalas.findById(id).session(session).lean().exec();
      if (!escala) throw new NotFoundException('Escala não encontrada.');
      this.conferirRevisao(escala.revisao, revisaoEsperada);
      if (escala.status !== StatusEscala.RASCUNHO) {
        throw new ConflictException('Somente escalas em rascunho podem ser removidas.');
      }

      await this.removerConteudo(escala._id, session);
      await this.removerExtrasDoPeriodo(escala.ano, escala.mes, session);
      const removida = await this.escalas.deleteOne(
        { _id: escala._id, status: StatusEscala.RASCUNHO, revisao: revisaoEsperada },
        { session },
      );
      if (removida.deletedCount !== 1) {
        throw new ConflictException('A escala deixou de ser um rascunho e não pode ser removida.');
      }
    });
  }

  async excluirEscalaPublicada(
    id: string,
    confirmado: boolean,
    revisaoEsperada: number,
    usuario: UsuarioAutenticado,
  ): Promise<void> {
    if (!confirmado) throw new ConflictException('A exclusão exige confirmação explícita.');
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalas.findById(id).session(session).lean().exec();
      if (!escala) throw new NotFoundException('Escala não encontrada.');
      this.conferirRevisao(escala.revisao, revisaoEsperada);
      const estadosComPublicacaoVigente = [
        StatusEscala.PUBLICADA,
        StatusEscala.FINALIZADA,
        StatusEscala.EM_REVISAO,
        StatusEscala.VALIDADA,
      ];
      if (!estadosComPublicacaoVigente.includes(escala.status) || escala.versaoPublicada < 1) {
        throw new ConflictException('Somente escalas com uma versão publicada vigente podem ser excluídas.');
      }
      const versao = await this.versoes
        .findOne({ escalaId: escala._id })
        .sort({ numero: -1 })
        .session(session)
        .lean()
        .exec();
      if (!versao) throw new NotFoundException('A escala publicada não possui uma versão oficial disponível.');
      const profissionaisIds = profissionaisDoSnapshot(versao.snapshot as Record<string, unknown>);
      const revisao = escala.revisao + 1;
      const atualizada = await this.escalas.updateOne(
        { _id: escala._id, status: escala.status, revisao: revisaoEsperada },
        { $set: { status: StatusEscala.EXCLUIDA }, $inc: { revisao: 1 } },
        { session },
      );
      if (atualizada.matchedCount !== 1) throw new ConflictException('A escala foi atualizada por outra operação.');
      await this.removerExtrasDoPeriodo(escala.ano, escala.mes, session);
      await this.auditoria.registrar(
        [{
          escalaId: escala._id,
          revisao,
          acao: 'escala_excluida',
          usuarioId: new Types.ObjectId(usuario.id),
          detalhes: { versaoPublicada: versao.numero, statusAnterior: escala.status },
        }],
        { session },
      );
      await this.googleAgenda.enfileirar(profissionaisIds, 'publicacao', session);
    });
    this.googleAgenda.acionarProcessamento();
  }

  async iniciarRevisao(id: string, revisaoEsperada: number, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalas.findById(id).session(session).lean().exec();
      if (!escala) throw new NotFoundException('Escala não encontrada.');
      this.conferirRevisao(escala.revisao, revisaoEsperada);
      if (escala.status !== StatusEscala.RASCUNHO && escala.status !== StatusEscala.PUBLICADA) {
        throw new ConflictException('Somente um rascunho ou uma escala publicada pode iniciar a revisão.');
      }

      let versaoBase: number | undefined;
      let geracaoBase: Record<string, unknown> | undefined;
      if (escala.status === StatusEscala.PUBLICADA) {
        const versao = await this.versoes
          .findOne({ escalaId: escala._id })
          .sort({ numero: -1 })
          .session(session)
          .lean()
          .exec();
        if (!versao) throw new NotFoundException('A escala publicada não possui uma versão oficial disponível.');
        const snapshot = versao.snapshot;
        if (!isSnapshotEscala(snapshot)) {
          throw new ConflictException('O snapshot publicado não possui os dados necessários para iniciar uma revisão.');
        }
        geracaoBase = snapshot.escala?.geracao ?? snapshot.geracao;

        await this.removerConteudo(escala._id, session);
        if (snapshot.plantoes.length > 0) {
          await this.plantoes.insertMany(
            snapshot.plantoes.map((plantao) => ({ ...plantao, escalaId: escala._id })),
            { session },
          );
        }
        if (snapshot.profissionaisRelacionados.length > 0) {
          await this.relacionados.insertMany(snapshot.profissionaisRelacionados, { session });
        }
        versaoBase = versao.numero;
      }

      const revisao = escala.revisao + 1;
      const atualizada = await this.escalas.updateOne(
        { _id: escala._id, status: escala.status, revisao: revisaoEsperada },
        {
          $set: {
            status: StatusEscala.EM_REVISAO,
            ...(geracaoBase === undefined ? {} : { geracao: geracaoBase }),
          },
          $unset: { validacao: 1 },
          $inc: { revisao: 1 },
        },
        { session },
      );
      if (atualizada.matchedCount !== 1) throw new ConflictException('A escala foi atualizada por outra operação.');
      await this.auditoria.registrar(
        [{
          escalaId: escala._id,
          revisao,
          acao: 'revisao_iniciada',
          usuarioId: new Types.ObjectId(usuario.id),
          ...(versaoBase === undefined ? {} : { detalhes: { versaoBase } }),
        }],
        { session },
      );
    });
    return this.obter(id);
  }

  async obterVersaoOficial(id: string) {
    const escala = await this.escalas.findById(id).lean().exec();
    if (!escala) throw new NotFoundException('Escala não encontrada.');
    if (escala.status === StatusEscala.EXCLUIDA || escala.versaoPublicada < 1) {
      throw new NotFoundException('A escala ainda não possui uma versão oficial publicada vigente.');
    }
    const versao = await this.versoes.findOne({ escalaId: escala._id }).sort({ numero: -1 }).lean().exec();
    if (!versao) throw new NotFoundException('A escala ainda não possui uma versão oficial publicada.');
    return {
      versao: {
        numero: versao.numero,
        ano: versao.ano,
        mes: versao.mes,
        publicadoPor: String(versao.publicadoPor),
        publicadoEm: versao.publicadoEm,
        pendenciasConfirmadas: versao.pendenciasConfirmadas,
      },
      snapshot: await this.snapshots.snapshotComVisualizacao(escala, versao.snapshot),
    };
  }

  async validarEscala(id: string, revisaoEsperada: number, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalas.findById(id).session(session).lean().exec();
      if (!escala) throw new NotFoundException('Escala não encontrada.');
      this.conferirRevisao(escala.revisao, revisaoEsperada);
      if (escala.status !== StatusEscala.EM_REVISAO) {
        throw new ConflictException('A escala precisa estar em revisão antes de ser validada.');
      }

      const cobertura = await this.validarEscalaAtual(escala, session);
      const revisao = escala.revisao + 1;
      const validacao = {
        revisao,
        validadoPor: new Types.ObjectId(usuario.id),
        validadoEm: new Date(),
        cobertura,
      };
      const atualizada = await this.escalas.updateOne(
        { _id: escala._id, status: StatusEscala.EM_REVISAO, revisao: revisaoEsperada },
        { $set: { status: StatusEscala.VALIDADA, validacao }, $inc: { revisao: 1 } },
        { session },
      );
      if (atualizada.matchedCount !== 1) throw new ConflictException('A escala foi atualizada por outra operação.');
      await this.auditoria.registrar(
        [{ escalaId: escala._id, revisao, acao: 'escala_validada', usuarioId: new Types.ObjectId(usuario.id), detalhes: { cobertura } }],
        { session },
      );
    });
    return this.obter(id);
  }

  async publicarEscala(id: string, dto: PublicarEscalaDto, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalas.findById(id).session(session).lean().exec();
      if (!escala) throw new NotFoundException('Escala não encontrada.');

      if (escala.status === StatusEscala.PUBLICADA && escala.revisao === dto.revisaoEsperada + 1) return;

      this.conferirRevisao(escala.revisao, dto.revisaoEsperada);
      if (escala.status !== StatusEscala.VALIDADA) {
        throw new ConflictException('A escala precisa estar validada antes de ser publicada.');
      }

      await this.validarEscalaAtual(escala, session);
      const escalaValidada = await this.escalas.findById(escala._id).session(session).lean().exec();
      if (!escalaValidada) throw new NotFoundException('Escala não encontrada.');

      const geracao = (escalaValidada.geracao ?? {}) as {
        pendencias?: unknown[];
        conflitos?: Mensagem[];
        avisos?: Mensagem[];
        cargas?: unknown[];
      };
      const pendencias = geracao.pendencias ?? [];
      const conflitos = geracao.conflitos ?? [];
      const avisos = geracao.avisos ?? [];
      const conflitosBloqueantes = conflitos.filter((item) => !TIPOS_CONFLITO_INFORMATIVO.has(item.tipo));
      if (conflitosBloqueantes.length > 0) {
        throw new UnprocessableEntityException({
          message: 'A escala contém conflitos bloqueantes.',
          erros: conflitosBloqueantes.map((item) => item.motivo),
        });
      }

      const requerConfirmacao = pendencias.length > 0 || conflitos.length > 0 || avisos.length > 0;
      if (requerConfirmacao && !dto.confirmarPendencias) {
        throw new ConflictException({
          message: 'Confirme explicitamente a publicação com as pendências e alertas apresentados.',
          pendencias,
          conflitos,
          avisos,
        });
      }

      const numero = (escalaValidada.versaoPublicada ?? 0) + 1;
      const revisao = escalaValidada.revisao + 1;
      const atualizada = await this.escalas.updateOne(
        { _id: escala._id, status: StatusEscala.VALIDADA, revisao: dto.revisaoEsperada },
        { $set: { status: StatusEscala.PUBLICADA, versaoPublicada: numero }, $inc: { revisao: 1 } },
        { session },
      );
      if (atualizada.matchedCount !== 1) throw new ConflictException('A escala foi atualizada por outra operação.');

      const escalaPublicada = await this.escalas.findById(escala._id).session(session).lean().exec();
      if (!escalaPublicada) throw new NotFoundException('Escala não encontrada.');
      const plantoes = await this.plantoes
        .find({ escalaId: escala._id })
        .sort({ data: 1, horarioInicio: 1 })
        .session(session)
        .lean()
        .exec();
      const idsPlantoes = plantoes.map((plantao) => plantao._id);
      const profissionaisRelacionados = idsPlantoes.length
        ? await this.relacionados.find({ plantaoId: { $in: idsPlantoes } }).session(session).lean().exec()
        : [];
      const snapshot = {
        escala: escalaPublicada,
        plantoes,
        profissionaisRelacionados,
        pendencias,
        conflitos,
        avisos,
        cargas: geracao['cargas'] ?? [],
        visualizacao: await this.snapshots.montarResposta(escalaPublicada, session),
      };
      const versaoAnterior = await this.versoes
        .findOne({ escalaId: escala._id })
        .sort({ numero: -1 })
        .session(session)
        .lean()
        .exec();
      const publicadoEm = new Date();
      const administradorId = await this.administradorDe(usuario.id, session);
      await this.versoes.create(
        [{
          escalaId: escala._id,
          numero,
          mes: escala.mes,
          ano: escala.ano,
          publicadoPor: administradorId,
          publicadoEm,
          snapshot,
          pendenciasConfirmadas: requerConfirmacao && Boolean(dto.confirmarPendencias),
        }],
        { session },
      );
      await this.notificacoesEscala.registrarPublicacao(
        escala._id,
        numero,
        escala.ano,
        escala.mes,
        snapshot,
        versaoAnterior?.snapshot,
        new Types.ObjectId(usuario.id),
        session,
      );
      // Mesma transação da publicação: a tarefa só existe se a versão oficial foi confirmada. Não depende do Google.
      await this.googleAgenda.enfileirar(
        [...profissionaisDoSnapshot(snapshot), ...profissionaisDoSnapshot(versaoAnterior?.snapshot)],
        'publicacao',
        session,
      );
      await this.auditoria.registrar(
        [{
          escalaId: escala._id,
          revisao,
          acao: 'escala_publicada',
          usuarioId: new Types.ObjectId(usuario.id),
          ocorridoEm: publicadoEm,
          detalhes: { numero, pendenciasConfirmadas: requerConfirmacao && Boolean(dto.confirmarPendencias) },
        }],
        { session },
      );
    });
    this.googleAgenda.acionarProcessamento();
    return this.obter(id);
  }

  async listarMeusPlantoes(profissionalId: string) {
    if (!profissionalId) throw new NotFoundException('Profissional autenticado não encontrado.');

    const profissional = await this.profissionais.findById(profissionalId, { _id: 1 }).lean().exec();
    if (!profissional) throw new NotFoundException('Profissional autenticado não encontrado.');

    const vinculos = await this.relacionados
      .find({ profissionalId: profissional._id }, { plantaoId: 1, funcao: 1, lideranca: 1 })
      .lean()
      .exec();
    if (vinculos.length === 0) return { plantoes: [] };

    const agora = new Date();
    const inicio = utcDate(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate());
    const fim = utcDate(agora.getUTCFullYear(), agora.getUTCMonth(), agora.getUTCDate() + 120);
    const periodos = Array.from({ length: 5 }, (_, indice) => {
      const data = utcDate(agora.getUTCFullYear(), agora.getUTCMonth() + indice, 1);
      return { ano: data.getUTCFullYear(), mes: data.getUTCMonth() + 1 };
    }).filter(({ ano, mes }) => utcDate(ano, mes - 1, 1) < fim);
    const escalas = await this.escalas
      .find(
        { status: { $in: [StatusEscala.PUBLICADA, StatusEscala.FINALIZADA] },
          $or: periodos.map(({ ano, mes }) => ({ ano, mes })) },
        { ano: 1, mes: 1 },
      )
      .lean()
      .exec();
    if (escalas.length === 0) return { plantoes: [] };

    const plantoes = await this.plantoes
      .find(
        {
          _id: { $in: vinculos.map((vinculo) => vinculo.plantaoId) },
          escalaId: { $in: escalas.map((escala) => escala._id) },
          data: { $gte: inicio, $lt: fim },
        },
        { escalaId: 1, setorId: 1, data: 1, horarioInicio: 1, horarioFim: 1, duracaoHoras: 1, tipo: 1 },
      )
      .sort({ data: 1, horarioInicio: 1 })
      .limit(50)
      .lean()
      .exec();
    if (plantoes.length === 0) return { plantoes: [] };

    const escalasPorId = new Map(escalas.map((escala) => [String(escala._id), escala]));
    const setores = await this.setores
      .find({ _id: { $in: [...new Map(plantoes.map((plantao) => [String(plantao.setorId), plantao.setorId])).values()] } }, { nome: 1 })
      .lean()
      .exec();
    const setorPorId = new Map(setores.map((setor) => [String(setor._id), setor.nome]));
    const vinculoPorPlantao = new Map(vinculos.map((vinculo) => [String(vinculo.plantaoId), vinculo]));

    return {
      plantoes: plantoes.map((plantao) => {
        const escala = escalasPorId.get(String(plantao.escalaId))!;
        const vinculo = vinculoPorPlantao.get(String(plantao._id))!;
        const setor = setorPorId.get(String(plantao.setorId));
        if (!setor) throw new NotFoundException('Setor do plantão não encontrado.');
        return {
          id: String(plantao._id),
          data: plantao.data,
          setor,
          horarioInicio: plantao.horarioInicio,
          horarioFim: plantao.horarioFim,
          duracaoHoras: plantao.duracaoHoras,
          tipo: plantao.tipo,
          funcao: vinculo.funcao,
          lideranca: vinculo.lideranca,
          escala: { ano: escala.ano, mes: escala.mes },
        };
      }),
    };
  }

  private conferirRevisao(atual: number, esperada: number) {
    if (atual !== esperada) {
      throw new ConflictException('A escala foi atualizada desde a última consulta. Recarregue os dados antes de continuar.');
    }
  }

  private async validarEscalaAtual(escala: Escala & { _id: Types.ObjectId }, session: ClientSession) {
    const plantoes = await this.plantoes.find({ escalaId: escala._id }).session(session).lean().exec();
    const idsPlantoes = plantoes.map((item) => item._id);
    const vinculos = idsPlantoes.length
      ? await this.relacionados.find({ plantaoId: { $in: idsPlantoes } }).session(session).lean().exec()
      : [];
    const idsProfissionais = [...new Map(vinculos.map((item) => [String(item.profissionalId), item.profissionalId])).values()];
    const profissionaisDocs = idsProfissionais.length
      ? await this.profissionais.find({ _id: { $in: idsProfissionais } }).session(session).lean().exec()
      : [];
    if (profissionaisDocs.length !== idsProfissionais.length) {
      throw new UnprocessableEntityException({ message: 'A escala contém profissional inexistente.', erros: ['Corrija as alocações antes da validação.'] });
    }
    const nomes = await this.nomesDosUsuarios(profissionaisDocs.map((item) => item.usuarioId));
    const profissionais = new Map(
      profissionaisDocs.map((item) => [
        String(item._id),
        {
          id: String(item._id),
          nome: nomes.get(String(item.usuarioId)) ?? String(item._id),
          formacao: item.formacao,
          tipoVinculo: item.tipoVinculo,
          status: item.status,
          setorId: item.setorId ? String(item.setorId) : null,
        },
      ]),
    );
    const plantaoPorId = new Map(plantoes.map((item) => [String(item._id), item]));
    const errosSetor = errosSetorFixo(
      vinculos.flatMap((vinculo) => {
        const plantao = plantaoPorId.get(String(vinculo.plantaoId));
        const profissional = profissionais.get(String(vinculo.profissionalId));
        return plantao && profissional ? [{ profissionalId: profissional.id, profissional: profissional.nome, setorId: String(plantao.setorId), tipoVinculo: profissional.tipoVinculo }] : [];
      }),
      new Map([...profissionais].map(([id, perfil]) => [id, perfil.setorId])),
    );
    if (errosSetor.length > 0) throw new UnprocessableEntityException({ message: 'A escala contém alocações fora do setor fixo dos profissionais.', erros: errosSetor });
    const alocacoes: AlocacaoPlantaoValidacao[] = vinculos.flatMap((vinculo) => {
      const plantao = plantaoPorId.get(String(vinculo.plantaoId));
      const profissional = profissionais.get(String(vinculo.profissionalId));
      if (!plantao || !profissional) return [];
      return [{
        profissional,
        funcao: vinculo.funcao as AlocacaoPlantaoValidacao['funcao'],
        data: plantao.data,
        horarioInicio: plantao.horarioInicio,
        duracaoHoras: plantao.duracaoHoras,
        ...origemDaAlocacao(vinculo, plantao.tipo),
      }];
    });
    const inicioMes = utcDate(escala.ano, escala.mes - 1, 1);
    const fimMes = utcDate(escala.ano, escala.mes - 1, diasDoMes(escala.ano, escala.mes), 23, 59, 59, 999);
    const restricoes = idsProfissionais.length
      ? await this.restricoes
          .find({ profissionalId: { $in: idsProfissionais }, inicio: { $lte: fimMes }, fim: { $gte: inicioMes } })
          .session(session)
          .lean()
          .exec()
      : [];
    const geracao = (escala.geracao ?? {}) as { configuracao?: ConfiguracaoVigente };
    const configuracao =
      geracao.configuracao ?? ((await this.configuracoes.consultar(escala.ano, escala.mes)) as ConfiguracaoVigente);
    const erros = validarAlocacoesPlantao({
      ano: escala.ano,
      mes: escala.mes,
      configuracao,
      restricoes: restricoes.map((item) => ({
        profissionalId: String(item.profissionalId),
        tipo: item.tipo,
        inicio: item.inicio,
        fim: item.fim,
        diaSemana: item.diaSemana,
      })),
      anteriores: await this.plantoesDosMesesAdjacentes(escala.ano, escala.mes, inicioMes, session),
      existentes: [],
      candidatas: alocacoes,
      aceitarEmergencias: true,
    });
    if (erros.length > 0) throw new UnprocessableEntityException({ message: 'A escala contém conflitos bloqueantes.', erros });
    return this.atualizarPendenciasCobertura(escala, session);
  }

  async incluirPlantao(escalaId: string, dto: PlantaoDto, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalaEditavel(escalaId, dto.revisaoEsperada, session);
      await protegerAgendas(this.connection, session, dto.equipe.map((item) => new Types.ObjectId(item.profissionalId)));
      await this.validarPlantao(escala, dto, session);
      const preparadas = await this.prepararLote(escala, [dto], session);
      await this.exigirReconhecimentoCobertura(escala, preparadas, session);

      const plantaoId = preparadas[0].plantaoId;
      await this.plantoes.create(
        [
          {
            _id: plantaoId,
            escalaId: escala._id,
            setorId: preparadas[0].setorId,
            data: preparadas[0].data,
            horarioInicio: preparadas[0].horarioInicio,
            horarioFim: preparadas[0].horarioFim,
            duracaoHoras: preparadas[0].duracaoHoras,
            tipo: dto.tipo,
            motivo: dto.motivo,
            observacao: dto.observacao,
          },
        ],
        { session },
      );
      await this.relacionados.insertMany(
        dto.equipe.map((item) => ({
          plantaoId,
          profissionalId: new Types.ObjectId(item.profissionalId),
          funcao: item.funcao,
          lideranca: item.lideranca ?? false,
          origemCobertura: item.origemCobertura ?? OrigemCobertura.REGULAR,
        })),
        { session },
      );
      await this.registrarEdicao(escala, usuario, 'plantao_adicionado', plantaoId, session, dto.coberturaReconhecida);
      await this.atualizarPendenciasCobertura(escala, session);
    });
    return this.obter(escalaId);
  }

  async validarLotePlantoes(escalaId: string, dto: LotePlantoesDto) {
    return executarTransacao(this.connection, async (session) => {
      const escala = await this.escalaEditavel(escalaId, dto.revisaoEsperada, session);
      const preparadas = await this.prepararLote(escala, dto.alteracoes, session);
      const erros = await this.errosDoLote(escala, dto.alteracoes, session, preparadas);
      const conflitosForcados = dto.forcarConflitos ? erros.filter(conflitoEmergencialPodeSerForcado) : [];
      const errosBloqueantes = dto.forcarConflitos ? erros.filter((erro) => !conflitoEmergencialPodeSerForcado(erro)) : erros;
      const { cobertura, pendencias } = await this.coberturaProjetadaLote(escala, preparadas, session);
      return {
        revisao: escala.revisao,
        valida: errosBloqueantes.length === 0,
        erros: errosBloqueantes,
        conflitosForcados,
        cobertura,
        pendencias,
        requerConfirmacaoCobertura: pendencias.length > 0,
      };
    });
  }

  async salvarLotePlantoes(escalaId: string, dto: LotePlantoesDto, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalaEditavel(escalaId, dto.revisaoEsperada, session);
      const idsExistentes = dto.alteracoes.flatMap((item) => item.plantaoId ? [new Types.ObjectId(item.plantaoId)] : []);
      const vinculosExistentes = await this.relacionados.find({ plantaoId: { $in: idsExistentes } }).select('profissionalId').session(session).lean().exec();
      await protegerAgendas(this.connection, session, [
        ...vinculosExistentes.map((item) => item.profissionalId),
        ...dto.alteracoes.flatMap((item) => item.equipe.map((profissional) => new Types.ObjectId(profissional.profissionalId))),
      ]);
      const preparadas = await this.prepararLote(escala, dto.alteracoes, session);
      const erros = await this.errosDoLote(escala, dto.alteracoes, session, preparadas);
      const errosBloqueantes = dto.forcarConflitos ? erros.filter((erro) => !conflitoEmergencialPodeSerForcado(erro)) : erros;
      if (errosBloqueantes.length > 0) {
        throw new UnprocessableEntityException({ message: 'O lote de plantões viola regras da escala.', erros: errosBloqueantes });
      }
      await this.exigirReconhecimentoCobertura(escala, preparadas, session);
      const forcados = erros.filter(conflitoEmergencialPodeSerForcado);
      const emEmergencia = dto.forcarConflitos && forcados.length > 0
        ? await this.profissionaisCitados(preparadas.flatMap((item) => item.dto.equipe.map((membro) => membro.profissionalId)), forcados, session)
        : new Set<string>();

      const originais = await this.plantoes.find({ escalaId: escala._id }).session(session).lean().exec();
      const originalPorId = new Map(originais.map((plantao) => [String(plantao._id), plantao]));

      for (const item of preparadas) {
        const original = originalPorId.get(String(item.plantaoId));
        if (item.novo) {
          await this.plantoes.create(
            [{
              _id: item.plantaoId,
              escalaId: escala._id,
              setorId: item.setorId,
              data: item.data,
              horarioInicio: item.horarioInicio,
              horarioFim: item.horarioFim,
              duracaoHoras: item.duracaoHoras,
              tipo: item.dto.tipo,
              motivo: item.dto.motivo,
              observacao: item.dto.observacao,
            }],
            { session },
          );
        } else {
          const atualizada = await this.plantoes.updateOne(
            { _id: item.plantaoId, escalaId: escala._id },
            {
              $set: {
                setorId: item.setorId,
                data: item.data,
                horarioInicio: item.horarioInicio,
                horarioFim: item.horarioFim,
                duracaoHoras: item.duracaoHoras,
                tipo: item.dto.tipo,
                ...(item.dto.motivo === undefined ? {} : { motivo: item.dto.motivo }),
                ...(item.dto.observacao === undefined ? {} : { observacao: item.dto.observacao }),
              },
            },
            { session },
          );
          if (atualizada.matchedCount !== 1) throw new ConflictException('Um plantão do lote foi alterado por outra operação.');
        }

        await this.substituirEquipe(item.plantaoId, item.dto.equipe, session, this.mesmoHorario(original, item), emEmergencia);
      }

      await this.registrarEdicaoLote(escala, usuario, preparadas, session);
      await this.atualizarPendenciasCobertura(
        {
          ...escala,
          status: escala.status === StatusEscala.VALIDADA ? StatusEscala.EM_REVISAO : escala.status,
          revisao: escala.revisao + 1,
        },
        session,
      );
    });
    return this.obter(escalaId);
  }

  async editarPlantao(escalaId: string, plantaoId: string, dto: PlantaoDto, usuario: UsuarioAutenticado) {
    await executarTransacao(this.connection, async (session) => {
      const escala = await this.escalaEditavel(escalaId, dto.revisaoEsperada, session);
      const plantao = await this.plantoes.findOne({ _id: plantaoId, escalaId: escala._id }).session(session).lean().exec();
      if (!plantao) throw new NotFoundException('Plantão não encontrado nesta escala.');
      const vinculosExistentes = await this.relacionados.find({ plantaoId: plantao._id }).select('profissionalId').session(session).lean().exec();
      await protegerAgendas(this.connection, session, [
        ...vinculosExistentes.map((item) => item.profissionalId),
        ...dto.equipe.map((item) => new Types.ObjectId(item.profissionalId)),
      ]);
      await this.validarPlantao(escala, dto, session, plantao._id);
      const preparadas = await this.prepararLote(escala, [{ ...dto, plantaoId }], session);
      const preparada = preparadas[0];
      await this.plantoes.updateOne(
        { _id: plantao._id, escalaId: escala._id },
        {
          $set: {
            setorId: preparada.setorId,
            data: preparada.data,
            horarioInicio: preparada.horarioInicio,
            horarioFim: preparada.horarioFim,
            duracaoHoras: preparada.duracaoHoras,
            tipo: dto.tipo,
            ...(dto.motivo === undefined ? {} : { motivo: dto.motivo }),
            ...(dto.observacao === undefined ? {} : { observacao: dto.observacao }),
          },
        },
        { session },
      );
      await this.substituirEquipe(plantao._id, dto.equipe, session, this.mesmoHorario(plantao, preparada));
      await this.registrarEdicao(escala, usuario, 'plantao_editado', plantao._id, session, dto.coberturaReconhecida);
      await this.atualizarPendenciasCobertura(escala, session);
    });
    return this.obter(escalaId);
  }

  private mesmoHorario(
    original: Pick<Plantao, 'setorId' | 'data' | 'horarioInicio' | 'duracaoHoras'> | undefined,
    alterado: AlteracaoPlantaoPreparada,
  ): boolean {
    return original !== undefined &&
      String(original.setorId) === String(alterado.setorId) &&
      new Date(original.data).getTime() === alterado.data.getTime() &&
      original.horarioInicio === alterado.horarioInicio &&
      original.duracaoHoras === alterado.duracaoHoras;
  }

  /**
   * Regrava a equipe preservando o extra programado e a emergência confirmada de quem permanece.
   * O id do vínculo só é mantido se o plantão não mudou: um id novo faz operações concorrentes revalidarem a agenda.
   */
  private async substituirEquipe(
    plantaoId: Types.ObjectId,
    equipe: PlantaoDto['equipe'],
    session: ClientSession,
    manterIds: boolean,
    emEmergencia: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const atuais = await this.relacionados.find({ plantaoId }).session(session).lean().exec();
    const atualPorProfissional = new Map(atuais.map((item) => [String(item.profissionalId), item]));
    const mantidos = new Set(equipe.map((item) => item.profissionalId));
    const extrasRetirados = atuais.flatMap((item) =>
      item.extraProgramadoId && !mantidos.has(String(item.profissionalId)) ? [item.extraProgramadoId] : [],
    );
    await this.relacionados.deleteMany({ plantaoId }, { session });
    const inseridos = await this.relacionados.insertMany(
      equipe.map((item) => {
        const atual = atualPorProfissional.get(item.profissionalId);
        return {
          ...(atual && manterIds ? { _id: atual._id } : {}),
          plantaoId,
          profissionalId: new Types.ObjectId(item.profissionalId),
          funcao: item.funcao,
          lideranca: item.lideranca ?? false,
          origemCobertura: item.origemCobertura ?? OrigemCobertura.REGULAR,
          ...(atual?.extraProgramadoId ? { extraProgramadoId: atual.extraProgramadoId } : {}),
          emergencia: atual?.emergencia === true || emEmergencia.has(item.profissionalId),
        };
      }),
      { session },
    );
    if (!manterIds) {
      for (const vinculo of inseridos.filter((item) => item.extraProgramadoId)) {
        await this.extrasProgramados.updateOne(
          { _id: vinculo.extraProgramadoId },
          { $set: { plantaoProfissionalId: vinculo._id }, $inc: { revisao: 1 } },
          { session },
        );
      }
    }
    // Quem saiu da escala deixa o extra programado pendente, para poder ser aplicado de novo ou cancelado.
    if (extrasRetirados.length > 0) {
      await this.extrasProgramados.updateMany(
        { _id: { $in: extrasRetirados } },
        { $set: { plantaoId: null, plantaoProfissionalId: null }, $inc: { revisao: 1 } },
        { session },
      );
    }
  }

  private async profissionaisCitados(ids: string[], erros: string[], session: ClientSession): Promise<Set<string>> {
    const docs = await this.profissionais.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) } }).session(session).lean().exec();
    const nomes = await this.nomesDosUsuarios(docs.map((item) => item.usuarioId), session);
    return new Set(
      docs.flatMap((item) => {
        const nome = nomes.get(String(item.usuarioId)) ?? String(item._id);
        return erros.some((erro) => erro.startsWith(`${nome} `)) ? [String(item._id)] : [];
      }),
    );
  }

  private async exigirReconhecimentoCobertura(
    escala: Escala & { _id: Types.ObjectId },
    preparadas: AlteracaoPlantaoPreparada[],
    session: ClientSession,
  ) {
    const { pendencias } = await this.coberturaProjetadaLote(escala, preparadas, session);
    if (pendencias.length > 0 && preparadas.some((item) => item.dto.coberturaReconhecida !== true)) {
      throw new UnprocessableEntityException({
        message: 'Reconheça as pendências de cobertura antes de salvar o plantão.',
        erros: ['A cobertura está abaixo dos quantitativos mínimos configurados.'],
      });
    }
  }

  private async escalaEditavel(id: string, revisaoEsperada: number, session: ClientSession) {
    const escala = await this.escalas.findById(id).session(session).lean().exec();
    if (!escala) throw new NotFoundException('Escala não encontrada.');
    this.conferirRevisao(escala.revisao, revisaoEsperada);
    if (escala.status === StatusEscala.PUBLICADA || escala.status === StatusEscala.FINALIZADA) {
      throw new ConflictException('Escalas publicadas ou finalizadas não podem ser alteradas diretamente.');
    }
    return escala;
  }

  private async validarPlantao(
    escala: Escala & { _id: Types.ObjectId },
    dto: PlantaoDto,
    session: ClientSession,
    ignorarPlantaoId?: Types.ObjectId,
  ): Promise<void> {
    const lideres = dto.equipe.filter((item) => item.lideranca);
    if (lideres.length > 1 || lideres.some((item) => item.funcao !== 'enfermeiro')) {
      throw new UnprocessableEntityException({
        message: 'O plantão pode ter somente um enfermeiro chefe, que deve fazer parte da equipe.',
      });
    }
    if (lideres.length > 0 && dto.opcao === '12n') {
      throw new UnprocessableEntityException({ message: 'O enfermeiro chefe deve ser um enfermeiro de plantão de 24h ou de 12h diurno.' });
    }
    if (!dto.data.startsWith(`${escala.ano}-${String(escala.mes).padStart(2, '0')}-`)) {
      throw new UnprocessableEntityException({ message: 'A data do plantão deve pertencer ao período da escala.' });
    }
    const data = new Date(`${dto.data}T00:00:00.000Z`);
    const fimMes = utcDate(escala.ano, escala.mes - 1, diasDoMes(escala.ano, escala.mes), 23, 59, 59, 999);
    const inicioMes = utcDate(escala.ano, escala.mes - 1, 1);
    const setor = await this.setores.findOne({ _id: dto.setorId, ativo: true }).session(session).lean().exec();
    if (!setor) throw new NotFoundException('Setor ativo não encontrado.');
    if (lideres.length > 0 && setor.nome.trim().toLocaleLowerCase('pt-BR') !== 'internamento') {
      throw new UnprocessableEntityException({ message: 'O chefe geral do plantão deve pertencer ao setor Internamento.' });
    }

    const idsProfissionais = dto.equipe.map((item) => new Types.ObjectId(item.profissionalId));
    const profissionaisDocs = await this.profissionais.find({ _id: { $in: idsProfissionais } }).session(session).lean().exec();
    if (profissionaisDocs.length !== idsProfissionais.length) throw new NotFoundException('Um ou mais profissionais não foram encontrados.');
    const nomes = await this.nomesDosUsuarios(profissionaisDocs.map((p) => p.usuarioId));
    const profissionais = new Map<string, ProfissionalEntrada>(
      profissionaisDocs.map((p) => [
        String(p._id),
        {
          id: String(p._id),
          nome: nomes.get(String(p.usuarioId)) ?? String(p._id),
          formacao: p.formacao,
          tipoVinculo: p.tipoVinculo,
          status: p.status,
          setorId: p.setorId ? String(p.setorId) : null,
        },
      ]),
    );
    const errosSetor = errosSetorFixo(
      dto.equipe.map((item) => ({ profissionalId: item.profissionalId, profissional: profissionais.get(item.profissionalId)?.nome, setorId: dto.setorId, tipoVinculo: profissionais.get(item.profissionalId)?.tipoVinculo })),
      new Map([...profissionais].map(([id, perfil]) => [id, perfil.setorId])),
      new Map([
        [String(setor._id), setor.nome],
        ...(
          await this.setores
            .find({ _id: { $in: profissionaisDocs.flatMap((p) => (p.setorId ? [p.setorId] : [])) } }, { nome: 1 })
            .session(session)
            .lean()
            .exec()
        ).map((outro): [string, string] => [String(outro._id), outro.nome]),
      ]),
    );
    if (errosSetor.length > 0) throw new UnprocessableEntityException({ message: 'O plantão viola o setor fixo dos profissionais.', erros: errosSetor });

    const idsPlantoes = await this.plantoes
      .find({ escalaId: escala._id, ...(ignorarPlantaoId ? { _id: { $ne: ignorarPlantaoId } } : {}) }, { _id: 1 })
      .session(session)
      .lean()
      .exec();
    const idsAtuais = idsPlantoes.map((item) => item._id);
    const [plantoesAtuais, vinculosAtuais] = await Promise.all([
      this.plantoes.find({ _id: { $in: idsAtuais } }).session(session).lean().exec(),
      idsAtuais.length
        ? this.relacionados.find({ plantaoId: { $in: idsAtuais }, profissionalId: { $in: idsProfissionais } }).session(session).lean().exec()
        : Promise.resolve([]),
    ]);
    const plantaoPorId = new Map(plantoesAtuais.map((item) => [String(item._id), item]));
    const existentes: AlocacaoPlantaoValidacao[] = vinculosAtuais.flatMap((vinculo) => {
      const plantaoAtual = plantaoPorId.get(String(vinculo.plantaoId));
      const perfil = profissionais.get(String(vinculo.profissionalId));
      if (!plantaoAtual || !perfil) return [];
      return [{
        profissional: perfil,
        funcao: vinculo.funcao as AlocacaoPlantaoValidacao['funcao'],
        data: plantaoAtual.data,
        horarioInicio: plantaoAtual.horarioInicio,
        duracaoHoras: plantaoAtual.duracaoHoras,
        ...origemDaAlocacao(vinculo, plantaoAtual.tipo),
      }];
    });

    const restricoes = await this.restricoes
      .find({ profissionalId: { $in: idsProfissionais }, inicio: { $lte: fimMes }, fim: { $gte: inicioMes } })
      .session(session)
      .lean()
      .exec();
    const geracao = (escala.geracao ?? {}) as { configuracao?: ConfiguracaoVigente };
    const configuracao =
      geracao.configuracao ?? ((await this.configuracoes.consultar(escala.ano, escala.mes)) as ConfiguracaoVigente);
    const horario = HORARIOS[dto.opcao];
    const candidatas: AlocacaoPlantaoValidacao[] = dto.equipe.map((item) => ({
      profissional: profissionais.get(item.profissionalId)!,
      funcao: item.funcao,
      data,
      horarioInicio: horario.inicio,
      duracaoHoras: horario.horas,
      tipo: dto.tipo,
    }));
    const anteriores = await this.plantoesDosMesesAdjacentes(escala.ano, escala.mes, inicioMes, session);
    const erros = validarAlocacoesPlantao({
      ano: escala.ano,
      mes: escala.mes,
      configuracao,
      restricoes: restricoes.map((item) => ({
        profissionalId: String(item.profissionalId),
        tipo: item.tipo,
        inicio: item.inicio,
        fim: item.fim,
        diaSemana: item.diaSemana,
      })),
      anteriores,
      existentes,
      candidatas,
    });
    if (erros.length > 0) throw new UnprocessableEntityException({ message: 'O plantão viola regras da escala.', erros });
  }

  private async errosDoLote(
    escala: Escala & { _id: Types.ObjectId },
    alteracoes: PlantaoAlteracaoDto[],
    session: ClientSession,
    lotePreparado?: AlteracaoPlantaoPreparada[],
  ): Promise<string[]> {
    const preparadas = lotePreparado ?? (await this.prepararLote(escala, alteracoes, session));
    const idsPlantoes = await this.plantoes.find({ escalaId: escala._id }, { _id: 1 }).session(session).lean().exec();
    const idsExistentes = idsPlantoes.map((item) => item._id);
    const plantoes = idsExistentes.length
      ? await this.plantoes.find({ _id: { $in: idsExistentes } }).session(session).lean().exec()
      : [];
    const vinculos = idsExistentes.length
      ? await this.relacionados.find({ plantaoId: { $in: idsExistentes } }).session(session).lean().exec()
      : [];
    const preparadasPorId = new Map(preparadas.map((item) => [String(item.plantaoId), item]));
    const vinculosPorPlantao = new Map<string, typeof vinculos>();
    for (const vinculo of vinculos) {
      const idPlantao = String(vinculo.plantaoId);
      vinculosPorPlantao.set(idPlantao, [...(vinculosPorPlantao.get(idPlantao) ?? []), vinculo]);
    }

    const alocacoesOrigem: {
      profissionalId: string;
      funcao: AlocacaoPlantaoValidacao['funcao'];
      data: Date;
      horarioInicio: string;
      duracaoHoras: number;
      tipo: TipoPlantao;
      extraProgramado?: boolean;
      emergencia?: boolean;
    }[] = [];
    const alocacoesAntes: typeof alocacoesOrigem = [];
    for (const plantao of plantoes) {
      const idPlantao = String(plantao._id);
      const alteracao = preparadasPorId.get(idPlantao);
      const vinculosOriginais = vinculosPorPlantao.get(idPlantao) ?? [];
      for (const vinculo of vinculosOriginais) {
        alocacoesAntes.push({
          profissionalId: String(vinculo.profissionalId),
          funcao: vinculo.funcao as AlocacaoPlantaoValidacao['funcao'],
          data: plantao.data,
          horarioInicio: plantao.horarioInicio,
          duracaoHoras: plantao.duracaoHoras,
          ...origemDaAlocacao(vinculo, plantao.tipo),
        });
      }
      if (alteracao) {
        for (const profissional of alteracao.dto.equipe) {
          alocacoesOrigem.push({
            profissionalId: profissional.profissionalId,
            funcao: profissional.funcao as AlocacaoPlantaoValidacao['funcao'],
            data: alteracao.data,
            horarioInicio: alteracao.horarioInicio,
            duracaoHoras: alteracao.duracaoHoras,
            ...origemDaAlocacao(
              vinculosOriginais.find((item) => String(item.profissionalId) === profissional.profissionalId) ?? {},
              alteracao.dto.tipo,
            ),
          });
        }
        continue;
      }
      for (const vinculo of vinculosOriginais) {
        alocacoesOrigem.push({
          profissionalId: String(vinculo.profissionalId),
          funcao: vinculo.funcao as AlocacaoPlantaoValidacao['funcao'],
          data: plantao.data,
          horarioInicio: plantao.horarioInicio,
          duracaoHoras: plantao.duracaoHoras,
          ...origemDaAlocacao(vinculo, plantao.tipo),
        });
      }
    }
    for (const item of preparadas.filter((alteracao) => alteracao.novo)) {
      for (const profissional of item.dto.equipe) {
        alocacoesOrigem.push({
          profissionalId: profissional.profissionalId,
          funcao: profissional.funcao as AlocacaoPlantaoValidacao['funcao'],
          data: item.data,
          horarioInicio: item.horarioInicio,
          duracaoHoras: item.duracaoHoras,
          tipo: item.dto.tipo,
        });
      }
    }

    const profissionaisAfetados = new Set(preparadas.flatMap((item) => item.dto.equipe.map((membro) => membro.profissionalId)));
    for (const alteracao of preparadas.filter((item) => !item.novo)) {
      for (const vinculo of vinculosPorPlantao.get(String(alteracao.plantaoId)) ?? []) {
        profissionaisAfetados.add(String(vinculo.profissionalId));
      }
    }
    const idsProfissionais = [...new Set([
      ...alocacoesOrigem.map((item) => item.profissionalId),
      ...[...profissionaisAfetados].filter((id) => alocacoesAntes.some((item) => item.profissionalId === id)),
    ])];
    const profissionaisDocs = idsProfissionais.length
      ? await this.profissionais.find({ _id: { $in: idsProfissionais.map((id) => new Types.ObjectId(id)) } }).session(session).lean().exec()
      : [];
    if (profissionaisDocs.length !== idsProfissionais.length) {
      throw new NotFoundException('Um ou mais profissionais do lote não foram encontrados.');
    }
    const nomes = await this.nomesDosUsuarios(profissionaisDocs.map((item) => item.usuarioId), session);
    const profissionalPorId = new Map(
      profissionaisDocs.map((item) => [
        String(item._id),
        {
          id: String(item._id),
          nome: nomes.get(String(item.usuarioId)) ?? String(item._id),
          formacao: item.formacao,
          tipoVinculo: item.tipoVinculo,
          status: item.status,
          setorId: item.setorId ? String(item.setorId) : null,
        },
      ]),
    );
    const idsSetoresNomeados = [
      ...preparadas.map((item) => item.setorId),
      ...profissionaisDocs.flatMap((item) => (item.setorId ? [item.setorId] : [])),
    ];
    const setoresDoLote = await this.setores.find({ _id: { $in: idsSetoresNomeados } }, { nome: 1 }).session(session).lean().exec();
    const errosSetor = errosSetorFixo(
      preparadas.flatMap((item) => item.dto.equipe.map((membro) => ({
        profissionalId: membro.profissionalId,
        profissional: profissionalPorId.get(membro.profissionalId)?.nome,
        setorId: String(item.setorId),
        tipoVinculo: profissionalPorId.get(membro.profissionalId)?.tipoVinculo,
      }))),
      new Map([...profissionalPorId].map(([id, perfil]) => [id, perfil.setorId])),
      new Map(setoresDoLote.map((setor) => [String(setor._id), setor.nome])),
    );
    if (errosSetor.length > 0) return errosSetor;
    const inicioMes = utcDate(escala.ano, escala.mes - 1, 1);
    const fimMes = utcDate(escala.ano, escala.mes - 1, diasDoMes(escala.ano, escala.mes), 23, 59, 59, 999);
    const restricoes = idsProfissionais.length
      ? await this.restricoes
          .find({
            profissionalId: { $in: idsProfissionais.map((id) => new Types.ObjectId(id)) },
            inicio: { $lte: fimMes },
            fim: { $gte: inicioMes },
          })
          .session(session)
          .lean()
          .exec()
      : [];
    const geracao = (escala.geracao ?? {}) as { configuracao?: ConfiguracaoVigente };
    const configuracao =
      geracao.configuracao ?? ((await this.configuracoes.consultar(escala.ano, escala.mes)) as ConfiguracaoVigente);
    const candidatas: AlocacaoPlantaoValidacao[] = alocacoesOrigem.map((item) => ({
      ...item,
      profissional: profissionalPorId.get(item.profissionalId)!,
    }));
    const validacao = {
      ano: escala.ano,
      mes: escala.mes,
      configuracao,
      restricoes: restricoes.map((item) => ({
        profissionalId: String(item.profissionalId),
        tipo: item.tipo,
        inicio: item.inicio,
        fim: item.fim,
        diaSemana: item.diaSemana,
      })),
      anteriores: await this.plantoesDosMesesAdjacentes(escala.ano, escala.mes, inicioMes, session),
      existentes: [],
      foco: profissionaisAfetados,
    };
    const errosAnteriores = validarAlocacoesPlantao({
      ...validacao,
      candidatas: alocacoesAntes.map((item) => ({ ...item, profissional: profissionalPorId.get(item.profissionalId)! })),
    });
    const errosProjetados = validarAlocacoesPlantao({ ...validacao, candidatas });
    const existentes = new Set(errosAnteriores);
    return errosProjetados.filter((erro) => !existentes.has(erro));
  }

  private async prepararLote(
    escala: Escala & { _id: Types.ObjectId },
    alteracoes: PlantaoAlteracaoDto[],
    session: ClientSession,
  ): Promise<AlteracaoPlantaoPreparada[]> {
    const plantoesAtuais = await this.plantoes.find({ escalaId: escala._id }).session(session).lean().exec();
    const plantaoPorId = new Map(plantoesAtuais.map((item) => [String(item._id), item]));
    const idsAlterados = new Set<string>();
    const preparadas = alteracoes.map((dto): AlteracaoPlantaoPreparada => {
      const lideres = dto.equipe.filter((item) => item.lideranca);
      if (lideres.length > 1 || lideres.some((item) => item.funcao !== 'enfermeiro')) {
        throw new UnprocessableEntityException({
          message: 'O plantão pode ter somente um enfermeiro chefe, que deve fazer parte da equipe.',
        });
      }
      if (lideres.length > 0 && dto.opcao === '12n') {
        throw new UnprocessableEntityException({ message: 'O enfermeiro chefe deve ser um enfermeiro de plantão de 24h ou de 12h diurno.' });
      }
      if (!dto.data.startsWith(`${escala.ano}-${String(escala.mes).padStart(2, '0')}-`)) {
        throw new UnprocessableEntityException({ message: 'A data do plantão deve pertencer ao período da escala.' });
      }
      const plantaoAtual = dto.plantaoId ? plantaoPorId.get(dto.plantaoId) : undefined;
      if (dto.plantaoId && !plantaoAtual) throw new NotFoundException('Plantão não encontrado nesta escala.');
      if (dto.plantaoId && idsAlterados.has(dto.plantaoId)) {
        throw new UnprocessableEntityException({ message: 'O lote não pode alterar o mesmo plantão mais de uma vez.' });
      }
      if (dto.plantaoId) idsAlterados.add(dto.plantaoId);
      const horario = HORARIOS[dto.opcao];
      return {
        dto,
        plantaoId: dto.plantaoId ? new Types.ObjectId(dto.plantaoId) : new Types.ObjectId(),
        novo: !dto.plantaoId,
        setorId: new Types.ObjectId(dto.setorId),
        data: new Date(`${dto.data}T00:00:00.000Z`),
        horarioInicio: horario.inicio,
        horarioFim: horario.fim,
        duracaoHoras: horario.horas,
      };
    });
    const idsSetores = [...new Set(preparadas.map((item) => String(item.setorId)))];
    if (idsSetores.length > 0) {
      const setores = await this.setores
        .find({ _id: { $in: idsSetores.map((id) => new Types.ObjectId(id)) }, ativo: true })
        .session(session)
        .lean()
        .exec();
      if (setores.length !== idsSetores.length) throw new NotFoundException('Um ou mais setores ativos não foram encontrados.');
      const setorPorId = new Map(setores.map((setor) => [String(setor._id), setor]));
      if (preparadas.some((item) => item.dto.equipe.some((membro) => membro.lideranca) &&
        setorPorId.get(String(item.setorId))?.nome.trim().toLocaleLowerCase('pt-BR') !== 'internamento')) {
        throw new UnprocessableEntityException({ message: 'O chefe geral do plantão deve pertencer ao setor Internamento.' });
      }
    }
    return preparadas;
  }

  private async registrarEdicao(
    escala: Escala & { _id: Types.ObjectId },
    usuario: UsuarioAutenticado,
    acao: string,
    plantaoId: Types.ObjectId,
    session: ClientSession,
    coberturaReconhecida = false,
  ) {
    const status = escala.status === StatusEscala.VALIDADA ? StatusEscala.EM_REVISAO : escala.status;
    const atualizada = await this.escalas.updateOne(
      { _id: escala._id, status: escala.status, revisao: escala.revisao },
      { $set: { status }, $unset: { validacao: 1 }, $inc: { revisao: 1 } },
      { session },
    );
    if (atualizada.matchedCount !== 1) throw new ConflictException('A escala foi alterada por outra operação; atualize os dados e tente novamente.');
    await this.auditoria.registrar(
      [
        {
          escalaId: escala._id,
          revisao: escala.revisao + 1,
          acao,
          usuarioId: new Types.ObjectId(usuario.id),
          detalhes: { plantaoId: String(plantaoId), coberturaReconhecida },
        },
      ],
      { session },
    );
  }

  private async registrarEdicaoLote(
    escala: Escala & { _id: Types.ObjectId },
    usuario: UsuarioAutenticado,
    preparadas: AlteracaoPlantaoPreparada[],
    session: ClientSession,
  ) {
    const status = escala.status === StatusEscala.VALIDADA ? StatusEscala.EM_REVISAO : escala.status;
    const atualizada = await this.escalas.updateOne(
      { _id: escala._id, status: escala.status, revisao: escala.revisao },
      { $set: { status }, $unset: { validacao: 1 }, $inc: { revisao: 1 } },
      { session },
    );
    if (atualizada.matchedCount !== 1) {
      throw new ConflictException('A escala foi alterada por outra operação; atualize os dados e tente novamente.');
    }
    await this.auditoria.registrar(
      [
        {
          escalaId: escala._id,
          revisao: escala.revisao + 1,
          acao: 'plantoes_lote_atualizados',
          usuarioId: new Types.ObjectId(usuario.id),
          detalhes: {
            plantaoIds: preparadas.map((item) => String(item.plantaoId)),
            novos: preparadas.filter((item) => item.novo).length,
            editados: preparadas.filter((item) => !item.novo).length,
            coberturaReconhecida: preparadas.map((item) => ({
              plantaoId: String(item.plantaoId),
              confirmada: item.dto.coberturaReconhecida === true,
            })),
          },
        },
      ],
      { session },
    );
  }

  private async atualizarPendenciasCobertura(
    escala: Escala & { _id: Types.ObjectId },
    session: ClientSession,
  ): Promise<ResumoCobertura> {
    const plantoes = await this.plantoes.find({ escalaId: escala._id }).session(session).lean().exec();
    const idsPlantoes = plantoes.map((item) => item._id);
    const vinculos = idsPlantoes.length
      ? await this.relacionados.find({ plantaoId: { $in: idsPlantoes } }).session(session).lean().exec()
      : [];
    const geracao = (escala.geracao ?? {}) as {
      configuracao?: ConfiguracaoVigente;
      conflitos?: Mensagem[];
      avisos?: Mensagem[];
      escopo?: { setorIds?: string[]; turnos?: ('diurno' | 'noturno')[] };
    };
    const idsSetores = plantoes.map((item) => item.setorId);
    const setores = await this.setores
      .find({
        $or: [
          { ativo: true },
          { _id: { $in: idsSetores } },
          { _id: { $in: (geracao.escopo?.setorIds ?? []).map((id) => new Types.ObjectId(id)) } },
        ],
      })
      .session(session)
      .lean()
      .exec();
    const plantaoPorId = new Map(plantoes.map((item) => [String(item._id), item]));
    const profissionaisDocs = await this.profissionais
      .find({ status: StatusProfissional.ATIVO })
      .session(session)
      .lean()
      .exec();
    const profissionais = new Map(profissionaisDocs.map((item) => [String(item._id), item]));
    const alocacoes = vinculos.flatMap((vinculo) => {
      const plantao = plantaoPorId.get(String(vinculo.plantaoId));
      const profissional = profissionais.get(String(vinculo.profissionalId));
      if (!plantao || !profissional) return [];
      return [{
        profissional: {
          id: String(profissional._id),
          nome: String(profissional._id),
          formacao: profissional.formacao,
          tipoVinculo: profissional.tipoVinculo,
          status: profissional.status,
          subsetorId: profissional.subsetorId ? String(profissional.subsetorId) : null,
        },
        funcao: vinculo.funcao as AlocacaoPlantaoValidacao['funcao'],
        data: plantao.data,
        horarioInicio: plantao.horarioInicio,
        duracaoHoras: plantao.duracaoHoras,
        ...origemDaAlocacao(vinculo, plantao.tipo),
        setorId: String(plantao.setorId),
      }];
    });
    const setorIdsDoEscopo = new Set(geracao.escopo?.setorIds ?? setores.filter((item) => item.ativo).map((item) => String(item._id)));
    for (const plantao of plantoes) setorIdsDoEscopo.add(String(plantao.setorId));
    const turnosDoEscopo = new Set<'diurno' | 'noturno'>(geracao.escopo?.turnos ?? ['diurno', 'noturno']);
    for (const plantao of plantoes) {
      if (plantao.duracaoHoras >= 24) {
        turnosDoEscopo.add('diurno');
        turnosDoEscopo.add('noturno');
      } else {
        turnosDoEscopo.add(plantao.horarioInicio === '07:00' ? 'diurno' : 'noturno');
      }
    }
    const escopoAtualizado = { setorIds: [...setorIdsDoEscopo], turnos: [...turnosDoEscopo] };
    const setoresDoEscopo = setores.filter((item) => setorIdsDoEscopo.has(String(item._id)));
    const setoresComSubsetores = await this.setoresParaCobertura(setoresDoEscopo, session);
    const pendencias = calcularPendenciasCobertura({
      ano: escala.ano,
      mes: escala.mes,
      setores: setoresComSubsetores,
      alocacoes,
    });
    const cobertura = resumirCobertura({
      ano: escala.ano,
      mes: escala.mes,
      setores: setoresComSubsetores,
      pendencias,
    });
    const configuracao =
      geracao.configuracao ?? ((await this.configuracoes.consultar(escala.ano, escala.mes)) as ConfiguracaoVigente);
    const nomes = await this.usuarios
      .find({ _id: { $in: profissionaisDocs.map((item) => item.usuarioId) } }, { nome: 1 })
      .session(session)
      .lean()
      .exec();
    const nomePorUsuario = new Map(nomes.map((item) => [String(item._id), item.nome]));
    const alocacoesPorProfissional = new Map<string, typeof alocacoes>();
    for (const alocacao of alocacoes) {
      const idProfissional = alocacao.profissional.id;
      alocacoesPorProfissional.set(idProfissional, [...(alocacoesPorProfissional.get(idProfissional) ?? []), alocacao]);
    }
    const cargas = profissionaisDocs.map((profissional) => {
      const id = String(profissional._id);
      const atribuidas = alocacoesPorProfissional.get(id) ?? [];
      const carga = configuracao.cargas[chaveCarga(profissional.tipoVinculo, diasDoMes(escala.ano, escala.mes))];
      const esperada = { plantoes24h: carga?.plantoes24h ?? 0, plantoes12h: carga?.plantoes12h ?? 0 };
      const plantoes24h = atribuidas.filter((item) => item.tipo === TipoPlantao.REGULAR && item.duracaoHoras === 24).length;
      const plantoes12h = atribuidas.filter((item) => item.tipo === TipoPlantao.REGULAR && item.duracaoHoras === 12).length;
      const extras = atribuidas.filter((item) => item.tipo === TipoPlantao.EXTRA).length;
      return {
        profissionalId: id,
        profissional: nomePorUsuario.get(String(profissional.usuarioId)) ?? id,
        vinculo: profissional.tipoVinculo,
        esperada,
        atribuida: { plantoes24h, plantoes12h },
        faltam: {
          plantoes24h: Math.max(0, esperada.plantoes24h - plantoes24h),
          plantoes12h: Math.max(0, esperada.plantoes12h - plantoes12h),
        },
        extras,
        limiteExtras: limiteExtrasMensal(profissional.tipoVinculo, configuracao),
      };
    });
    const conflitos = [
      ...(geracao.conflitos ?? []).filter((item) => item.tipo !== 'CARGA_ABAIXO_DO_ESPERADO'),
      ...cargas
        .filter((item) => item.atribuida.plantoes24h < item.esperada.plantoes24h || item.atribuida.plantoes12h < item.esperada.plantoes12h)
        .map((item) => ({
          tipo: 'CARGA_ABAIXO_DO_ESPERADO',
          profissionalId: item.profissionalId,
          profissional: item.profissional,
          motivo: `Faltam ${item.esperada.plantoes24h - item.atribuida.plantoes24h} plantão(ões) de 24h e ${item.esperada.plantoes12h - item.atribuida.plantoes12h} de 12h para a carga esperada do vínculo ${item.vinculo}.`,
        })),
    ];
    const avisos = [
      ...(geracao.avisos ?? []).filter((item) => item.tipo !== 'EXTRAS_ALOCADOS'),
      ...cargas
        .filter((item) => item.extras > item.limiteExtras)
        .map((item) => ({
          tipo: 'EXTRAS_ALOCADOS',
          profissionalId: item.profissionalId,
          profissional: item.profissional,
          motivo: `${item.extras} plantão(ões) extra(s), acima do limite mensal de ${item.limiteExtras}.`,
        })),
    ];
    await this.escalas.updateOne(
      { _id: escala._id },
      {
        $set: {
          'geracao.pendencias': pendencias,
          'geracao.conflitos': conflitos,
          'geracao.avisos': avisos,
          'geracao.cargas': cargas,
          'geracao.escopo': escopoAtualizado,
          'geracao.resumo.alocacoes': vinculos.length,
          'geracao.resumo.vagasDescobertas': pendencias.length,
          'geracao.resumo.extras': cargas.reduce((total, item) => total + item.extras, 0),
          'geracao.resumo.cobertura': cobertura,
        },
      },
      { session },
    );
    return cobertura;
  }

  private async coberturaProjetadaLote(
    escala: Escala & { _id: Types.ObjectId },
    preparadas: AlteracaoPlantaoPreparada[],
    session: ClientSession,
  ): Promise<{ cobertura: ResumoCobertura; pendencias: PendenciaCobertura[] }> {
    const plantoes = await this.plantoes.find({ escalaId: escala._id }).session(session).lean().exec();
    const idsPlantoes = plantoes.map((item) => item._id);
    const vinculos = idsPlantoes.length
      ? await this.relacionados.find({ plantaoId: { $in: idsPlantoes } }).session(session).lean().exec()
      : [];
    const preparadasPorId = new Map(preparadas.map((item) => [String(item.plantaoId), item]));
    const vinculosPorPlantao = new Map<string, typeof vinculos>();
    for (const vinculo of vinculos) {
      const idPlantao = String(vinculo.plantaoId);
      vinculosPorPlantao.set(idPlantao, [...(vinculosPorPlantao.get(idPlantao) ?? []), vinculo]);
    }

    const plantoesProjetados = plantoes.map((plantao) => {
      const idPlantao = String(plantao._id);
      const alteracao = preparadasPorId.get(idPlantao);
      const equipe = alteracao
        ? alteracao.dto.equipe.map((item) => ({
            profissionalId: item.profissionalId,
            funcao: item.funcao as AlocacaoPlantaoValidacao['funcao'],
          }))
        : (vinculosPorPlantao.get(idPlantao) ?? []).map((item) => ({
            profissionalId: String(item.profissionalId),
            funcao: item.funcao as AlocacaoPlantaoValidacao['funcao'],
          }));
      return {
        setorId: String(alteracao?.setorId ?? plantao.setorId),
        data: alteracao?.data ?? plantao.data,
        horarioInicio: alteracao?.horarioInicio ?? plantao.horarioInicio,
        duracaoHoras: alteracao?.duracaoHoras ?? plantao.duracaoHoras,
        tipo: alteracao?.dto.tipo ?? plantao.tipo,
        equipe,
      };
    });
    plantoesProjetados.push(...preparadas.filter((item) => item.novo).map((item) => ({
      setorId: String(item.setorId),
      data: item.data,
      horarioInicio: item.horarioInicio,
      duracaoHoras: item.duracaoHoras,
      tipo: item.dto.tipo,
      equipe: item.dto.equipe.map((profissional) => ({
        profissionalId: profissional.profissionalId,
        funcao: profissional.funcao as AlocacaoPlantaoValidacao['funcao'],
      })),
    })));
    const alocacoesProjetadas = plantoesProjetados.flatMap((plantao) =>
      plantao.equipe.map((profissional) => ({ ...plantao, ...profissional })),
    );

    const profissionaisDocs = alocacoesProjetadas.length
      ? await this.profissionais
          .find({
            _id: { $in: [...new Set(alocacoesProjetadas.map((item) => new Types.ObjectId(item.profissionalId)))] },
            status: StatusProfissional.ATIVO,
          })
          .session(session)
          .lean()
          .exec()
      : [];
    const profissionalPorId = new Map(profissionaisDocs.map((item) => [String(item._id), item]));
    const alocacoes = alocacoesProjetadas.flatMap((item) => {
      const profissional = profissionalPorId.get(item.profissionalId);
      if (!profissional) return [];
      return [{
        ...item,
        profissional: {
          id: String(profissional._id),
          nome: String(profissional._id),
          formacao: profissional.formacao,
          tipoVinculo: profissional.tipoVinculo,
          status: profissional.status,
          subsetorId: profissional.subsetorId ? String(profissional.subsetorId) : null,
        },
      }];
    });

    const geracao = (escala.geracao ?? {}) as {
      escopo?: { setorIds?: string[]; turnos?: ('diurno' | 'noturno')[] };
    };
    const idsSetores = [...new Set([
      ...plantoesProjetados.map((item) => item.setorId),
      ...(geracao.escopo?.setorIds ?? []),
    ])];
    const setores = await this.setores
      .find({
        $or: [
          { ativo: true },
          { _id: { $in: idsSetores.map((id) => new Types.ObjectId(id)) } },
        ],
      })
      .session(session)
      .lean()
      .exec();
    const setorIdsDoEscopo = new Set(geracao.escopo?.setorIds ?? setores.filter((item) => item.ativo).map((item) => String(item._id)));
    for (const plantao of plantoesProjetados) setorIdsDoEscopo.add(plantao.setorId);
    const setoresDoEscopo = setores.filter((item) => setorIdsDoEscopo.has(String(item._id)));
    const setoresComSubsetores = await this.setoresParaCobertura(setoresDoEscopo, session);
    const todasPendencias = calcularPendenciasCobertura({
      ano: escala.ano,
      mes: escala.mes,
      setores: setoresComSubsetores,
      alocacoes,
    });
    const datasSetoresAfetados = new Set<string>();
    for (const alteracao of preparadas) {
      datasSetoresAfetados.add(`${String(alteracao.setorId)}|${alteracao.data.toISOString().slice(0, 10)}`);
      if (!alteracao.novo) {
        const original = plantoes.find((plantao) => String(plantao._id) === String(alteracao.plantaoId));
        if (original) datasSetoresAfetados.add(`${String(original.setorId)}|${new Date(original.data).toISOString().slice(0, 10)}`);
      }
    }
    const pendencias = todasPendencias.filter((item) => datasSetoresAfetados.has(`${item.setorId}|${item.data}`));
    const cobertura = resumirCobertura({ ano: escala.ano, mes: escala.mes, setores: setoresComSubsetores, pendencias: todasPendencias });
    return { cobertura, pendencias };
  }

  private async removerConteudo(escalaId: Types.ObjectId, session: ClientSession) {
    const ids = (await this.plantoes.find({ escalaId }, { _id: 1 }).session(session).lean().exec()).map((p) => p._id);
    if (ids.length > 0) await this.relacionados.deleteMany({ plantaoId: { $in: ids } }, { session });
    await this.plantoes.deleteMany({ escalaId }, { session });
  }

  /** Extras programados pertencentes ao mês da escala não sobrevivem à exclusão dela. */
  private async removerExtrasDoPeriodo(ano: number, mes: number, session: ClientSession) {
    const inicio = `${String(ano).padStart(4, '0')}-${String(mes).padStart(2, '0')}-01`;
    const fim = `${String(ano).padStart(4, '0')}-${String(mes).padStart(2, '0')}-${String(diasDoMes(ano, mes)).padStart(2, '0')}`;
    const extras = await this.extrasProgramados
      .find({ data: { $gte: inicio, $lte: fim } }, { _id: 1 })
      .session(session)
      .lean()
      .exec();
    const ids = extras.map((extra) => extra._id);
    if (ids.length === 0) return;
    await this.relacionados.deleteMany({ extraProgramadoId: { $in: ids } }, { session });
    await this.extrasProgramados.deleteMany({ _id: { $in: ids } }, { session });
  }

  private async setoresParaCobertura(
    setores: { _id: Types.ObjectId; nome: string; plantao24h: { enfermeiros: number; tecnicos: number } }[],
    session?: ClientSession,
  ) {
    const consulta = this.subsetores.find(
      { setorId: { $in: setores.map((setor) => setor._id) }, ativo: true },
      { nome: 1, setorId: 1, plantao24h: 1 },
    );
    if (session) consulta.session(session);
    const subsetores = await consulta.lean().exec();
    return mapearSetoresCobertura(setores, subsetores);
  }

  private async administradorDe(usuarioId: string, session?: ClientSession): Promise<Types.ObjectId> {
    const consulta = this.administradores.findOne({ usuarioId });
    if (session) consulta.session(session);
    const admin = await consulta.lean().exec();
    return admin?._id ?? new Types.ObjectId(usuarioId);
  }

  private async nomesDosUsuarios(ids: Types.ObjectId[], session?: ClientSession): Promise<Map<string, string>> {
    const consulta = this.usuarios.find({ _id: { $in: ids } }, { nome: 1 });
    if (session) consulta.session(session);
    const lista = await consulta.lean().exec();
    return new Map(lista.map((u) => [String(u._id), u.nome]));
  }

  /** Plantões próximos às fronteiras dos meses adjacentes, para validar o descanso. */
  private async plantoesDosMesesAdjacentes(
    ano: number,
    mes: number,
    inicioMes: Date,
    session?: ClientSession,
  ): Promise<PlantaoAnterior[]> {
    const anterior = mes === 1 ? { ano: ano - 1, mes: 12 } : { ano, mes: mes - 1 };
    const seguinte = mes === 12 ? { ano: ano + 1, mes: 1 } : { ano, mes: mes + 1 };
    const periodos = [anterior, seguinte].filter((periodo) => periodo.ano >= 1 && periodo.ano <= 9999);
    const consultaEscala = this.escalas.find({ $or: periodos, status: { $ne: StatusEscala.EXCLUIDA } }, { _id: 1 });
    if (session) consultaEscala.session(session);
    const escalas = await consultaEscala.lean().exec();
    if (!escalas.length) return [];
    const inicioSeguinte = utcDate(ano, mes, 1);
    const consultaPlantoes = this.plantoes.find({
      escalaId: { $in: escalas.map((escala) => escala._id) },
      $or: [
        { data: { $gte: new Date(inicioMes.getTime() - 5 * MS_DIA), $lt: inicioMes } },
        { data: { $gte: inicioSeguinte, $lt: new Date(inicioSeguinte.getTime() + 5 * MS_DIA) } },
      ],
    });
    if (session) consultaPlantoes.session(session);
    const plantoes = await consultaPlantoes.lean().exec();
    if (plantoes.length === 0) return [];
    const consultaVinculos = this.relacionados.find({ plantaoId: { $in: plantoes.map((p) => p._id) } });
    if (session) consultaVinculos.session(session);
    const vinculos = await consultaVinculos.lean().exec();
    const porPlantao = new Map(plantoes.map((p) => [String(p._id), p]));
    return vinculos.map((v) => {
      const p = porPlantao.get(String(v.plantaoId))!;
      const { extraProgramado, emergencia } = origemDaAlocacao(v, p.tipo);
      return { profissionalId: String(v.profissionalId), data: p.data, horarioInicio: p.horarioInicio, duracaoHoras: p.duracaoHoras, extraProgramado, emergencia };
    });
  }

}

import mongoose from "mongoose";
import { jest } from "@jest/globals";
import {
  aplicarMigrations,
  aplicarMigrationsAte,
  type BancoDeTeste,
  iniciarBanco,
  listarMigrations,
} from "./helpers";

describe("Migrations", () => {
  let banco: BancoDeTeste;
  let client: mongoose.mongo.MongoClient;
  let db: mongoose.mongo.Db;

  beforeAll(async () => {
    banco = await iniciarBanco("nurseflow_migrations");
    client = new mongoose.mongo.MongoClient(banco.uri);
    db = client.db();

    // Estado "antigo" (db/mongo/script.js original): sem validators novos.
    await db.collection("setores").insertOne({
      nome: "Bloco A",
      descricao: "Assistência clínica",
      quantMinEnf: 2,
      quantMinTec: 3,
    });
    await db.collection("profissionaisDaSaude").insertOne({
      usuarioId: new mongoose.Types.ObjectId(),
      coren: "COREN-CE 1",
      tipoVinculo: "clt",
      status: "desligado",
      formacao: "tecnico",
      sincronizaAgenda: false,
    });
    const administradorId = new mongoose.Types.ObjectId();
    const escalaId = new mongoose.Types.ObjectId();
    const plantaoId = new mongoose.Types.ObjectId();
    await db.collection("escalas").insertOne({
      _id: escalaId,
      administradorId,
      mes: 10,
      ano: 2026,
      status: "publicada",
      dataCriacao: new Date("2026-09-20T12:00:00.000Z"),
    });
    await db.collection("plantoes").insertOne({
      _id: plantaoId,
      escalaId,
      setorId: new mongoose.Types.ObjectId(),
      data: new Date("2026-10-01T00:00:00.000Z"),
      horarioInicio: "07:00",
      horarioFim: "07:00",
      duracaoHoras: 24,
      tipo: "regular",
    });
    await db.collection("profissionaisRelacionados").insertOne({
      plantaoId,
      profissionalId: new mongoose.Types.ObjectId(),
      funcao: "enfermeiro",
    });
  });

  afterAll(async () => {
    await client?.close();
    await banco?.parar();
  });

  it("há migrations nomeadas com timestamp", () => {
    expect(listarMigrations()).toHaveLength(18);
    expect(listarMigrations()).toContain("20261101000009-restricoes-campos-estruturados.js");
    expect(listarMigrations()).toContain("20261101000010-trocas.js");
    expect(listarMigrations()).toContain("20261119000011-profissionais-setor-fixo.js");
    expect(listarMigrations()).toContain("20261119000012-setores-minimo-plantao-24h.js");
    expect(listarMigrations()).toContain("20261120000013-google-agenda.js");
    expect(listarMigrations()).toContain("20261121000014-subsetores-vinculo-profissionais.js");
    expect(listarMigrations()).toContain("20261122000015-escalas-exclusao-recriacao.js");
    expect(listarMigrations()).toContain("20261129000016-rpa-sem-setor.js");
  });

  it('up: consolida os quantitativos antigos no mínimo por plantão de 24h', async () => {
    await aplicarMigrationsAte(banco.uri, "20261119000011-profissionais-setor-fixo.js");
    await db.collection("setores").updateOne(
      { nome: "Bloco A" },
      {
        $set: {
          "turnos.diurno": { enfermeiros: 4, tecnicos: 2 },
          "turnos.noturno": { enfermeiros: 2, tecnicos: 5 },
        },
      },
    );
    await aplicarMigrations(banco.uri, "up", "20261119000012-setores-minimo-plantao-24h.js");
    expect(listarMigrations()).toContain("20261120000013-google-agenda.js");

    const setor = await db.collection("setores").findOne({ nome: "Bloco A" });
    expect(setor).toMatchObject({
      ativo: true,
      plantao24h: { enfermeiros: 4, tecnicos: 5 },
    });
    expect(setor).not.toHaveProperty("turnos");
    expect(setor).not.toHaveProperty("quantMinEnf");
    expect(setor).not.toHaveProperty("quantMinTec");

    const profissional = await db
      .collection("profissionaisDaSaude")
      .findOne({ coren: "COREN-CE 1" });
    expect(profissional?.status).toBe("desativado");
  });

  it("up: aplica os validators e índices únicos", async () => {
    await expect(
      db.collection("setores").insertOne({ nome: "Sem quantitativo", ativo: true }),
    ).rejects.toThrow(/validation/i);
    await expect(
      db.collection("profissionaisDaSaude").insertOne({
        usuarioId: new mongoose.Types.ObjectId(),
        coren: "X",
        tipoVinculo: "clt",
        status: "desligado",
        formacao: "tecnico",
        sincronizaAgenda: false,
      }),
    ).rejects.toThrow(/validation/i);
    await expect(
      db.collection("setores").insertOne({
        nome: "bloco a",
        ativo: true,
        plantao24h: { enfermeiros: 1, tecnicos: 1 },
      }),
    ).rejects.toThrow(/duplicate key/i);
  });

  it('up: cria as coleções, o contrato persistente e os índices de consulta/auditoria de trocas', async () => {
    await aplicarMigrations(banco.uri);
    const solicitacaoId = new mongoose.Types.ObjectId();
    const profissionalA = new mongoose.Types.ObjectId();
    const profissionalB = new mongoose.Types.ObjectId();
    const vinculoA = new mongoose.Types.ObjectId();
    const vinculoB = new mongoose.Types.ObjectId();
    await db.collection('solicitacoesTroca').insertOne({
      status: 'aguardando_coordenacao', ano: 2026, mes: 11, solicitanteProfissionalId: profissionalA,
      profissionalSolicitadoId: profissionalB, vinculoSolicitanteId: vinculoA, vinculoSolicitadoId: vinculoB,
      criadaEm: new Date(), aceite: { profissionalId: profissionalB, aceitoEm: new Date() }, decisaoCoordenacao: null,
      chaveIdempotencia: null, createdAt: new Date(), updatedAt: new Date(),
    });
    await expect(db.collection('solicitacoesTroca').insertOne({ status: 'aprovada', ano: 2026, mes: 13,
      solicitanteProfissionalId: profissionalA, profissionalSolicitadoId: profissionalB, vinculoSolicitanteId: vinculoA,
      vinculoSolicitadoId: vinculoB, criadaEm: new Date() })).rejects.toThrow(/validation/i);
    const indexes = await db.collection('solicitacoesTroca').indexes();
    expect(indexes.map((item) => item.name)).toContain('status_1_ano_1_mes_1_criadaEm_-1');
    expect((await db.listCollections({ name: 'auditoriaTrocas' }).toArray())).toHaveLength(1);
    expect((await db.listCollections({ name: 'notificacoesTroca' }).toArray())).toHaveLength(1);
    expect(solicitacaoId).toBeInstanceOf(mongoose.Types.ObjectId);
  });

  it('down da migration de trocas preserva solicitações e auditorias já registradas', async () => {
    const solicId = new mongoose.Types.ObjectId();
    await db.collection('solicitacoesTroca').insertOne({ _id: solicId, status: 'aguardando_coordenacao', ano: 2026, mes: 11,
      solicitanteProfissionalId: new mongoose.Types.ObjectId(), profissionalSolicitadoId: new mongoose.Types.ObjectId(),
      vinculoSolicitanteId: new mongoose.Types.ObjectId(), vinculoSolicitadoId: new mongoose.Types.ObjectId(), criadaEm: new Date() });
    await aplicarMigrations(banco.uri, 'down');
    expect(await db.collection('solicitacoesTroca').countDocuments({ _id: solicId })).toBe(1);
    expect((await db.listCollections({ name: 'auditoriaTrocas' }).toArray())).toHaveLength(1);
  });

  it("00014: preserva setores/profissionais, não atribui subsetor, reporta pendências e é idempotente", async () => {
    const arquivo = "20261121000014-subsetores-vinculo-profissionais.js";
    const isolado = await iniciarBanco("nurseflow_00014_isolado");
    const clientIsolado = new mongoose.mongo.MongoClient(isolado.uri);
    const dbIsolado = clientIsolado.db();
    const aviso = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await aplicarMigrationsAte(isolado.uri, "20261120000013-google-agenda.js");
      const agora = new Date();
      const setorId = new mongoose.Types.ObjectId();
      await dbIsolado.collection("setores").insertOne({
        _id: setorId, nome: "UTI", ativo: true, plantao24h: { enfermeiros: 2, tecnicos: 3 }, createdAt: agora, updatedAt: agora,
      });
      const base = { tipoVinculo: "clt", status: "ativo", sincronizaAgenda: false, createdAt: agora, updatedAt: agora };
      await dbIsolado.collection("profissionaisDaSaude").insertMany([
        { ...base, usuarioId: new mongoose.Types.ObjectId(), coren: "T-1", formacao: "tecnico", setorId },
        { ...base, usuarioId: new mongoose.Types.ObjectId(), coren: "E-1", formacao: "enfermeiro", setorId },
        { ...base, usuarioId: new mongoose.Types.ObjectId(), coren: "T-2", formacao: "tecnico", setorId: null },
      ]);

      await aplicarMigrations(isolado.uri, "up", arquivo);
      await aplicarMigrations(isolado.uri, "up", arquivo); // idempotente

      // Setor existente: sem subsetores, mínimo próprio intacto.
      expect(await dbIsolado.collection("setores").findOne({ _id: setorId })).toMatchObject({
        possuiSubsetores: false, plantao24h: { enfermeiros: 2, tecnicos: 3 },
      });
      // Nenhum subsetor atribuído; vínculos de setor preservados; pendência de setor continua pendente.
      const profissionais = await dbIsolado.collection("profissionaisDaSaude").find({}).toArray();
      expect(profissionais.every((p) => p.subsetorId === null)).toBe(true);
      expect(profissionais.filter((p) => p.setorId).map((p) => p.coren).sort()).toEqual(["E-1", "T-1"]);
      expect(await dbIsolado.collection("subsetores").countDocuments()).toBe(0);
      expect(aviso).toHaveBeenCalledWith(expect.stringContaining("1 profissional(is) continuam sem setor"));

      // Contrato: subsetor exige campos; nome único por setor (sem diferenciar caixa/acento); subsetorId aceito no profissional.
      await expect(dbIsolado.collection("subsetores").insertOne({ setorId, nome: "A", ativo: true })).rejects.toThrow(/validation/i);
      const subsetor = { setorId, nome: "UTI Adulto", plantao24h: { tecnicos: 2 }, ativo: true, createdAt: agora, updatedAt: agora };
      const { insertedId } = await dbIsolado.collection("subsetores").insertOne(subsetor);
      await expect(dbIsolado.collection("subsetores").insertOne({ ...subsetor, _id: new mongoose.Types.ObjectId(), nome: "uti adulto" }))
        .rejects.toThrow(/duplicate key/i);
      await dbIsolado.collection("profissionaisDaSaude").updateOne({ coren: "T-1" }, { $set: { subsetorId: insertedId } });
      await expect(dbIsolado.collection("profissionaisDaSaude").updateOne({ coren: "T-1" }, { $set: { subsetorId: "texto" } }))
        .rejects.toThrow(/validation/i);

      // down preserva os dados gravados (inclusive o subsetor e o vínculo).
      await aplicarMigrations(isolado.uri, "down", arquivo);
      expect(await dbIsolado.collection("subsetores").countDocuments()).toBe(1);
      expect((await dbIsolado.collection("profissionaisDaSaude").findOne({ coren: "T-1" }))?.subsetorId).toEqual(insertedId);
    } finally {
      aviso.mockRestore();
      await clientIsolado.close();
      await isolado.parar();
    }
  });

  async function criarBancoParaMigracao00009() {
    const banco = await iniciarBanco("nurseflow_00009_isolado");
    const client = new mongoose.mongo.MongoClient(banco.uri);
    const db = client.db();
    await aplicarMigrationsAte(
      banco.uri,
      "20261030000008-anos-escalas-independentes.js",
    );
    return { banco, client, db };
  }

  it("00009: preserva campos existentes, aceita BSON int/double, preenche ausentes e é idempotente", async () => {
    const arquivo00009 = "20261101000009-restricoes-campos-estruturados.js";
    const { banco, client, db } = await criarBancoParaMigracao00009();

    try {
      const legadoSemCampos = await db.collection("restricoes").insertOne({
        profissionalId: new mongoose.Types.ObjectId(),
        tipo: "indisponivel",
        inicio: new Date("2026-07-01T00:00:00.000Z"),
        fim: new Date("2026-07-05T23:59:59.999Z"),
        diaSemana: new mongoose.mongo.Int32(1),
      });

      const legadoDouble = await db.collection("restricoes").insertOne({
        profissionalId: new mongoose.Types.ObjectId(),
        tipo: "ausencia",
        inicio: new Date("2026-08-01T00:00:00.000Z"),
        fim: new Date("2026-08-05T23:59:59.999Z"),
        diaSemana: new mongoose.mongo.Double(2),
        turno: "diurno",
        motivo: "falta médica",
      });

      const legadoComCampos = await db.collection("restricoes").insertOne({
        profissionalId: new mongoose.Types.ObjectId(),
        tipo: "vinculo_externo",
        inicio: new Date("2026-08-10T00:00:00.000Z"),
        fim: new Date("2026-08-15T23:59:59.999Z"),
        diaSemana: new mongoose.mongo.Int32(3),
        turno: "noturno",
        motivo: "evento familiar",
        observacao: "arquivo antigo preservado",
        instituicao: "Hospital Regional",
        tipoVinculo: "concursado",
      });

      const legadoLongo = await db.collection("restricoes").insertOne({
        profissionalId: new mongoose.Types.ObjectId(),
        tipo: "disponivel",
        inicio: new Date("2026-09-01T00:00:00.000Z"),
        fim: new Date("2026-09-10T23:59:59.999Z"),
        diaSemana: new mongoose.mongo.Double(4),
        observacao: "x".repeat(800),
      });

      const validatorAntes = await db.command({
        listCollections: 1,
        filter: { name: "restricoes" },
        cursor: {},
      });
      const schemaAntes = validatorAntes.cursor.firstBatch[0].options.validator;
      expect(schemaAntes.$jsonSchema.properties).not.toHaveProperty("turno");

      await aplicarMigrations(banco.uri, "up", arquivo00009);

      const faltante = await db
        .collection("restricoes")
        .findOne({ _id: legadoSemCampos.insertedId });
      expect(faltante).toMatchObject({
        diaSemana: 1,
        turno: null,
        motivo: null,
        observacao: null,
        instituicao: null,
        tipoVinculo: null,
      });

      const tipoDouble = await db
        .collection("restricoes")
        .aggregate([
          { $match: { _id: legadoDouble.insertedId } },
          { $project: { tipoDiaSemana: { $type: "$diaSemana" } } },
        ])
        .next();
      expect(tipoDouble?.tipoDiaSemana).toBe("double");
      expect(
        await db
          .collection("restricoes")
          .findOne({ _id: legadoDouble.insertedId }),
      ).toMatchObject({ diaSemana: 2, turno: "diurno" });

      const tipoInt = await db
        .collection("restricoes")
        .aggregate([
          { $match: { _id: legadoComCampos.insertedId } },
          { $project: { tipoDiaSemana: { $type: "$diaSemana" } } },
        ])
        .next();
      expect(tipoInt?.tipoDiaSemana).toBe("int");

      const preservado = await db
        .collection("restricoes")
        .findOne({ _id: legadoComCampos.insertedId });
      expect(preservado).toMatchObject({
        diaSemana: 3,
        turno: "noturno",
        motivo: "evento familiar",
        observacao: "arquivo antigo preservado",
        instituicao: "Hospital Regional",
        tipoVinculo: "concursado",
      });

      const longo = await db
        .collection("restricoes")
        .findOne({ _id: legadoLongo.insertedId });
      expect(longo?.observacao).toBe("x".repeat(800));
      expect(longo?.diaSemana).toBe(4);

      const validatorDepoisUp = await db.command({
        listCollections: 1,
        filter: { name: "restricoes" },
        cursor: {},
      });
      const schemaDepoisUp =
        validatorDepoisUp.cursor.firstBatch[0].options.validator;
      expect(schemaDepoisUp.$jsonSchema.properties).toHaveProperty("turno");
      expect(schemaDepoisUp).not.toEqual(schemaAntes);

      await aplicarMigrations(banco.uri, "up", arquivo00009);
      const idempotente = await db
        .collection("restricoes")
        .findOne({ _id: legadoComCampos.insertedId });
      expect(idempotente).toMatchObject({
        turno: "noturno",
        motivo: "evento familiar",
        observacao: "arquivo antigo preservado",
      });
    } finally {
      await client.close();
      await banco.parar();
    }
  });

  it("00009: down() restaura o schema legado sem destruir dados e compara o validador antes/depois do rollback", async () => {
    const arquivo00009 = "20261101000009-restricoes-campos-estruturados.js";
    const { banco, client, db } = await criarBancoParaMigracao00009();

    try {
      const legado = await db.collection("restricoes").insertOne({
        profissionalId: new mongoose.Types.ObjectId(),
        tipo: "ferias",
        inicio: new Date("2026-10-10T00:00:00.000Z"),
        fim: new Date("2026-10-15T23:59:59.999Z"),
        diaSemana: new mongoose.mongo.Double(5),
        turno: "diurno",
        motivo: "evento familiar",
        observacao: "trecho legado para preservar",
        instituicao: "Hospital Central",
        tipoVinculo: "rpa",
      });

      const validatorAntes = await db.command({
        listCollections: 1,
        filter: { name: "restricoes" },
        cursor: {},
      });
      const schemaAntes = validatorAntes.cursor.firstBatch[0].options.validator;
      expect(schemaAntes.$jsonSchema.properties).not.toHaveProperty("turno");

      await aplicarMigrations(banco.uri, "up", arquivo00009);
      const documentoAntesDoRollback = await db
        .collection("restricoes")
        .findOne({ _id: legado.insertedId });
      expect(documentoAntesDoRollback).toMatchObject({
        diaSemana: 5,
        turno: "diurno",
        motivo: "evento familiar",
        observacao: "trecho legado para preservar",
        instituicao: "Hospital Central",
        tipoVinculo: "rpa",
      });

      const validatorDepoisDoUp = await db.command({
        listCollections: 1,
        filter: { name: "restricoes" },
        cursor: {},
      });
      const schemaDepoisDoUp =
        validatorDepoisDoUp.cursor.firstBatch[0].options.validator;
      expect(schemaDepoisDoUp.$jsonSchema.properties).toHaveProperty("turno");

      await aplicarMigrations(banco.uri, "down", arquivo00009);

      const validatorDepoisDoRollback = await db.command({
        listCollections: 1,
        filter: { name: "restricoes" },
        cursor: {},
      });
      const schemaDepoisDoRollback =
        validatorDepoisDoRollback.cursor.firstBatch[0].options.validator;

      expect(schemaDepoisDoRollback.$jsonSchema.properties).not.toHaveProperty(
        "turno",
      );
      expect(schemaDepoisDoRollback.$jsonSchema.properties.diaSemana).toEqual(
        schemaAntes.$jsonSchema.properties.diaSemana,
      );
      expect(schemaDepoisDoRollback.$jsonSchema.properties.observacao).toEqual({
        bsonType: ["string", "null"],
      });
      expect(schemaAntes.$jsonSchema.properties.observacao).toEqual({
        bsonType: "string",
      });

      const documento = await db
        .collection("restricoes")
        .findOne({ _id: legado.insertedId });
      expect(documento).toMatchObject({
        diaSemana: 5,
        turno: "diurno",
        motivo: "evento familiar",
        observacao: "trecho legado para preservar",
        instituicao: "Hospital Central",
        tipoVinculo: "rpa",
      });

      const tipoPersistido = await db
        .collection("restricoes")
        .aggregate([
          { $match: { _id: legado.insertedId } },
          { $project: { tipoDiaSemana: { $type: "$diaSemana" } } },
        ])
        .next();
      expect(tipoPersistido?.tipoDiaSemana).toBe("double");

      await expect(
        db.collection("restricoes").insertOne({
          profissionalId: new mongoose.Types.ObjectId(),
          tipo: "ausencia",
          inicio: new Date("2026-10-20T00:00:00.000Z"),
          fim: new Date("2026-10-22T23:59:59.999Z"),
          diaSemana: "seis",
        }),
      ).rejects.toThrow(/validation/i);
    } finally {
      await client.close();
      await banco.parar();
    }
  });

  it("up: migra escalas antigas e preserva snapshot das publicadas", async () => {
    await aplicarMigrations(banco.uri, "up");

    const escala = await db
      .collection("escalas")
      .findOne({ ano: 2026, mes: 10 });
    expect(escala).toMatchObject({
      status: "publicada",
      revisao: 1,
      versaoPublicada: 1,
    });
    const versao = await db
      .collection("versoesEscala")
      .findOne({ escalaId: escala?._id, numero: 1 });
    expect(versao).toMatchObject({
      ano: 2026,
      mes: 10,
      publicadoPor: escala?.administradorId,
      snapshot: {
        plantoes: [{ duracaoHoras: 24 }],
        profissionaisRelacionados: [{ funcao: "enfermeiro" }],
      },
    });
  });

  it("up: impede duplicar eventos de notificação do mesmo destinatário", async () => {
    await aplicarMigrations(banco.uri, "up");

    const escala = await db
      .collection("escalas")
      .findOne({ ano: 2026, mes: 10 });
    const base = {
      escalaId: escala?._id,
      versao: 1,
      destinatarioId: new mongoose.Types.ObjectId(),
      eventKey: "escala:2026-10:v1",
      titulo: "Escala publicada",
      mensagem: "A escala foi publicada.",
    };
    await db.collection("notificacoesEscala").insertOne(base);
    await expect(
      db.collection("notificacoesEscala").insertOne(base),
    ).rejects.toThrow(/duplicate key/i);
  });

  it("suporta transações confirmadas e rollback no banco de integração", async () => {
    const session = client.startSession();
    try {
      session.startTransaction();
      await db
        .collection("testeTransacao")
        .insertOne({ estado: "confirmado" }, { session });
      await session.commitTransaction();

      expect(
        await db
          .collection("testeTransacao")
          .countDocuments({ estado: "confirmado" }),
      ).toBe(1);

      session.startTransaction();
      await db
        .collection("testeTransacao")
        .insertOne({ estado: "revertido" }, { session });
      await session.abortTransaction();

      expect(
        await db
          .collection("testeTransacao")
          .countDocuments({ estado: "revertido" }),
      ).toBe(0);
    } finally {
      await session.endSession();
    }
  });

  it("é idempotente (pode ser reaplicada)", async () => {
    await expect(aplicarMigrations(banco.uri, "up")).resolves.toBeUndefined();
  });

  it("down: restaura o modelo anterior sem perder dados", async () => {
    await aplicarMigrations(banco.uri, "down");
    const setor = await db.collection("setores").findOne({ nome: "Bloco A" });
    expect(setor).toMatchObject({ quantMinEnf: 4, quantMinTec: 5 });
    expect(setor).not.toHaveProperty("turnos");
    const profissional = await db
      .collection("profissionaisDaSaude")
      .findOne({ coren: "COREN-CE 1" });
    expect(profissional?.status).toBe("desligado");
  });
});

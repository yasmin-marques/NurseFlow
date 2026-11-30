"""Testes das restrições do modelo CP-SAT. Rodam com: pytest (dentro de optimizer/)."""
from collections import Counter
from threading import Event, Thread
from types import SimpleNamespace

import pytest
from app.schemas import Parametros, Problema
import app.solver as solver_module
from app.solver import janela, resolver

DIAS = 30  # setembro: 30 dias


def setor(sid="s1", dia=(1, 1), noite=(1, 1)):
    return {
        "id": sid,
        "nome": sid,
        "plantao24h": {
            "enfermeiros": max(dia[0], noite[0]),
            "tecnicos": max(dia[1], noite[1]),
        },
    }


def prof(pid, formacao="enfermeiro", c24=6, c12=0, extras=0, setor_id="s1", **kw):
    """`setor_id` é o setor fixo do profissional (por padrão, "s1")."""
    return {
        "id": pid, "setor_id": setor_id, "formacao": formacao,
        "carga_24h": c24, "carga_12h": c12, "max_extras": extras, **kw,
    }


def problema(profs, setores, dias=DIAS, tempo=20, alocacoes_fixas=None):
    return Problema.model_validate(
        {
            "ano": 2026,
            "mes": 9,
            "dias_mes": dias,
            "versao_contrato": 6,
            "capacidades": ["alocacoes_fixas"],
            "alocacoes_fixas": alocacoes_fixas or [],
            "profissionais": profs,
            "setores": setores,
            "parametros": Parametros(tempo_limite_segundos=tempo).model_dump(),
        }
    )


def por_profissional(sol):
    mapa = {}
    for a in sol.alocacoes:
        mapa.setdefault(a.profissional_id, []).append(a)
    return mapa


def test_schema_aceita_anos_civis_de_quatro_digitos():
    base = problema([], [], dias=31).model_dump()
    for ano in (1, 9999):
        assert Problema.model_validate({**base, "ano": ano}).ano == ano


def test_alocacao_fixa_preserva_profissional_setor_turno_e_identidade():
    sol = resolver(
        problema(
            [prof("e1", c24=0, c12=0, extras=1)],
            [setor("s1", dia=(0, 0), noite=(0, 0)), setor("s2", dia=(1, 0), noite=(0, 0))],
            alocacoes_fixas=[{
                "extra_id": "extra-1",
                "profissional_id": "e1",
                "setor_id": "s1",
                "dia": 3,
                "opcao": "12d",
                "tipo": "extra",
            }],
        )
    )
    fixas = [a for a in sol.alocacoes if a.extra_id == "extra-1"]
    assert [(a.profissional_id, a.setor_id, a.dia, a.opcao, a.extra) for a in fixas] == [("e1", "s1", 3, "12d", True)]
    assert not any(a.profissional_id == "e1" and a.setor_id == "s2" and a.dia == 3 for a in sol.alocacoes)


def test_alocacao_fixa_bloqueada_retorna_inviabilidade_sem_trocar_profissional():
    with pytest.raises(RuntimeError, match="Alocação fixa inviável"):
        resolver(
            problema(
                [prof("e1", c24=0, c12=0, extras=1, dias_bloqueados=[3])],
                [setor("s1", dia=(0, 0), noite=(0, 0))],
                alocacoes_fixas=[{
                    "extra_id": "extra-bloqueado",
                    "profissional_id": "e1",
                    "setor_id": "s1",
                    "dia": 3,
                    "opcao": "12d",
                    "tipo": "extra",
                }],
            )
        )


@pytest.mark.parametrize("vinculo", ["rpa", "clt", "concursado"])
def test_extra_fixo_nao_satisfaz_carga_regular_e_gera_alocacao_regular(vinculo):
    sol = resolver(
        problema(
            [prof(f"{vinculo}-1", c24=1, c12=0, extras=1, vinculo=vinculo)],
            [setor("s1", dia=(0, 0), noite=(0, 0))],
            alocacoes_fixas=[{
                "extra_id": f"extra-{vinculo}",
                "profissional_id": f"{vinculo}-1",
                "setor_id": "s1",
                "dia": 4,
                "opcao": "12d",
                "tipo": "extra",
            }],
        )
    )
    assert len(sol.alocacoes) == 2
    fixa = next(a for a in sol.alocacoes if a.extra_id == f"extra-{vinculo}")
    assert fixa.extra is True
    carga = sol.estatisticas.cargas[0]
    assert carga.plantoes_24h == 1
    assert carga.plantoes_12h == 1
    assert carga.extras == 1
    assert carga.faltam_24h == 0


# ---------- 24x72 ----------
def test_respeita_descanso_24x72_e_nao_sobrepoe_plantoes():
    profs = [prof(f"e{i}", c24=7, c12=0) for i in range(8)]
    sol = resolver(problema(profs, [setor(dia=(2, 0), noite=(2, 0))]))
    for pid, aloc in por_profissional(sol).items():
        janelas = sorted((janela(a.dia - 1, a.opcao), a.opcao) for a in aloc)
        for ((_i1, f1), o1), ((i2, _f2), _o2) in zip(janelas, janelas[1:]):
            descanso = 72 if o1 == "24h" else 36
            assert i2 >= f1 + descanso, f"{pid}: descanso violado ({o1})"


def test_regime_24x72_limita_a_8_plantoes_de_24h_em_mes_de_31_dias():
    # 1 enfermeiro (sem extras) diante de demanda contínua: 24x72 permite no máximo um plantão a cada 4 dias.
    sol = resolver(problema([prof("e1", c24=8, c12=0, extras=0)], [setor(dia=(1, 0), noite=(1, 0))], dias=31))
    assert len(sol.alocacoes) <= 8
    assert sol.estatisticas.total_descobertos > 0


# ---------- disponibilidade / ausências ----------
def test_nao_aloca_em_dias_bloqueados():
    bloqueados = list(range(1, 16))  # primeira quinzena indisponível (férias/ausência/indisponível)
    profs = [prof("e1", c24=3, c12=0, dias_bloqueados=bloqueados), prof("e2", c24=3, c12=0)]
    sol = resolver(problema(profs, [setor(dia=(1, 0), noite=(1, 0))]))
    dias_e1 = [a.dia for a in por_profissional(sol).get("e1", [])]
    assert dias_e1, "e1 deveria receber plantões na segunda quinzena"
    assert not set(dias_e1) & set(bloqueados)


def test_respeita_descanso_herdado_do_mes_anterior():
    # Último plantão de 24h terminou às 07:00 do dia 1 (hora 7): livre só a partir da hora 7 + 72 = 79 (dia 4, 07:00).
    p = prof("e1", c24=3, c12=0, livre_a_partir_horas=79)
    sol = resolver(problema([p], [setor(dia=(1, 0), noite=(1, 0))]))
    assert sol.alocacoes
    assert min(a.dia for a in sol.alocacoes) >= 4


def test_protege_plantao_existente_de_outro_setor_sem_substitui_lo():
    p = prof(
        "e1",
        c24=8,
        c12=0,
        horarios_bloqueados=[{
            "inicio_horas": 24 + 7,
            "fim_horas": 24 + 7 + 24,
            "descanso_apos_horas": 72,
            "opcao": "24h",
        }],
    )
    sol = resolver(problema([p], [setor(dia=(1, 0), noite=(1, 0))]))

    assert sol.alocacoes
    assert all(alocacao.dia >= 6 for alocacao in sol.alocacoes)


# ---------- quantitativo mínimo ----------
def test_cobre_quantitativo_minimo_quando_ha_gente_suficiente():
    enf = [prof(f"e{i}", c24=6, c12=0) for i in range(10)]
    tec = [prof(f"t{i}", "tecnico", c24=6, c12=0) for i in range(10)]
    sol = resolver(problema(enf + tec, [setor(dia=(2, 2), noite=(2, 2))]))
    assert sol.estatisticas.total_descobertos == 0
    cobertura = Counter()
    formacao = {p["id"]: p["formacao"] for p in enf + tec}
    for a in sol.alocacoes:
        if a.opcao == "24h":
            cobertura[(a.dia, formacao[a.profissional_id])] += 1
    for dia in range(1, DIAS + 1):
        assert cobertura[(dia, "enfermeiro")] == 2
        assert cobertura[(dia, "tecnico")] == 2


def test_cobre_minimo_de_tecnicos_separadamente_por_subsetor():
    setores = [setor("s1", dia=(1, 2), noite=(1, 2))]
    setores[0]["subsetores"] = [
        {"id": "sub-a", "nome": "A", "tecnicos": 1},
        {"id": "sub-b", "nome": "B", "tecnicos": 1},
    ]
    # Em 24x72, cobrir um posto todos os dias exige 4 profissionais por posto.
    profs = [
        *(prof(f"e{i}", c24=8) for i in range(4)),
        *(prof(f"t-a{i}", "tecnico", c24=8, subsetor_id="sub-a") for i in range(4)),
        *(prof(f"t-b{i}", "tecnico", c24=8, subsetor_id="sub-b") for i in range(4)),
    ]
    sol = resolver(problema(profs, setores))
    cobertura = Counter(
        (alocacao.dia, next(p["subsetor_id"] for p in profs if p["id"] == alocacao.profissional_id))
        for alocacao in sol.alocacoes
        if alocacao.opcao == "24h" and alocacao.profissional_id.startswith("t-")
    )

    assert sol.estatisticas.total_descobertos == 0
    for dia in range(1, DIAS + 1):
        assert cobertura[(dia, "sub-a")] >= 1
        assert cobertura[(dia, "sub-b")] >= 1


def test_tecnico_sem_subsetor_nao_cobre_minimo_de_subsetor():
    setor_com_subsetor = setor("s1", dia=(0, 1), noite=(0, 1))
    setor_com_subsetor["subsetores"] = [{"id": "sub-a", "nome": "A", "tecnicos": 1}]
    sol = resolver(
        problema(
            [prof("t1", "tecnico", c24=8, setor_id="s1")],
            [setor_com_subsetor],
        )
    )

    assert sol.alocacoes == []
    assert all(item.subsetor_id == "sub-a" for item in sol.descobertos)
    assert sum(item.faltam for item in sol.descobertos) == 2 * DIAS


def test_geracao_regular_informa_lacunas_separadas_por_turno():
    sol = resolver(problema([prof("e1", c24=2, c12=0)], [setor(dia=(1, 0), noite=(1, 0))]))
    assert sol.alocacoes
    assert all(a.opcao == "24h" for a in sol.alocacoes)
    assert {d.turno for d in sol.descobertos} == {"diurno", "noturno"}


def test_plantao_12h_regular_cobre_somente_seu_turno_e_satisfaz_carga():
    sol = resolver(problema(
        [prof("t1", "tecnico", c24=0, c12=1)],
        [setor(dia=(0, 1), noite=(0, 1))],
    ))
    alocacao = sol.alocacoes[0]
    assert alocacao.opcao in {"12d", "12n"}
    assert not alocacao.extra
    assert sol.estatisticas.cargas[0].faltam_12h == 0
    turno_nao_coberto = "noturno" if alocacao.opcao == "12d" else "diurno"
    assert any(d.dia == alocacao.dia and d.turno == turno_nao_coberto for d in sol.descobertos)


@pytest.mark.parametrize(("dias", "extras_esperados"), [(28, 0), (30, 6), (31, 9)])
def test_efetivo_minimo_demo_cobre_mes_com_cargas_dos_vinculos(dias, extras_esperados):
    internamento = setor("internamento", dia=(1, 1), noite=(1, 1))
    internamento["subsetores"] = [
        {"id": "setor-a", "nome": "Setor A", "tecnicos": 1},
        {"id": "setor-b", "nome": "Setor B", "tecnicos": 1},
    ]
    emergencia = setor("emergencia", dia=(1, 3), noite=(1, 3))

    profissionais = []

    def adicionar_grupo(prefixo, formacao, setor_id, subsetor_id=None, concursados=2, clt=3):
        for i in range(concursados):
            profissionais.append(
                prof(
                    f"{prefixo}-c{i}",
                    formacao,
                    c24=6,
                    c12=1,
                    extras=1,
                    setor_id=setor_id,
                    subsetor_id=subsetor_id,
                    max_plantoes=12,
                )
            )
        for i in range(clt):
            profissionais.append(
                prof(
                    f"{prefixo}-l{i}",
                    formacao,
                    c24=5,
                    c12=2,
                    extras=1,
                    setor_id=setor_id,
                    subsetor_id=subsetor_id,
                    max_plantoes=12,
                )
            )

    adicionar_grupo("enf-internamento", "enfermeiro", "internamento")
    adicionar_grupo("enf-emergencia", "enfermeiro", "emergencia")
    adicionar_grupo("tec-a", "tecnico", "internamento", "setor-a")
    adicionar_grupo("tec-b", "tecnico", "internamento", "setor-b")
    adicionar_grupo("tec-emergencia", "tecnico", "emergencia", concursados=13, clt=0)

    sol = resolver(problema(profissionais, [internamento, emergencia], dias=dias, tempo=60))

    assert len(profissionais) == 33
    assert sol.estatisticas.total_descobertos == 0
    assert all(c.faltam_24h == 0 and c.faltam_12h == 0 and c.extras <= 1 for c in sol.estatisticas.cargas)
    assert sum(c.extras for c in sol.estatisticas.cargas) == extras_esperados


def test_prioriza_carga_regular_quando_a_cobertura_minima_esta_satisfeita():
    sol = resolver(problema(
        [prof("t1", "tecnico", c24=0, c12=2)],
        [setor(dia=(0, 0), noite=(0, 0))],
    ))
    assert len(sol.alocacoes) == 2
    assert all(alocacao.opcao in {"12d", "12n"} and not alocacao.extra for alocacao in sol.alocacoes)
    assert sol.estatisticas.cargas[0].faltam_12h == 0


def test_informa_carga_regular_pendente_quando_disponibilidade_impede_completa_la():
    sol = resolver(problema(
        [prof(
            "t1",
            "tecnico",
            c24=0,
            c12=2,
            dias_bloqueados=list(range(2, DIAS + 1)),
            turnos_bloqueados=[{"dia": 1, "turno": "noturno"}],
        )],
        [setor(dia=(0, 0), noite=(0, 0))],
    ))
    assert [(alocacao.dia, alocacao.opcao) for alocacao in sol.alocacoes] == [(1, "12d")]
    assert sol.estatisticas.cargas[0].faltam_12h == 1


def test_enfermeiros_em_12h_formam_dupla_diurno_e_noturno_no_mesmo_setor_e_dia():
    sol = resolver(problema(
        [prof("e1", c24=0, c12=3), prof("e2", c24=0, c12=3)],
        [setor(dia=(0, 0), noite=(0, 0))],
    ))
    por_dia = {}
    for a in sol.alocacoes:
        por_dia.setdefault(a.dia, []).append(a)
    assert len(sol.alocacoes) == 6
    for equipe in por_dia.values():
        assert sorted(a.opcao for a in equipe) == ["12d", "12n"]
        assert len({a.profissional_id for a in equipe}) == 2


def test_enfermeiro_sozinho_nao_recebe_12h_sem_par():
    sol = resolver(problema([prof("e1", c24=0, c12=2)], [setor(dia=(1, 0), noite=(1, 0))]))
    assert sol.alocacoes == []
    assert sol.estatisticas.cargas[0].faltam_12h == 2


def test_respeita_descanso_antes_de_plantao_do_mes_seguinte():
    # Plantão às 07:00 do dia 1 do mês seguinte: o último 24h do mês precisa terminar 72h antes.
    inicio = DIAS * 24 + 7
    sol = resolver(problema(
        [prof("e1", c24=10, horarios_bloqueados=[
            {"inicio_horas": inicio, "fim_horas": inicio + 24, "descanso_apos_horas": 72, "opcao": "24h"},
        ])],
        [setor(dia=(1, 0), noite=(1, 0))],
    ))
    assert sol.alocacoes
    assert all(janela(a.dia - 1, a.opcao)[1] + 72 <= inicio for a in sol.alocacoes)


def test_tecnico_nao_cobre_vaga_de_enfermeiro():
    sol = resolver(problema([prof("t1", "tecnico", c24=0, c12=0, extras=8)], [setor(dia=(1, 0), noite=(1, 0))]))
    assert sol.alocacoes == []
    assert all(d.funcao == "enfermeiros" for d in sol.descobertos)
    assert sol.estatisticas.total_descobertos == 2 * DIAS


def test_cancelamento_interrompe_solver_ativo(monkeypatch):
    iniciado = Event()
    interrompido = Event()

    class SolverFalso:
        def __init__(self):
            self.parameters = SimpleNamespace()

        def Solve(self, _modelo):
            iniciado.set()
            interrompido.wait(timeout=3)
            return 0

        def StopSearch(self):
            interrompido.set()

    monkeypatch.setattr(solver_module.cp_model, "CpSolver", SolverFalso)
    entrada = problema([prof("e1")], [setor()])
    entrada.operacao_id = "operacao-teste-cancelamento"
    erros = []

    def executar():
        try:
            resolver(entrada)
        except RuntimeError as erro:
            erros.append(str(erro))

    thread = Thread(target=executar)
    thread.start()
    assert iniciado.wait(timeout=3)
    assert solver_module.cancelar_operacao(entrada.operacao_id) is True
    thread.join(timeout=3)

    assert not thread.is_alive()
    assert erros == ["Geração cancelada."]


# ---------- vagas descobertas sem violar restrições ----------
def test_informa_vagas_descobertas_sem_violar_restricoes():
    profs = [prof("e1", c24=7, c12=0), prof("e2", c24=7, c12=0, dias_bloqueados=list(range(1, 31)))]
    sol = resolver(problema(profs, [setor(dia=(1, 0), noite=(1, 0))]))
    assert sol.descobertos, "um enfermeiro só não cobre os 30 dias"
    assert "e2" not in por_profissional(sol)
    for d in sol.descobertos:
        assert d.faltam == d.necessario - d.alocado > 0
    for aloc in por_profissional(sol).values():
        janelas = sorted(janela(a.dia - 1, a.opcao) for a in aloc)
        assert all(b[0] >= a[1] + 36 for a, b in zip(janelas, janelas[1:]))


# ---------- carga por vínculo, extras ----------
def test_completa_carga_regular_sem_demanda_quando_ha_disponibilidade():
    profs = [prof("conc", c24=6, c12=0, extras=1), prof("clt", c24=8, c12=0)]
    sol = resolver(problema(profs, [setor(dia=(0, 0), noite=(0, 0))], dias=31))
    cargas = {c.profissional_id: c for c in sol.estatisticas.cargas}
    assert len(sol.alocacoes) == 14
    assert (cargas["conc"].plantoes_24h, cargas["conc"].faltam_24h) == (6, 0)
    assert (cargas["clt"].plantoes_24h, cargas["clt"].faltam_24h) == (8, 0)
    assert not any(a.extra for a in sol.alocacoes)


def test_extras_respeitam_o_limite_configurado():
    # Demanda alta, 2 enfermeiros com carga 2 e até 1 extra cada: no máximo (2+1) plantões 24h cada.
    profs = [prof("e1", c24=2, c12=0, extras=1), prof("e2", c24=2, c12=0, extras=1)]
    sol = resolver(problema(profs, [setor(dia=(1, 0), noite=(1, 0))]))
    for c in sol.estatisticas.cargas:
        assert c.plantoes_24h + c.plantoes_12h <= 3
        assert c.extras <= 1
    extras = [a for a in sol.alocacoes if a.extra]
    assert len(extras) == sum(c.extras for c in sol.estatisticas.cargas)


def test_sem_extras_permitidos_nao_ultrapassa_a_carga():
    profs = [prof("e1", c24=2, c12=0, extras=0), prof("e2", c24=2, c12=0, extras=0)]
    sol = resolver(problema(profs, [setor(dia=(1, 0), noite=(1, 0))]))
    for c in sol.estatisticas.cargas:
        assert c.plantoes_24h <= 2 and c.extras == 0


def test_rpa_sem_carga_fixa_cobre_vagas_como_extra():
    profs = [prof("rpa", c24=0, c12=0, extras=8), prof("e1", c24=2, c12=0)]
    sol = resolver(problema(profs, [setor(dia=(1, 0), noite=(1, 0))], dias=31))
    aloc = por_profissional(sol)
    assert all(a.extra for a in aloc["rpa"])
    assert not any(a.extra for a in aloc["e1"])


def test_teto_total_de_plantoes_no_mes():
    p = prof("e1", c24=7, c12=0, extras=5, max_plantoes=3)
    sol = resolver(problema([p], [setor(dia=(1, 0), noite=(1, 0))]))
    assert len(sol.alocacoes) <= 3


# ---------- setores ----------
def test_cada_plantao_ocupa_um_unico_setor():
    profs = [prof(f"e{i}", c24=7, c12=0) for i in range(6)]
    sol = resolver(problema(profs, [setor("a", dia=(1, 0), noite=(1, 0)), setor("b", dia=(1, 0), noite=(1, 0))]))
    vistos = Counter((a.profissional_id, a.dia, a.opcao) for a in sol.alocacoes)
    assert all(v == 1 for v in vistos.values())
 
# ---------- setor fixo (restrição obrigatória) ----------
def test_nunca_aloca_profissional_fora_do_seu_setor_fixo():
    profs = [prof(f"a{i}", c24=7, c12=0, setor_id="a") for i in range(5)] + [
        prof(f"b{i}", c24=7, c12=0, setor_id="b") for i in range(5)
    ]
    sol = resolver(problema(profs, [setor("a", dia=(1, 0), noite=(1, 0)), setor("b", dia=(1, 0), noite=(1, 0))]))
    setor_fixo = {p["id"]: p["setor_id"] for p in profs}

    assert sol.alocacoes
    assert all(setor_fixo[a.profissional_id] == a.setor_id for a in sol.alocacoes)
    assert sol.estatisticas.total_descobertos == 0  # com efetivo suficiente em cada setor, cobre tudo


def test_falta_em_um_setor_com_sobra_em_outro_nao_gera_alocacao_cruzada():
    # Setor "a" exige 1 enfermeiro por plantão de 24h mas não tem ninguém; "b" tem efetivo de sobra.
    profs = [prof(f"b{i}", c24=7, c12=0, extras=2, setor_id="b") for i in range(8)]
    sol = resolver(problema(profs, [setor("a", dia=(1, 0), noite=(1, 0)), setor("b", dia=(1, 0), noite=(1, 0))]))

    assert not [a for a in sol.alocacoes if a.setor_id == "a"], "ninguém de outro setor pode cobrir o setor a"
    assert all(a.setor_id == "b" for a in sol.alocacoes)
    faltas_a = [d for d in sol.descobertos if d.setor_id == "a"]
    assert sum(d.faltam for d in faltas_a) == 2 * DIAS
    assert not [d for d in sol.descobertos if d.setor_id == "b"]
    assert sol.estatisticas.total_descobertos == 2 * DIAS


def test_extras_tambem_ficam_no_setor_fixo():
    # Demanda alta em "a" com pouco efetivo; o efetivo de "b" (com extras livres) nunca é usado em "a".
    profs = [prof("a1", c24=2, c12=0, extras=1, setor_id="a")] + [
        prof(f"b{i}", c24=8, c12=0, extras=3, setor_id="b") for i in range(8)
    ]
    sol = resolver(problema(profs, [setor("a", dia=(1, 0), noite=(1, 0)), setor("b", dia=(0, 0), noite=(0, 0))]))

    assert all(a.setor_id == "a" for a in sol.alocacoes if a.profissional_id == "a1")
    assert not [a for a in sol.alocacoes if a.setor_id == "a" and a.profissional_id.startswith("b")]


def test_profissional_sem_setor_nao_e_elegivel_a_nenhuma_alocacao():
    sem_setor = prof("x1", c24=7, c12=0, extras=3)
    sem_setor.pop("setor_id")
    sol = resolver(problema([sem_setor], [setor("s1", dia=(1, 0), noite=(1, 0))]))

    assert sol.alocacoes == []
    assert sol.estatisticas.total_descobertos == 2 * DIAS


def test_setor_fixo_inexistente_no_problema_nao_e_elegivel():
    # Profissional de um setor que não faz parte do problema (ex.: setor fora do escopo) não cobre outro setor.
    sol = resolver(problema([prof("o1", c24=7, c12=0, setor_id="outro")], [setor("s1", dia=(1, 0), noite=(1, 0))]))

    assert sol.alocacoes == []
    assert sol.estatisticas.total_descobertos == 2 * DIAS


def test_contrato_rejeita_alocacao_fixa_fora_do_setor_fixo():
    with pytest.raises(ValueError, match="fora do setor fixo"):
        problema(
            [prof("e1", c24=0, c12=0, extras=1, setor_id="s1")],
            [setor("s1", dia=(0, 0), noite=(0, 0)), setor("s2", dia=(1, 0), noite=(0, 0))],
            alocacoes_fixas=[{
                "extra_id": "extra-cruzado", "profissional_id": "e1", "setor_id": "s2",
                "dia": 3, "opcao": "12d", "tipo": "extra",
            }],
        )

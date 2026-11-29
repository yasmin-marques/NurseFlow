"""Rejeições do contrato de entrada e inviabilidades de alocações fixas."""
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.main import app
from app.schemas import Problema, Solucao
from app.solver import compativel_com_horarios_bloqueados, resolver

client = TestClient(app)


def profissional(pid="e1", formacao="enfermeiro", **extra):
    return {"id": pid, "setor_id": "s1", "formacao": formacao, "carga_24h": 0, "max_extras": 1, **extra}


def setor(sid="s1", enfermeiros=0, tecnicos=0, **extra):
    return {"id": sid, "nome": sid, "plantao24h": {"enfermeiros": enfermeiros, "tecnicos": tecnicos}, **extra}


def fixa(**extra):
    base = {"extra_id": "x1", "profissional_id": "e1", "setor_id": "s1", "dia": 3, "opcao": "12d", "tipo": "extra"}
    return {**base, **extra}


def corpo(**extra):
    base = {
        "versao_contrato": 6,
        "capacidades": ["alocacoes_fixas"],
        "ano": 2026,
        "mes": 9,
        "dias_mes": 30,
        "profissionais": [profissional()],
        "setores": [setor()],
        "parametros": {"tempo_limite_segundos": 10},
    }
    return {**base, **extra}


SUBSETOR = {"id": "sub-a", "nome": "A", "tecnicos": 1}


@pytest.mark.parametrize(
    "extra, mensagem",
    [
        ({"setores": [setor(), setor()]}, "ids de setores duplicados"),
        ({"alocacoes_fixas": [fixa(), fixa(dia=9)]}, "extra_id duplicado"),
        ({"alocacoes_fixas": [fixa(dia=31)]}, "fora do mês"),
        ({"alocacoes_fixas": [fixa(profissional_id="fantasma")]}, "profissional inexistente"),
        ({"alocacoes_fixas": [fixa(setor_id="fantasma")]}, "setor inexistente"),
        ({"setores": [setor(), setor("s2")], "alocacoes_fixas": [fixa(setor_id="s2")]}, "fora do setor fixo"),
        (
            {
                "profissionais": [profissional(formacao="tecnico", subsetor_id="outro")],
                "setores": [setor(subsetores=[SUBSETOR])],
                "alocacoes_fixas": [fixa()],
            },
            "sem vínculo válido com subsetor",
        ),
        ({"profissionais": [profissional(turnos_bloqueados=[{"dia": 31, "turno": "diurno"}])]}, "turnos_bloqueados"),
        ({"profissionais": [profissional(dias_bloqueados=[0])]}, "dias_bloqueados"),
    ],
)
def test_recusa_problema_inconsistente(extra, mensagem):
    with pytest.raises(ValidationError, match=mensagem):
        Problema.model_validate(corpo(**extra))
    assert client.post("/otimizar", json=corpo(**extra)).status_code == 422


@pytest.mark.parametrize(
    "extra",
    [
        {"dias_mes": 27},
        {"dias_mes": 32},
        {"mes": 0},
        {"mes": 13},
        {"profissionais": [profissional(carga_24h=-1)]},
        {"profissionais": [profissional(max_extras=-1)]},
        {"setores": [setor(enfermeiros=-1)]},
        {"parametros": {"tempo_limite_segundos": 0}},
        {"parametros": {"tempo_limite_segundos": 601}},
        {"alocacoes_fixas": [fixa(tipo="regular")]},
    ],
)
def test_recusa_valores_fora_dos_limites(extra):
    assert client.post("/otimizar", json=corpo(**extra)).status_code == 422


def test_resposta_exige_capacidade_de_alocacoes_fixas():
    with pytest.raises(ValidationError):
        Solucao.model_validate(
            {"versao_contrato": 6, "capacidades": [], "alocacoes": [], "descobertos": [], "estatisticas": {}}
        )


@pytest.mark.parametrize(
    "extra, mensagem",
    [
        # Dois extras diferentes no mesmo profissional, setor, dia e turno.
        ({"alocacoes_fixas": [fixa(), fixa(extra_id="x2")]}, "incompatíveis"),
        # Extra num dia bloqueado do profissional.
        ({"profissionais": [profissional(dias_bloqueados=[3])], "alocacoes_fixas": [fixa()]}, "inviável"),
        # Dois extras que violam o descanso obrigatório entre si.
        ({"alocacoes_fixas": [fixa(opcao="24h"), fixa(extra_id="x2", dia=4, opcao="24h")]}, "não encontrou solução"),
    ],
)
def test_extra_impossivel_falha_com_503_em_vez_de_ser_descartado(extra, mensagem):
    with pytest.raises(RuntimeError, match=mensagem):
        resolver(Problema.model_validate(corpo(**extra)))
    resposta = client.post("/otimizar", json=corpo(**extra))
    assert resposta.status_code == 503
    assert mensagem in resposta.json()["detail"]


def test_teto_de_plantoes_limita_alocacoes_regulares():
    solucao = resolver(
        Problema.model_validate(
            corpo(profissionais=[profissional(carga_24h=6, max_plantoes=2, max_extras=0)], setores=[setor(enfermeiros=1)])
        )
    )
    assert len(solucao.alocacoes) == 2
    assert solucao.estatisticas.cargas[0].faltam_24h == 4


@pytest.mark.parametrize("dia, opcao, esperado", [(0, "12d", False), (1, "12d", False), (4, "24h", True)])
def test_horario_bloqueado_considera_o_descanso(dia, opcao, esperado):
    problema = Problema.model_validate(
        corpo(profissionais=[profissional(horarios_bloqueados=[{"inicio_horas": 7, "fim_horas": 31, "descanso_apos_horas": 48}])])
    )
    assert compativel_com_horarios_bloqueados(problema.profissionais[0], dia, opcao, problema.parametros) is esperado

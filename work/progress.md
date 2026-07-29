# GitHub Universe — Progresso

Uma entrada por task concluida. Escrita ao fim de `/execute-task`, depois da evidencia gravada em `docs/progress/github-universe/<TASK-ID>/`.

Formato:

```
## <TASK-ID> — <titulo>
**Data:** YYYY-MM-DD · **Agent:** <agent> · **Evidencia:** docs/progress/github-universe/<TASK-ID>/
- O que foi feito (1-2 linhas)
- Decisoes nao obvias tomadas durante a execucao
- Desvios do plano, se houver, e por que
```

---

## Status por camada

| Camada | Tasks | DONE | Squad |
|--------|-------|------|-------|
| L0 — Fundacao | GU-001 a GU-008 | 0/8 | Todos |
| L1 — Ingestao | GU-101 a GU-108 | 0/8 | Dados |
| L2 — Linguagem | GU-201 a GU-205 | 0/5 | Dados |
| L3 — Agregacao | GU-301 a GU-305 | 0/5 | Dados |
| L4 — Classificacao | GU-401 a GU-406 | 0/6 | Dados |
| L5 — Espacializacao | GU-501 a GU-504 | 0/4 | Dados |
| L6 — Tiles | GU-601 a GU-606 | 0/6 | Dados |
| L7 — Artefatos estaticos | GU-701 a GU-703 | 0/3 | Dados |
| L8 — Motor 3D | GU-801 a GU-810 | 0/10 | Universo |
| L9 — Navegacao | GU-901 a GU-904 | 0/4 | Universo |
| L10 — HUD | GU-1001 a GU-1007 | 0/7 | Interface |
| L11 — Eventos recentes | GU-1101 a GU-1105 | 0/3 (+2 DEFERRED) | Universo |
| L12 — Build e publicacao | GU-1201 a GU-1205 | 0/5 | Infra |
| **Total** | | **0/74** (+2 DEFERRED) | |

## Gates

Tres tasks bloqueiam o resto do projeto e nao podem ser puladas:

| Gate | Task | Bloqueia |
|------|------|----------|
| Tempo e disco do backfill medidos | GU-108 | Passada historica completa (GU-1203) |
| Cobertura de linguagem >= 85% | GU-205 | Build de universo publicado (GU-605) |
| Revisao de privacidade e ToS | GU-1205 | Lancamento publico |

## Tasks deferidas

| Task | Motivo |
|------|--------|
| GU-1101 — receptor de webhooks | Exige servidor HTTP sempre disponivel; eliminado pelo ADR-hospedagem |
| GU-1102 — broadcaster WebSocket | Exige processo de longa duracao (Durable Objects, plano pago) |

Nao promover a `TODO` sem reabrir o `ADR-20260728-hospedagem` — aceitar essas tasks e aceitar custo recorrente.

---

_Nenhuma task concluida ainda._

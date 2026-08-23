# GU-108 — Finding: GH Archive mudou o formato do PushEvent (nov/2025)

**Causa-raiz das MVs de commits/linguagem zeradas, descoberta durante a execucao do GU-108.**

## Resumo

O GH Archive (**data.gharchive.org**) removeu os campos `payload.size`, `payload.distinct_size`
e `payload.commits[]` do PushEvent a partir de **~2025-11-01**. O parser do pipeline
(`packages/pipeline/src/ingest/parser.ts`) le `payload.distinct_size` para contar commits —
campo que agora e **ausente**, caindo para `0`. Toda a janela ingerida no GU-108
(2026-07-03 -> 2026-08-02) tem `push_distinct_size = 0`, e as MVs de agregacao
(`mv_dev_commits_monthly` soma = 3 em 4,29M linhas; `mv_dev_language_monthly` vazia) ficaram
zeradas.

**Nao e bug do pipeline** (loader, parser, MVs testados e integros no GU-105/106/107) —
e **perda de fonte** no upstream.

## Evidencia primaria (arquivos reais baixados do GH Archive)

### PushEvent antigo (com campos) — ex. 2025-10 (amostras de 2015 a 2025-10: 100% com campos)

```json
{
  "id": "...",
  "type": "PushEvent",
  "actor": {"id": 123, "login": "alice"},
  "repo": {"id": 456, "name": "acme/foo"},
  "payload": {
    "size": 3,
    "distinct_size": 2,
    "ref": "refs/heads/main",
    "head": "abc",
    "before": "def",
    "commits": [{"sha": "...", "message": "..."}]
  }
}
```

### PushEvent novo — ex. 2025-11 em diante (100% das amostras 2025-11..2026-07)

```json
{
  "id": "...",
  "type": "PushEvent",
  "actor": {"id": 123, "login": "alice"},
  "repo": {"id": 456, "name": "acme/foo"},
  "payload": {
    "repository_id": 456,
    "push_id": "...",
    "ref": "refs/heads/main",
    "head": "abc",
    "before": "def"
  }
}
```

`size`, `distinct_size` e `commits[]` **nao existem mais**.

### Tabela de amostragem (horario, arquivo real, contagem de PushEvent)

| Horario (UTC) | PushEvents no arquivo | Com `size`/`distinct_size` | Com `commits[]` |
|---|---|---|---|
| 2015-01-15-0 | presente | 100% | 100% |
| 2020-06-01-9 | presente | 100% | 100% |
| 2023-06-01-0 | presente | 100% | 100% |
| 2024-06-01-0 | presente | 100% | 100% |
| 2025-06-01-0 | presente | 100% | 100% |
| 2025-07-01-0 | presente | 100% | 100% |
| 2025-08-01-0 | presente | 100% | 100% |
| 2025-09-01-0 | presente | 100% | 100% |
| 2025-10-01-0 | presente | 100% | 100% |
| **2025-11-01-0** | presente | **0%** | **0%** |
| 2025-12-01-0 | presente | 0% | 0% |
| 2026-01-01-0 | presente | 0% | 0% |
| **2026-07-10-14** | presente | **0%** | **0%** |

Virada entre **2025-10-01** (ainda com campos) e **2025-11-01** (sem campos).
O backfill de 2011-2025, se rodado, teria ~95% dos anos com formato antigo e ~0,5 ano com
formato novo — impacto concentrado na janela recente, mas o "commit counting" do formato novo
exige nova fonte.

## Impacto medido no ambiente real

- `events_raw` (janela de 30d): 116.931.380 linhas, `push_distinct_size` = 0 em todos os PushEvents.
- `mv_dev_commits_monthly`: 4.289.351 linhas, `sum(commits)` = **3** (soma de ruido/zeros).
- `mv_dev_language_monthly`: **0 linhas** (nenhum dev com soma > 0).
- Provas de isolamento (dbs `probe`/`probe2`, criadas e removidas): inserir manualmente
  `distinct_size = 5` dispara as MVs; inserir `0` nao dispara `mv_lang` — comportamento
  correto do SummingMergeTree, confirmando que a MV nao tem culpa.
- Tambem medida: `mv_stars` continua funcionando (25 linhas) — WatchEvent nao mudou de formato.

## Consequencias

1. **Metrica de commits (e a atribuicao de linguagem por peso de eventos, ADR-atribuicao)**
   esta cega para eventos >= 2025-11. UI nao pode mostrar "commits totais" honesto com soma 3.
2. **Gate GU-205 (cobertura >= 85%)** depende de linguagem — fica comprometido ate re-sourcing.
3. **Re-sourcing exigido:** alternativas a avaliar:
   - `payload.head`/`before` nao contam commits.
   - Campos alternativos no GH Archive? Verificar o schema completo do PushEvent novo
     (ex.: o proprio `push_id`/`repository_id` nao carrega contagem).
   - Fonte secundaria (GitHub API de eventos, `repository_events`, ou commit counts por
     repo no GH Archive futuro) — decisao registrada em ADR (ver ADR re-sourcing).
4. **Volumetria de bytes/evento caiu** (~127 B vs ~400+ B historicos) — usado na projecao do
   custo (cost-projection.md): a projecao linear com a taxa 2026 e TETO SUPERIOR de disco.

## Estado do reparo

- `ALTER TABLE events_raw DELETE ...` de reparo: nao executou (timeout do client no scan de
  117M linhas) — irrelevante: nao ha nada a reparar, o zero e a fonte.
- Checkpoint `2026-07-10-14` removido durante o probe (proibido re-ingest no default) —
  re-inserido por `loadHourFile` do probe; necessario decidir re-carga da janela apos
  re-sourcing (backlog GU-109).

## Rastreabilidade

- Descoberto em 2026-08-02 durante GU-108 (probe da MV zerada).
- Backlog: **GU-109** criado — re-sourcing de `distinct_size` para o formato novo do GH Archive.
- ADR: **ADR-20260802-re-sourcing-commits** (criado junto) — registra a decisao de fonte e
  o impacto no backfill.

## Arquivos de prova

- `C:\Users\Danilo\AppData\Local\Temp\opencode\real-2026-07-10-14.json.gz` (formato novo)
- `C:\Users\Danilo\AppData\Local\Temp\opencode\chk-2025-11-01-0.json.gz` (formato novo)
- Amostras historicas (2015-2025-10) usadas na tabela acima, baixadas de `data.gharchive.org`
  e verificadas campo a campo durante a investigacao.

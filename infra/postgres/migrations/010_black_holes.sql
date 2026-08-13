-- Buracos negros e presenca no universo (GU-403, L4-03).
--
-- Modelo de tres estados da classificacao temporal (SDD Secoes 2 e 15 +
-- ADR-20260728-escala-github-completo). O decisor PURA vive em
-- packages/pipeline/src/classify/black-holes.ts (funcao classifyBlackHole);
-- aqui so existem as COLUNAS do estado persistido:
--
--  * is_black_hole TRUE  => conta sem atividade de nenhum tipo ha mais de
--    12 meses (SDD Secao 2: "Conta inativa (>1 ano sem commit) — atrai
--    visualmente, sem luz propria"). Permanece no universo (in_universe TRUE),
--    desenhado como corpo que so atrai.
--  * last_event_at       => maior created_at de QUALQUER evento do dev no
--    GH Archive (fonte: events_raw). Guardado para a animacao de apagamento
--    gradual em 30 dias (SDD Secao 15) e para a reclassificacao em builds
--    seguintes quando a janela rolante avanca. NULL = nunca visto num evento
--    (ex.: membro de org sincronizado via API sem eventos no Archive).
--  * in_universe FALSE   => sem NENHUM evento nos ultimos 24 meses (definicao
--    de "ativo" do ADR-escala-github-completo) ou sem eventos registrados:
--    nao entra no universo — "nao viram nem buraco negro". Nunca DELETE:
--    repos.owner_dev_id -> devs e NO ACTION (migration 004), a remocao de
--    uma linha quebraria a FK; o filtro dos consumidores (L5/L6) e
--    in_universe = true.
--
-- Nao ha CHECK de valores: o vocabulario de estados mora no TS do pipeline
-- (mesma logica de color_class/brightness_class, migration 004) — um CHECK
-- aqui seria uma segunda fonte de verdade que diverge em silencio (regra
-- inviolavel 2). Os DEFAULTS (FALSE/TRUE) mantem devs sincronizados antes
-- desta task em estado neutro ate a proxima execucao do classificador.
ALTER TABLE devs
  ADD COLUMN is_black_hole BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN last_event_at TIMESTAMPTZ,
  ADD COLUMN in_universe BOOLEAN NOT NULL DEFAULT TRUE;

-- Filtro dos consumidores (tiles, shards de detalhe, indice de busca): a
-- varredura final do classificador marca in_universe = false em lote e o
-- indice evita reexaminar as linhas ja excluidas a cada build.
CREATE INDEX devs_in_universe_idx ON devs (in_universe);

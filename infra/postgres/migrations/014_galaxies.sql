-- Galaxias posicionadas em espiral logaritmica (GU-501, L5-01).
--
-- A posicao de CADA galaxia e derivada deterministicamente do seu id
-- (devs.galaxy_id bruto: nome de linguagem Linguist, 'unknown' ou 'mixed' —
-- GU-402) via FNV-1a 64-bit sobre o id + espiral logaritmica
-- (theta = angle*2*pi*2.5, r = R_MIN*6^radius — SDD Secao 5: "posicoes fixas
-- no espaco, nao se movem entre snapshots"). O mesmo id cai no mesmo ponto
-- entre builds; a ordenacao do manifest pode mudar sem mover galaxia nenhuma.
--
-- DECISOES ESTRUTURAIS (evidencia completa em GU-501/summary.md):
--
--  * id TEXT PRIMARY KEY: o galaxy_id bruto de devs. 'unknown' (periferia,
--    ADR-atribuicao-de-linguagem) e 'mixed' (zona mista no centro — o halo
--    cromatico entre as galaxias, aceite #5) sao entradas proprias, nao
--    linguagens. Sem CHECK de valores: o vocabulario vive no TS do modulo
--    (spatialize/galaxies.ts), nunca no SQL (regra inviolavel 2 — mesmo
--    precedente do 004/010/012).
--  * name TEXT NOT NULL: mesmo valor do id (nome bruto). O mapeamento para
--    as 12 chaves da paleta de cores e do manifest writer (GU-604), nao da
--    classificacao (decisao GU-402) — por isso color e NULL-able aqui.
--  * pos_x/y/z REAL NOT NULL: toda galaxia emitida tem posicao — quem
--    posiciona e esta tabela; NULL seria galaxia sem ponto (o centroide de
--    nebulosas em 012 e NULL ate a espacializacao, mas a galaxia E a origem
--    da espacializacao — nao ha o que esperar).
--  * Sem CHECK de raio/dev_count/total_commits: as formulas (raio =
--    MIN + SCALE*sqrt(dev_count), espiral, periferia) moram no TS, unica
--    fonte (regra 2).
--  * Sem indice espacial: ~200-1000 linhas, lidas INTEGRALMENTE pelo writer
--    do manifest (GU-604) — um indice por posicao seria peso morto (mesma
--    logica de "cardinalidade pequena" do CLAUDE.md: nada de paginacao para
--    tabelas que cabem num SELECT).
--
-- Recriada a cada run: o spatializer deriva tudo e substitui o conteudo em
-- transacao (DELETE + INSERT atomico, packages/pipeline/src/spatialize/
-- galaxies.ts). Idempotente: o mesmo banco produz o mesmo conteudo.
CREATE TABLE galaxies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT,
  pos_x REAL NOT NULL,
  pos_y REAL NOT NULL,
  pos_z REAL NOT NULL,
  radius REAL NOT NULL,
  dev_count BIGINT NOT NULL,
  total_commits BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Historico mensal de commits por dev (GU-302) — dev_metrics_monthly, tabela
-- particionada por RANGE (month) com 13 particoes: mes corrente + 12 anteriores.
--
-- DESVIO DE NOME REGISTRADO: o acceptance pedia "003_dev_metrics_monthly.sql",
-- mas 003_language_coverage.sql (GU-205) ja existe e o runner
-- (packages/pipeline/src/db/migrate.ts) aplica em ordem lexica — esta migration
-- e a 005 (mesmo desvio do GU-301, registrado).
--
-- POR QUE DUPLICA O CLICKHOUSE (ADR-20260728-divisao-de-armazenamento): o dado
-- tambem vive em mv_dev_commits_monthly (ClickHouse, dono de todo agregado), mas
-- a lente Ascensao/Supernova faz POINT LOOKUP por dev no painel lateral — carga
-- OLTP, "me da a linha do dev X agora". ClickHouse e otimo em GROUP BY sobre
-- bilhoes de linhas e ruim nessa leitura por chave; Postgres e o store de
-- leitura por chave. A duplicacao e deliberada e o sync alimenta esta tabela.
--
-- RESOLUCAO DO OWNER (contradicao do acceptance): o texto original dizia
-- "13 meses (12 rolantes + corrente)" na linha 3 e "sobram 12 particoes" na
-- linha 6. O owner manteve 13 (12 rolantes + mes corrente), coerente com o
-- ADR ("12 meses rolantes", que somados ao mes corrente formam a janela de
-- retencao) — registrado na evidencia.
--
-- ROTACAO POR DROP PARTITION, NUNCA DELETE: a tabela inteira tem ~360M linhas
-- (ADR); um DELETE da particao mais antiga varreria dezenas de milhoes de
-- linhas, geraria bloat e multiplicaria o custo de VACUUM/XVAC. DROP TABLE da
-- particao e O(1) em dados e remete o espaco na hora.
--
-- SEM FK para devs: tabela de historico autonomo, o acceptance nao pede, e a
-- rotacao por DROP PARTITION nao pode depender de FK — uma FK reforcaria o
-- dev deletado (opt-out) e nao adiciona nada a consulta do painel.
--
-- dev_id BIGINT: mesmo dominio do actor_id do GitHub de 004_core_entities.sql
-- (GU-301) — consistencia; o driver pg devolve BIGINT como string, padrao ja
-- medido nos testes.
--
-- SQL estrito e forward-only (runner aplica sozinho e registra em
-- schema_migrations): sem IF NOT EXISTS. A provisao das particoes iniciais
-- acontece DENTRO da migration via chamada a funcao de rotacao — a logica de
-- provisao vive em um unico lugar. CREATE FUNCTION/DROP TABLE/TABLE são
-- transacionais: a chamada na migration e segura e o runner já envolve tudo em
-- BEGIN/COMMIT.
--
-- A funcao e idempotente por construcao: reexecutar com a mesma referencia nao
-- cria nem dropa nada, e retorna o que criou/dropou para log e testes.
CREATE TABLE dev_metrics_monthly (
  dev_id BIGINT NOT NULL,
  month DATE NOT NULL,
  commits INT NOT NULL DEFAULT 0,
  PRIMARY KEY (dev_id, month)
) PARTITION BY RANGE (month);

-- Rotaciona a janela de 13 meses a partir de p_reference:
--   * provisao: cria (se faltarem) as particoes de [ref - 12 months, ref],
--     nomeadas dev_metrics_monthly_YYYY_MM com bounds contiguos
--     [primeiro dia do mes, primeiro dia do mes seguinte) — sem overlap;
--   * retencao: DROP PARTITION de toda particao cujo bounding inferior seja
--     anterior a date_trunc('month', p_reference) - 12 months. As particoes sao
--     descobertas no CATALOGO (pg_inherits), nunca assumidas por nome — o nome
--     so e usado para derivar o mes (formato gerado pela propria funcao).
--   * retorno: arrays com os nomes criados e dropados (observabilidade/teste).
CREATE FUNCTION rotate_dev_metrics_monthly(p_reference DATE DEFAULT CURRENT_DATE)
RETURNS TABLE (created TEXT[], dropped TEXT[])
LANGUAGE plpgsql
AS $$
DECLARE
  v_ref_month DATE;
  v_window_start DATE;
  v_m DATE;
  v_part_name TEXT;
  v_child RECORD;
  v_created TEXT[] := '{}';
  v_dropped TEXT[] := '{}';
BEGIN
  v_ref_month := date_trunc('month', p_reference)::DATE;
  v_window_start := v_ref_month - INTERVAL '12 months';

  -- Provisao das particoes faltantes da janela de 13 meses.
  v_m := v_window_start;
  WHILE v_m <= v_ref_month LOOP
    v_part_name := 'dev_metrics_monthly_' || to_char(v_m, 'YYYY_MM');
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = v_part_name AND n.nspname = 'public'
    ) THEN
      -- %I (identificador) e %L (literal) — bounds gerados por aritmetica de
      -- datas, sem interpolacao de entrada de usuario.
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF dev_metrics_monthly FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_m,
        (v_m + INTERVAL '1 month')::DATE
      );
      v_created := array_append(v_created, v_part_name);
    END IF;
    v_m := (v_m + INTERVAL '1 month')::DATE;
  END LOOP;

  -- Retencao: dropa particoes mais antigas que o inicio da janela.
  FOR v_child IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'dev_metrics_monthly'
  LOOP
    IF v_child.relname ~ '^dev_metrics_monthly_[0-9]{4}_[0-9]{2}$' THEN
      v_m := to_date(
        substring(v_child.relname FROM 'dev_metrics_monthly_([0-9]{4}_[0-9]{2})'),
        'YYYY_MM'
      );
      IF v_m < v_window_start THEN
        EXECUTE format('DROP TABLE %I', v_child.relname);
        v_dropped := array_append(v_dropped, v_child.relname);
      END IF;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_created, v_dropped;
END;
$$;

-- Provisao inicial: cria as 13 particoes da janela corrente. Reexecutar e
-- no-op (idempotente); o runner garante que esta linha roda uma unica vez.
SELECT rotate_dev_metrics_monthly();
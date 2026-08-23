/**
 * `UniverseManifest` — o JSON pequeno que o cliente baixa inteiro no boot
 * (ADR-20260728-tiles-binarios-octree, secao "Manifest (JSON, ~2 MB gzip)").
 *
 * O manifest carrega so o que e global e pequeno: bounds do universo, ~200 galaxias, as
 * nebulosas (GU-405), o recorte de constelacoes (GU-406), os parametros do octree e a URL do
 * `tile_index.bin`. Estrelas NAO cabem aqui — vao nos tiles binarios (`tile-codec.ts`).
 *
 * ## Por que snake_case, ao contrario de `entities.ts`
 *
 * Este arquivo descreve um **wire format**: bytes que chegam da rede, produzidos por
 * `@gu/pipeline` (GU-604) e consumidos por `@gu/universe`/`apps/web`. Os nomes de campo sao
 * exatamente os do exemplo canonico do ADR (`schema_version`, `total_devs`, `dev_count`,
 * `tile_index_url`), e `UniverseManifest` e `z.infer` do schema — logo, o TIPO tambem e
 * snake_case.
 *
 * A divergencia de convencao em relacao a `entities.ts` (camelCase, dominio interno) e
 * **deliberada** e serve de marcador: quando um identificador esta em snake_case no codigo,
 * ele veio da rede e passou por validacao. Converter para camelCase criaria uma camada de
 * traducao entre o ADR e o codigo, e todo bug de digitacao nessa camada seria silencioso
 * (campo virando `undefined` em vez de erro de parse).
 *
 * ## Compatibilidade de versao — decisao tomada em GU-005
 *
 * O ADR mostra `"schema_version": "2.0.0"` no manifest e `schema_version 2` (u16) no header
 * do tile, mas **nao define o que torna duas versoes incompativeis**. Decisao desta task:
 *
 * > Sao a MESMA versao de formato do universo, expressa em dois lugares. O header do tile so
 * > tem um `u16`, entao guarda o MAJOR; o manifest tem espaco para o semver completo.
 * > **Regra: o major de `schema_version` tem que ser igual a `TILE_SCHEMA_VERSION`.**
 * > Minor e patch podem diferir a vontade (forward-compat: um manifest `2.7.1` e aceito por
 * > um cliente construido contra `2.0.0`).
 *
 * Por isso `TILE_SCHEMA_VERSION` e importado de `constants.ts` e nao existe uma segunda
 * constante de versao neste arquivo — duas constantes de versao divergem em silencio, e a
 * que ninguem olha e a que fica errada (mesma logica da regra inviolavel #2).
 *
 * ## Divergencia conhecida com `entities.ts` (RESOLVIDA em GU-501)
 *
 * `Galaxy.name` (`entities.ts`, GU-002) era tipado como `GalaxyLanguage`, isto e, uma das
 * 12 chaves de `GALAXY_COLORS`. O ADR-tiles diz que o manifest tem **~200 galaxias**, e
 * GU-405 assume "200 galaxias x 20 topics". Os dois nao podem estar certos ao mesmo tempo.
 * Aqui vale o ADR: `galaxies[].name` e validado como string nao-vazia. GU-501 (spatialize
 * de galaxias) alinhou `entities.ts` com o ADR: `Galaxy.name` agora e `string`.
 *
 * ## Regra inviolavel #6 codificada no schema
 *
 * "Corte silencioso e proibido" nao e um comentario aqui, e uma validacao: `meta` traz o
 * total que EXISTE ao lado do total que ENTROU (`total_orgs` vs `constellations_included`,
 * `total_nebulas` vs `nebulas_included`), e `UniverseManifestSchema` **rejeita** um manifest
 * cujo recorte nao fecha. Ver `refineRecorte` abaixo.
 */

import { z } from 'zod';
import { TILE_SCHEMA_VERSION } from './constants.js';

/**
 * Marcador colocado em `params` das issues customizadas emitidas por este arquivo. Existe
 * para que `parseManifest` classifique o erro pelo motivo, e nao por comparacao de mensagem
 * (mensagem e texto para humano; `params` e contrato de codigo).
 */
const ISSUE_REASON = {
  schemaVersionIncompatible: 'SCHEMA_VERSION_INCOMPATIBLE',
  schemaVersionMalformed: 'SCHEMA_VERSION_MALFORMED',
  recorteInconsistente: 'RECORTE_INCONSISTENTE',
  coverageInconsistente: 'COVERAGE_INCONSISTENTE',
} as const;

/** `MAJOR.MINOR.PATCH`, so digitos. Sem pre-release/build: o pipeline nao emite esses. */
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Major de um semver, ou `null` se a string nao for `MAJOR.MINOR.PATCH`.
 *
 * Exportada para que GU-604 (writer do manifest) e o cliente usem a MESMA leitura de versao
 * que a validacao usa, em vez de cada lado fatiar a string na mao.
 */
export function schemaVersionMajor(schemaVersion: string): number | null {
  const match = SEMVER_RE.exec(schemaVersion);
  if (match === null) return null;
  // Grupo 1 existe sempre que `exec` casou; o `?? ''` so satisfaz noUncheckedIndexedAccess.
  return Number.parseInt(match[1] ?? '', 10);
}

/**
 * Regra de compatibilidade decidida em GU-005 (ver cabecalho): o major do `schema_version`
 * do manifest tem que bater com `TILE_SCHEMA_VERSION`, que e o mesmo numero gravado no `u16`
 * do header do tile. Minor/patch sao ignorados de proposito.
 *
 * String malformada retorna `false`: sem major legivel nao da para afirmar compatibilidade,
 * e "nao sei" nunca deve ser tratado como "sim" num contrato binario.
 */
export function isSchemaVersionCompatible(schemaVersion: string): boolean {
  return schemaVersionMajor(schemaVersion) === TILE_SCHEMA_VERSION;
}

// ---------------------------------------------------------------------------------------
// Blocos reutilizados
// ---------------------------------------------------------------------------------------

/**
 * Contagem inteira nao-negativa. `z.number()` do Zod 4 ja rejeita `NaN` e `Infinity`, entao
 * um `total_devs: NaN` vindo de uma agregacao quebrada nao passa como "objeto valido".
 */
const CountSchema = z.number().int().min(0);

/**
 * `[x, y, z]` em unidades do universo — mesmo espaco de `Vec3` (`entities.ts`) e do
 * `bbox_min`/`bbox_max` do tile. Tupla de 3, nao `array().length(3)`: a tupla da erro por
 * posicao (`bounds.min.2`) em vez de um erro generico sobre o array inteiro.
 *
 * Os valores viram `f32` no tile; o manifest continua sendo JSON (`f64`). Nao ha checagem de
 * faixa de `f32` aqui — um valor fora de faixa e problema de espacializacao (GU-5xx), nao de
 * transporte, e falhar o boot do cliente por isso seria pior do que renderizar impreciso.
 */
const Vec3Schema = z.tuple([z.number(), z.number(), z.number()]);

/** Identificador opaco do manifest (`"galaxy_js"`, `"neb_react"`, ...). Nunca vazio. */
const IdSchema = z.string().min(1);

/**
 * Cor em hex de 6 digitos com `#`, o formato de `GALAXY_COLORS` (`constants.ts`) e do
 * exemplo do ADR (`"#f7df1e"`). Sem forma curta (`#fff`) e sem alpha: o pipeline emite
 * exatamente o valor de `GALAXY_COLORS`, e aceitar variantes aqui so mascararia um bug de
 * formatacao no writer.
 */
const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, {
  message: 'cor deve ser hex de 6 digitos com # (ex.: "#f7df1e")',
});

// ---------------------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------------------

/**
 * Caixa envolvente de todo o universo. E a raiz do frustum culling e do octree do cliente.
 *
 * Nao ha validacao de `min <= max` aqui: nada no ADR nem em GU-604 define o que fazer com um
 * eixo degenerado (min === max), e inventar essa regra em GU-005 criaria um limiar sem
 * dono. Fica como follow-up para GU-604, que e quem produz o valor.
 */
export const ManifestBoundsSchema = z.object({
  min: Vec3Schema,
  max: Vec3Schema,
});

/**
 * Contagens globais do universo.
 *
 * Os pares `total_orgs`/`constellations_included` e `total_nebulas`/`nebulas_included` sao o
 * coracao desta task: GU-406 recorta as top 2000 orgs de ~5M e GU-405 recorta os top 20
 * topics por galaxia. Sem o total ao lado do incluido, a UI mostraria 2000 constelacoes com
 * cara de "todas as organizacoes do GitHub" — o corte silencioso que a regra inviolavel #6
 * proibe. As contagens nao sao opcionais e nao tem default.
 */
export const ManifestMetaSchema = z.object({
  /** Devs (estrelas) espacializados nesta versao do universo, ja com opt-out aplicado. */
  total_devs: CountSchema,

  /** Repositorios publicos considerados na agregacao. */
  total_repos: CountSchema,

  /** Organizacoes que EXISTEM (~5M). Denominador do recorte de GU-406. */
  total_orgs: CountSchema,

  /** Nebulosas que EXISTEM apos os filtros de GU-405. Denominador de `nebulas_included`. */
  total_nebulas: CountSchema,

  /** Quantas constelacoes ENTRARAM em `constellations[]`. Top N de GU-406 (default 2000). */
  constellations_included: CountSchema,

  /** Quantas nebulosas ENTRARAM em `nebulas[]`. Top N por galaxia de GU-405. */
  nebulas_included: CountSchema,

  /**
   * Cobertura de linguagem em pontos percentuais (GU-205): commits em repos com `language`
   * resolvida / commits totais na janela de 24 meses. Faixa `0..100`, com casas decimais
   * (nao e inteiro: 87.4 e um valor legitimo).
   *
   * O GATE de >= 85% NAO e aplicado aqui. Ele e uma decisao de release do pipeline (GU-205 /
   * GU-605), e um cliente que ja baixou um manifest de 84% deve renderizar o universo com
   * aviso, nao se recusar a bootar. O que este schema garante e que o numero existe, esta na
   * faixa e viaja junto do universo — a metrica honesta da regra inviolavel #7.
   */
  language_coverage_pct: z.number().min(0).max(100),

  /**
   * Cobertura da metrica de commits por janela ingerida (ADR-20260802, GU-109).
   *
   * O GH Archive removeu `payload.distinct_size` do PushEvent em ~2025-11; para esses
   * eventos a metrica de commits e oficialmente **indisponivel** (nunca inventada — regras
   * inviolaveis 6 e 7). Este campo declara, com numeros, quanto da janela tem contagem
   * conhecida: `pushes_with_commit_count` ao lado de `pushes_without_commit_count` (o total
   * ao lado do incluido, como `total_orgs`/`constellations_included`), a janela a que se
   * referem e o `status`.
   *
   * O campo e **obrigatorio** de proposito: cobertura e parte do contrato. Um manifest sem
   * ele nao diz nada sobre a honestidade da metrica de commits — e rejeitado. Nenhum
   * manifest publicado existe ainda, entao tornar obrigatorio nao quebra contrato com
   * cliente; quem publicar a partir de agora e forcado a declarar a cobertura.
   */
  commit_coverage: z.object({
    /**
     * Inicio da janela de ingestao ('YYYY-MM-DD', UTC). Sempre nao-vazia: um
     * manifest publicado cobre uma janela real; quando nada foi ingerido o
     * writer (GU-604) nao deve publicar manifest (commitCoverageFromRuns
     * sinaliza isso devolvendo '' — o sinal interno, nunca o valor emitido).
     */
    window_start: z.string().min(1),
    /** Fim da janela de ingestao ('YYYY-MM-DD', UTC). Mesma regra de `window_start`. */
    window_end: z.string().min(1),
    /** PushEvents com `payload.distinct_size` conhecido na janela. */
    pushes_with_commit_count: CountSchema,
    /** PushEvents sem `payload.distinct_size` (formato novo >= 2025-11) na janela. */
    pushes_without_commit_count: CountSchema,
    status: z.enum(['complete', 'partial', 'unavailable']),
  }),
});

/**
 * Uma galaxia (~200 entradas, cabem no manifest — estrelas nao).
 *
 * `name` e string nao-vazia, NAO `GalaxyLanguage`: ver "Divergencia conhecida" no cabecalho
 * (resolvida em GU-501 — `entities.ts` foi alinhado com o ADR).
 */
export const ManifestGalaxySchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  color: HexColorSchema,
  /** Posicao fixa entre builds (SDD Secao 5 / GU-501). */
  position: Vec3Schema,
  radius: z.number().min(0),
  stats: z.object({
    dev_count: CountSchema,
    /** Commits publicos desde 2011-02-12 (regra inviolavel #7), nao "commits de sempre". */
    total_commits: CountSchema,
  }),
});

/**
 * Uma nebulosa: trending topic / framework, dimensionada por volume de repos com a tag
 * (SDD Secao 2, derivada em GU-405).
 *
 * Campos derivados do aceite de GU-405 ("Cada nebulosa recebe: id, nome, tags, galaxy_id,
 * posicao (centroide das estrelas dos repos com a tag), raio e densidade"). GU-405 nao fixa
 * a UNIDADE de `density`, entao aqui ela e apenas um numero nao-negativo — **a forma final
 * se fecha em GU-405**, e um refinamento de faixa entraria junto com ela.
 */
export const ManifestNebulaSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  /**
   * Topics do GitHub que originaram a nebulosa (`repo_languages.topics`, coletado em
   * GU-204). Pelo menos um: uma nebulosa e por construcao a agregacao de um topic, entao
   * `tags: []` seria uma nebulosa sem causa.
   */
  tags: z.array(z.string().min(1)).min(1),
  /** `Galaxy.id` que contem o centroide. GU-405 seleciona top N topics POR galaxia. */
  galaxy_id: IdSchema,
  /** Centroide das estrelas dos repos com a tag. */
  position: Vec3Schema,
  radius: z.number().min(0),
  density: z.number().min(0),
});

/**
 * Uma constelacao: organizacao com membros ligados por linhas ao no central (SDD Secao 2,
 * agregada em GU-406). So as top N por soma de commits entram — ver `ManifestMetaSchema`.
 *
 * Campos derivados do aceite de GU-406 ("total de membros, soma de commits dos membros,
 * centro (centroide das posicoes dos membros) e no central"). A lista de `member_dev_ids`
 * NAO viaja no manifest: 2000 orgs x milhares de membros estouraria os ~2 MB do manifest, e
 * o ADR reserva o detalhe por entidade para o carregamento sob demanda. **A forma final se
 * fecha em GU-406.**
 */
export const ManifestConstellationSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  /**
   * Galaxia dominante da org, quando existe uma. Opcional de proposito: uma org grande tem
   * membros espalhados por varias galaxias e pode nao ter dominancia definivel — e melhor
   * omitir do que adivinhar (regra inviolavel #7, "nunca uma galaxia adivinhada").
   */
  galaxy_id: IdSchema.optional(),
  /** Centroide das posicoes dos membros. */
  position: Vec3Schema,
  /**
   * Total de membros da org. Minimo 1: `central_dev_id` e obrigatorio, entao uma constelacao
   * com 0 membros seria internamente contraditoria. Uma org no top N por soma de commits
   * tem, por construcao, ao menos um membro.
   */
  member_count: z.number().int().min(1),
  /** Soma de commits publicos dos membros desde 2011-02-12. */
  total_commits: CountSchema,
  /**
   * `devId` do no central (owner, ou membro com mais commits nos repos da org). Faixa
   * `1..4294967295`: e o mesmo `u32` do `dev_id` do tile e a mesma CHECK de `devs.dev_id`
   * (GU-301). Chaveado por `actor_id`, nunca por login (CLAUDE.md).
   */
  central_dev_id: z.number().int().min(1).max(4_294_967_295),
});

/** Parametros do octree que o cliente precisa antes de pedir o primeiro tile. */
export const ManifestOctreeSchema = z.object({
  max_depth: z.number().int().min(0),
  /**
   * Caminho do no raiz no formato `{depth}/{x}/{y}/{z}` do ADR (ex.: `"0/0/0/0"`), que e o
   * mesmo formato da URL do tile (`/tiles/{version}/{depth}/{x}/{y}/{z}.bin`). Validado por
   * regex porque o cliente concatena esse valor numa URL: um separador errado viraria um 404
   * no CDN em vez de um erro de parse.
   */
  root_tile: z.string().regex(/^\d+\/\d+\/\d+\/\d+$/, {
    message: 'root_tile deve estar no formato "{depth}/{x}/{y}/{z}" (ex.: "0/0/0/0")',
  }),
  /** Teto de estrelas por tile (8192 no ADR). Mantem o pico de memoria em O(tile). */
  tile_capacity: z.number().int().min(1),
});

// ---------------------------------------------------------------------------------------
// Schema raiz
// ---------------------------------------------------------------------------------------

/**
 * Objeto do manifest ANTES das validacoes cruzadas. Separado apenas para que
 * `refineRecorte` tenha um objeto ja tipado para inspecionar; o schema publico e
 * `UniverseManifestSchema`.
 *
 * `z.object` (nao `z.strictObject`): chaves desconhecidas sao **removidas**, nao rejeitadas.
 * Isso e o que torna a forward-compat de minor/patch real — um manifest `2.1.0` que ganhou um
 * campo novo continua bootando num cliente construido contra `2.0.0`, que e exatamente a
 * promessa da regra de compatibilidade acima. `strictObject` transformaria toda adicao de
 * campo num bump de major forcado.
 *
 * Consequencia assumida e testada: `parseManifest` nao devolve os campos desconhecidos, entao
 * o objeto validado nao e byte-identico ao JSON de entrada quando ha extras.
 */
const UniverseManifestObjectSchema = z.object({
  /**
   * Instante do build, ISO-8601 em UTC (`2026-07-28T03:00:00Z`). Tambem e o segmento de
   * diretorio das URLs de tile, entao offset (`-03:00`) nao e aceito: `+` e `:` num path de
   * CDN sao ambiguidade gratuita, e o pipeline emite UTC.
   */
  version: z.iso.datetime(),

  /**
   * Semver do formato do universo. O MAJOR tem que ser `TILE_SCHEMA_VERSION` — ver a secao
   * "Compatibilidade de versao" no cabecalho.
   *
   * A checagem esta no proprio schema (e nao so em `parseManifest`) para que o writer de
   * GU-604, que valida com `UniverseManifestSchema` antes de publicar, tambem seja impedido
   * de emitir um manifest incompativel com os tiles que ele acabou de gerar.
   */
  schema_version: z.string().superRefine((value, ctx) => {
    const major = schemaVersionMajor(value);
    if (major === null) {
      ctx.addIssue({
        code: 'custom',
        message: `schema_version ${JSON.stringify(value)} nao e um semver MAJOR.MINOR.PATCH`,
        params: { reason: ISSUE_REASON.schemaVersionMalformed },
      });
      return;
    }
    if (major !== TILE_SCHEMA_VERSION) {
      ctx.addIssue({
        code: 'custom',
        message:
          `schema_version ${JSON.stringify(value)} tem major ${major}, incompativel com ` +
          `TILE_SCHEMA_VERSION ${TILE_SCHEMA_VERSION} — os tiles desta build nao seriam legiveis`,
        params: { reason: ISSUE_REASON.schemaVersionIncompatible },
      });
    }
  }),

  bounds: ManifestBoundsSchema,
  meta: ManifestMetaSchema,

  /** Todas as galaxias (~200). Nao ha recorte aqui — por isso nao ha `galaxies_included`. */
  galaxies: z.array(ManifestGalaxySchema),

  /** As nebulosas incluidas. `length` tem que ser igual a `meta.nebulas_included`. */
  nebulas: z.array(ManifestNebulaSchema),

  /** As constelacoes incluidas. `length` tem que ser igual a `meta.constellations_included`. */
  constellations: z.array(ManifestConstellationSchema),

  octree: ManifestOctreeSchema,

  /**
   * Onde buscar o `tile_index.bin` (bbox e contagem por tile). String nao-vazia, nao
   * `z.url()`: o valor canonico do ADR e um path relativo a raiz
   * (`/universe/2026-07-28T03:00:00Z/tile_index.bin`), que `z.url()` rejeitaria.
   */
  tile_index_url: z.string().min(1),
});

/**
 * Validacoes cruzadas do recorte — a regra inviolavel #6 executavel.
 *
 * Emite TODAS as inconsistencias encontradas (nao para na primeira) para que um manifest
 * torto de GU-604 apareca inteiro no log do build, e nao uma por rodada.
 *
 * Estritamente mais restritivo do que o aceite da task, que so pede que os campos existam:
 * aqui um manifest que MENTE sobre o proprio recorte tambem e rejeitado.
 */
function refineRecorte(
  manifest: z.infer<typeof UniverseManifestObjectSchema>,
  ctx: z.RefinementCtx,
): void {
  const { meta, nebulas, constellations } = manifest;

  if (meta.constellations_included > meta.total_orgs) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'constellations_included'],
      message:
        `constellations_included (${meta.constellations_included}) > total_orgs ` +
        `(${meta.total_orgs}): o recorte nao pode incluir mais orgs do que existem`,
      params: { reason: ISSUE_REASON.recorteInconsistente },
    });
  }

  if (meta.nebulas_included > meta.total_nebulas) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'nebulas_included'],
      message:
        `nebulas_included (${meta.nebulas_included}) > total_nebulas ` +
        `(${meta.total_nebulas}): o recorte nao pode incluir mais nebulosas do que existem`,
      params: { reason: ISSUE_REASON.recorteInconsistente },
    });
  }

  if (constellations.length !== meta.constellations_included) {
    ctx.addIssue({
      code: 'custom',
      path: ['constellations'],
      message:
        `constellations tem ${constellations.length} entradas, mas ` +
        `meta.constellations_included declara ${meta.constellations_included}`,
      params: { reason: ISSUE_REASON.recorteInconsistente },
    });
  }

  if (nebulas.length !== meta.nebulas_included) {
    ctx.addIssue({
      code: 'custom',
      path: ['nebulas'],
      message:
        `nebulas tem ${nebulas.length} entradas, mas ` +
        `meta.nebulas_included declara ${meta.nebulas_included}`,
      params: { reason: ISSUE_REASON.recorteInconsistente },
    });
  }
}

/**
 * Validacoes cruzadas da cobertura de commits — a regra inviolavel #6 aplicada a
 * metrica de commits (ADR-20260802, GU-109).
 *
 * O `status` declarado tem que ser coerente com as contagens; um manifest que
 * declara 'complete' com `pushes_without_commit_count > 0` esta escondendo a
 * janela sem contagem — o corte silencioso que o contrato proibe. Janela
 * invertida (`window_start > window_end`) e geometria impossivel.
 *
 * Emite TODAS as inconsistencias encontradas, como `refineRecorte`.
 */
function refineCommitCoverage(
  manifest: z.infer<typeof UniverseManifestObjectSchema>,
  ctx: z.RefinementCtx,
): void {
  const { meta } = manifest;
  const { commit_coverage: coverage } = meta;
  const { status, pushes_with_commit_count: withCount, pushes_without_commit_count: withoutCount } =
    coverage;

  if (status === 'complete' && withoutCount !== 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'commit_coverage', 'status'],
      message:
        `status 'complete' com ${withoutCount} pushes sem contagem conhecida: ` +
        `a cobertura declarada esconde a janela do formato novo (>= 2025-11)`,
      params: { reason: ISSUE_REASON.coverageInconsistente },
    });
  }

  if (status === 'unavailable' && withCount !== 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'commit_coverage', 'status'],
      message:
        `status 'unavailable' com ${withCount} pushes de contagem conhecida: ` +
        `nada ingerido nao combina com contagens maiores que zero`,
      params: { reason: ISSUE_REASON.coverageInconsistente },
    });
  }

  if (status === 'partial' && (withCount === 0 || withoutCount === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'commit_coverage', 'status'],
      message:
        `status 'partial' exige contagens dos dois lados (com e sem ` +
        `distinct_size), veio with=${withCount}, without=${withoutCount}`,
      params: { reason: ISSUE_REASON.coverageInconsistente },
    });
  }

  if (withCount === 0 && withoutCount === 0 && status !== 'unavailable') {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'commit_coverage', 'status'],
      message:
        `ambas as contagens zeradas (nada ingerido na janela) so combinam com ` +
        `status 'unavailable', veio '${status}'`,
      params: { reason: ISSUE_REASON.coverageInconsistente },
    });
  }

  if (coverage.window_start > coverage.window_end) {
    ctx.addIssue({
      code: 'custom',
      path: ['meta', 'commit_coverage'],
      message:
        `janela invertida: window_start ${JSON.stringify(coverage.window_start)} > ` +
        `window_end ${JSON.stringify(coverage.window_end)} ` +
        `(comparacao lexicografica vale para 'YYYY-MM-DD' UTC)`,
      params: { reason: ISSUE_REASON.coverageInconsistente },
    });
  }
}

/**
 * Schema publico do manifest. E ele que GU-604 usa para validar antes de publicar e que
 * `parseManifest` usa para validar o que chegou da rede — um unico schema para os dois
 * lados, pela mesma razao que `encodeTile`/`decodeTile` moram no mesmo arquivo.
 */
export const UniverseManifestSchema =
  UniverseManifestObjectSchema.superRefine(refineRecorte).superRefine(refineCommitCoverage);

/**
 * O manifest validado. Inferido de `UniverseManifestSchema` (`z.infer`), nunca declarado a
 * mao — uma interface escrita em paralelo ao schema e a segunda fonte de verdade classica.
 *
 * Snake_case por ser wire format; ver o cabecalho deste arquivo.
 */
export type UniverseManifest = z.infer<typeof UniverseManifestSchema>;

/** Aliases dos sub-objetos, para quem consome uma parte sem carregar o manifest inteiro. */
export type ManifestMeta = UniverseManifest['meta'];
export type ManifestGalaxy = UniverseManifest['galaxies'][number];
export type ManifestNebula = UniverseManifest['nebulas'][number];
export type ManifestConstellation = UniverseManifest['constellations'][number];
export type ManifestOctree = UniverseManifest['octree'];
export type ManifestBounds = UniverseManifest['bounds'];

// ---------------------------------------------------------------------------------------
// parseManifest — a fronteira de rede
// ---------------------------------------------------------------------------------------

/** Causa estruturada de uma falha de parse. Discriminante para o cliente decidir o que fazer. */
export type ManifestParseErrorCode =
  /** A string recebida nao e JSON valido (`JSON.parse` lancou). Provavel HTML de erro do CDN. */
  | 'MALFORMED_JSON'
  /** JSON valido, mas nao satisfaz `UniverseManifestSchema` (campo faltando, tipo errado, recorte que nao fecha). */
  | 'INVALID_SHAPE'
  /** Major de `schema_version` != `TILE_SCHEMA_VERSION`. Cliente desatualizado: recarregar o app. */
  | 'SCHEMA_VERSION_INCOMPATIBLE'
  /** A propria validacao lancou (ex.: objeto com getter que joga). Nunca deveria acontecer. */
  | 'VALIDATION_THREW';

/** Uma issue de validacao, com o caminho do campo achatado para leitura em log. */
export interface ManifestParseIssue {
  /** `"meta.constellations_included"`, `"galaxies.0.color"`, `""` para a raiz. */
  readonly path: string;
  /** Codigo do Zod (`invalid_type`, `too_small`, `custom`, ...). */
  readonly code: string;
  readonly message: string;
}

/**
 * Erro de parse. **Nao e uma `Error` e nunca e lancado** — e um valor devolvido, para que o
 * chamador seja obrigado pelo tipo a tratar o caso.
 */
export interface ManifestParseError {
  readonly code: ManifestParseErrorCode;
  /** Resumo de uma linha, ja pronto para log. As issues detalhadas ficam em `issues`. */
  readonly message: string;
  /** Vazio quando `code` e `MALFORMED_JSON` (o JSON nem chegou a ser validado). */
  readonly issues: readonly ManifestParseIssue[];
  /** A excecao original, quando houve uma (`SyntaxError` do `JSON.parse`). Nunca engolida. */
  readonly cause?: unknown;
}

/**
 * Resultado discriminado de `parseManifest`. `ok: true` garante `manifest` presente e
 * validado; `ok: false` garante `error` com causa.
 */
export type ParseManifestResult =
  | { readonly ok: true; readonly manifest: UniverseManifest }
  | { readonly ok: false; readonly error: ManifestParseError };

/** Achata `['galaxies', 0, 'color']` em `"galaxies.0.color"`. Raiz vira `""`. */
function formatIssuePath(path: readonly PropertyKey[]): string {
  return path.map((segment) => String(segment)).join('.');
}

/** Le o marcador de `params` sem assumir a forma exata da issue do Zod. */
function issueReason(issue: z.core.$ZodIssue): string | undefined {
  const params = (issue as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return undefined;
  const reason = (params as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : undefined;
}

/**
 * Valida um manifest vindo da rede. **Nunca lanca, para nenhuma entrada.**
 *
 * Aceita os DOIS formatos de entrada, de proposito:
 *  - o texto cru (`await response.text()`), e entao o `JSON.parse` acontece aqui dentro,
 *    protegido — `JSON.parse` no chamador seria um ponto de throw fora do contrato, e o
 *    aceite da task diz que "a fronteira de rede nunca derruba o boot";
 *  - um valor ja desserializado (`await response.json()`), passado como `unknown`.
 *
 * Nao ha ambiguidade entre os dois: o manifest e sempre um objeto no topo, entao uma `string`
 * na entrada so pode ser texto JSON a desserializar. Um JSON valido cujo topo nao seja objeto
 * (`"null"`, `"[]"`, `"42"`) cai em `INVALID_SHAPE`, nao em `MALFORMED_JSON`.
 *
 * Precedencia de codigos, quando ha mais de um problema: `SCHEMA_VERSION_INCOMPATIBLE` vence
 * `INVALID_SHAPE`. Um manifest de outra major NATURALMENTE tem campos que este schema nao
 * reconhece; reportar "campo faltando" ali mandaria o operador cacar o campo errado quando a
 * acao correta e atualizar o cliente.
 */
export function parseManifest(input: unknown): ParseManifestResult {
  let value: unknown = input;

  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'MALFORMED_JSON',
          message: `entrada nao e JSON valido: ${error instanceof Error ? error.message : String(error)}`,
          issues: [],
          cause: error,
        },
      };
    }
  }

  let result: z.ZodSafeParseResult<UniverseManifest>;
  try {
    result = UniverseManifestSchema.safeParse(value);
  } catch (error) {
    // `safeParse` nao lanca por entrada invalida, mas lanca se a propria entrada explodir ao
    // ser lida (getter que joga, Proxy hostil). Sem este catch, existiria UMA entrada capaz
    // de derrubar o boot — e o aceite diz que nao pode existir nenhuma.
    return {
      ok: false,
      error: {
        code: 'VALIDATION_THREW',
        message: `a validacao do manifest lancou: ${error instanceof Error ? error.message : String(error)}`,
        issues: [],
        cause: error,
      },
    };
  }

  if (result.success) {
    return { ok: true, manifest: result.data };
  }

  const issues: ManifestParseIssue[] = result.error.issues.map((issue) => ({
    path: formatIssuePath(issue.path),
    code: issue.code,
    message: issue.message,
  }));

  const incompatible = result.error.issues.some(
    (issue) => issueReason(issue) === ISSUE_REASON.schemaVersionIncompatible,
  );

  if (incompatible) {
    return {
      ok: false,
      error: {
        code: 'SCHEMA_VERSION_INCOMPATIBLE',
        message: `manifest incompativel com esta build (esperado schema_version major ${TILE_SCHEMA_VERSION})`,
        issues,
      },
    };
  }

  return {
    ok: false,
    error: {
      code: 'INVALID_SHAPE',
      message: `manifest invalido: ${issues.length} problema(s) de validacao`,
      issues,
    },
  };
}

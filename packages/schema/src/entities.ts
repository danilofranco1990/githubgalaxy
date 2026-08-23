/**
 * Entidades do universo (SDD Secao 2 — Hierarquia do Universo).
 *
 * Apenas tipos. Nenhuma funcao, nenhum limiar de classificacao (ver `classification.ts`,
 * GU-003) e nenhum codec (ver `tile-codec.ts`, GU-004). Este arquivo e o vocabulario
 * compartilhado que os outros pacotes (`@gu/pipeline`, `@gu/universe`, `apps/web`)
 * importam — mudar um campo aqui e um contrato de tres pacotes, nao um detalhe local.
 *
 * Coordenadas de posicao sao tuplas `[x, y, z]` em unidades do universo (o mesmo espaco
 * dos `bounds` do manifest e dos `bbox_min`/`bbox_max` do tile), nunca objetos `{x,y,z}` —
 * e o formato que sai direto de um `Float32Array` sem alocar objeto por estrela.
 */

import type { BrightnessClass, ColorClass } from './constants.js';

/** Posicao no espaco do universo: unidades arbitrarias, mesmo eixo do bbox do tile. */
export type Vec3 = readonly [x: number, y: number, z: number];

/**
 * Um desenvolvedor. Layout de campos casa com o corpo do tile binario
 * (ADR-20260728-tiles-binarios-octree) para os campos que viajam no tile; `login`, `name`
 * e `avatarUrl` NAO viajam no tile — sao carregados sob demanda (detalhe de dev) quando o
 * usuario chega no nivel "Sistema estelar".
 */
export interface Star {
  /**
   * Chave estavel do dev: `actor_id` do GH Archive. Nunca usar `login` como chave — logins
   * sao renomeaveis, `actor_id` nao e (ver CLAUDE.md, "actor_login nao e chave estavel").
   */
  readonly devId: number;

  /** Login atual no momento do build. Pode ter sido diferente no passado; nao e chave. */
  readonly login: string;

  /**
   * Nome de exibicao publico. `null` quando o dev nao tem nome publico configurado ou o
   * pipeline ainda nao resolveu esse dado para este dev (nome nao vem do GH Archive; exige
   * a API REST, sujeita a orcamento — mesma limitacao estrutural de `repo_languages`).
   */
  readonly name: string | null;

  readonly avatarUrl: string;

  readonly position: Vec3;

  /** Id da `Galaxy` a que este dev pertence agora. Ver `Galaxy.id`. */
  readonly galaxyId: string;

  /**
   * Classe de cor, derivada de `metrics.commitsTotal` por `classification.ts` (GU-003).
   * Uma estrela nunca muda de cor — a cor e historico de massa (SDD Secao 3).
   */
  readonly colorClass: ColorClass;

  /**
   * Classe de brilho, derivada de `metrics.commits12m` por `classification.ts` (GU-003).
   * Independente da cor (SDD Secao 4): uma supergigante vermelha pode estar apagada
   * (classe IV/V) se parou de commitar publicamente.
   */
  readonly brightnessClass: BrightnessClass;

  readonly metrics: {
    /**
     * Commits publicos totais **desde 2011-02-12** (inicio do GH Archive), somando
     * `payload.distinct_size` de todo `PushEvent` do dev — nao `size`, que infla com
     * merges e pushes de branch duplicados, e nao "todos os commits que o dev ja fez":
     * commits anteriores a 2011-02-12 ou feitos so em repos privados nao entram aqui.
     */
    readonly commitsTotal: number;

    /**
     * Commits publicos nos ultimos 12 meses, mesmo criterio de contagem
     * (`payload.distinct_size`) que `commitsTotal`.
     */
    readonly commits12m: number;

    /** Numero de repositorios publicos distintos com pelo menos um commit deste dev. */
    readonly reposCount: number;

    /** Soma de stars recebidas nos repositorios que este dev possui. */
    readonly starsReceived: number;

    /**
     * Contagem de seguidores derivada de `FollowEvent`s publicos acumulados desde
     * 2011-02-12. Pode ser menor que o numero exibido em github.com: follows anteriores a
     * 2011-02-12 e unfollows nao sao capturados pelo GH Archive.
     */
    readonly followers: number;
  };
}

/**
 * Uma galaxia: agrupa devs por linguagem/stack dominante (SDD Secao 2). `name`
 * e a linguagem Linguist bruta (ou os sentinelas `unknown`/`mixed`) — o ADR de
 * tiles diz ~200 galaxias, entao `name` e string livre, NAO as 12 chaves de
 * `GALAXY_COLORS`. A cor e resolvida no writer do manifest (GU-604) a partir
 * do id; este tipo mantem `color` como string (nunca um hex solto em outro
 * lugar — ver `constants.ts`).
 *
 * Compativel com a entrada `galaxies[]` do manifest (ADR-20260728-tiles-binarios-octree);
 * `GU-005` valida o JSON do manifest com Zod, este tipo e o modelo de dominio equivalente.
 */
export interface Galaxy {
  readonly id: string;

  /** Nome de linguagem Linguist, ou os sentinelas `unknown`/`mixed`. */
  readonly name: string;

  readonly color: string;

  /**
   * Posicao fixa no espaco (SDD Secao 5: "as galaxias tem posicoes fixas no espaco, nao se
   * movem entre snapshots").
   */
  readonly position: Vec3;

  readonly radius: number;

  readonly stats: {
    /** Numero de devs cuja `Star.galaxyId` aponta para esta galaxia. */
    readonly devCount: number;

    /** Soma de `Star.metrics.commitsTotal` de todos os devs desta galaxia. */
    readonly totalCommits: number;
  };
}

/**
 * Um repositorio, orbitando a `Star` do seu dono (SDD Secao 2: "Planeta ... Orbita
 * procedural ao redor da estrela"). Nao tem posicao absoluta propria — a orbita e
 * calculada em runtime a partir de `orbitRadius`/`orbitSpeed` em torno da estrela dona.
 */
export interface Planet {
  readonly id: string;

  readonly name: string;

  /** `devId` da `Star` dona deste repositorio. */
  readonly ownerDevId: number;

  /** Determina o tamanho do planeta (SDD Secao 2: "proporcional a stars do repo"). */
  readonly starsCount: number;

  readonly forksCount: number;

  /**
   * Linguagem primaria do repositorio, resolvida via API REST e cacheada permanentemente
   * em `repo_languages` (ADR-20260728-atribuicao-de-linguagem). `null` enquanto o repo
   * ainda nao foi resolvido — nunca um palpite por heuristica de nome.
   */
  readonly language: string | null;

  readonly orbitRadius: number;

  readonly orbitSpeed: number;
}

/**
 * Satelites de um `Planet`: issues e PRs abertos (SDD Secao 2: "Lua ... Issue / PR
 * ativo"). Agregado por tipo (nao um objeto por item) para manter cardinalidade limitada —
 * a mesma preocupacao de "nada de cardinalidade pequena" do CLAUDE.md se aplica ao
 * extremo oposto aqui: um repo popular pode ter dezenas de milhares de issues abertas.
 */
export interface Moon {
  readonly id: string;

  /** `Planet.id` ao qual esta lua orbita. */
  readonly planetId: string;

  readonly type: 'issue' | 'pr';

  /** Numero de issues/PRs abertos deste tipo no repo, no momento do build do universo. */
  readonly openCount: number;
}

/**
 * Uma organizacao/time, visualizada como constelacao: devs do mesmo org conectados por
 * linhas ao no central (SDD Secao 2).
 */
export interface Org {
  /** Chave estavel: `id` numerico do org no GH Archive (mesma logica de `Star.devId`). */
  readonly orgId: number;

  /** Login atual do org. Nao e chave — organizacoes tambem podem ser renomeadas. */
  readonly login: string;

  readonly name: string | null;

  /** Centroide da constelacao no espaco do universo. */
  readonly position: Vec3;

  /** `devId` de todos os membros conectados a esta constelacao. */
  readonly memberDevIds: readonly number[];

  /**
   * `devId` do no central da constelacao: o owner do org ou, na ausencia de um owner
   * identificavel, o membro com mais commits nos repos do org (SDD Secao 2).
   */
  readonly centralDevId: number;

  /**
   * Commits publicos desde 2011-02-12 na intersecao de repos compartilhados do org
   * (SDD Secao 2: "numero de membros + intersecao de commits").
   */
  readonly totalCommits: number;
}

/**
 * Um dev sem commit publico registrado nos ultimos 12 meses (SDD Secao 2). Mesma condicao
 * de dado que produz `brightnessClass: 'V'` em `Star` — `BlackHole` existe como entidade
 * visual separada porque, sem luz propria, ele para de ser desenhado como estrela emissiva
 * e passa a ser desenhado como corpo que so atrai (efeito visual, SDD Secao 2).
 *
 * Descricoes aqui sao sobre o dado, nunca sobre a pessoa: nao rotulamos a conta como
 * "abandonada" ou "inativa" (CLAUDE.md, Licenca dos dados) — apenas o fato observavel de
 * ausencia de commit publico na janela medida.
 */
export interface BlackHole {
  readonly devId: number;

  readonly login: string;

  /**
   * Data (ISO-8601) do commit publico mais recente encontrado no GH Archive para este dev,
   * ou `null` se nenhum commit publico foi registrado desde 2011-02-12.
   */
  readonly lastPublicCommitAt: string | null;

  readonly position: Vec3;

  /**
   * `Galaxy.id` a que o dev pertencia antes de deixar de ter commits publicos recentes.
   * `null` se o dev nunca teve galaxia resolvida (sempre esteve em `unknown` ou nunca
   * teve linguagem atribuida).
   */
  readonly formerGalaxyId: string | null;
}

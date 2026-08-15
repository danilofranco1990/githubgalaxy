// Constantes do simulador de forcas (GU-503, L5-03) — a UNICA fonte dos
// limiares de geometria/forcas da espacializacao de estrelas.
//
// SDD Secao 5 define 5 forcas com constantes k1..k5 e um limite explicito:
// "deriva poliglota — sutil, max. 15% da distancia galactica". A regra
// inviolavel #2 (CLAUDE.md) manda que QUALQUER limiar numerico do modelo
// more em TypeScript — nunca em SQL. Este arquivo e esse lugar: a geometria
// das galaxias (GU-501) ja vive em spatialize/galaxies.ts; a das forcas vive
// aqui.
//
// ACEITE #3 — "ajustaveis sem recompilar": `ForceConfig` e um objeto tipado
// com defaults (`DEFAULT_FORCE_CONFIG`); o CLI e o fluxo aceitam uma
// sobrescrita parcial (`resolveForceConfig`), e o CLI aplica a precedencia
// CLI > env (`GU_FORCE_K1..K5`, `GU_FORCE_SEED`, `GU_FORCE_MAX_ITERATIONS`,
// `GU_FORCE_CONVERGENCE_FRAC`) > defaults. Mudar a calibracao de um build e
// trocar uma variavel de ambiente, nao recompilar.
//
// VALIDACAO: valores invalidos (negativo, fora de faixa) LANÇAM RangeError —
// a mesma postura dos classificadores (entrada corrompida nunca vira
// calibracao silenciosa).
//
// Calibracao (medida — evidencia GU-503/summary.md, secao "calibracao"):
//   * k1/k2: a repulsao (k2 * m_i * m_j / d², massa = 1 + sqrt(commits)) e a
//     atracao (k1 * sqrt(commits)) equilibram com espacamento local
//     d ~ sqrt(k2*m/k1). k1=1 e k2=0.04 mantem a MAIOR galaxia (7M devs)
//     proxima do raio nominal da formula do GU-501 (medido: R_eq ~ 1.0-1.5x
//     do nominal); galaxias pequenas (raio minimo 100) ficam com nucleo
//     denso — comportamento documentado, ajustavel por env.
//   * k3: forca constelacional = k3 * (total_commits / member_count) da org;
//     0.02 mantem o subcluster visivel sem dominar a atracao ao nucleo.
//   * k4: deriva poliglota = k4 * fracao da linguagem secundaria, clampada a
//     `driftMaxFrac` (15%) da distancia ate a galaxia secundaria. k4=3.0 da
//     ~9% da atracao tipica — "sutil" como o SDD pede.
//   * k5: ruido Perlin = k5 * noise(x, y); 0.1 da jitter de ~1% da atracao
//     tipica — quebra alinhamentos artificiais sem dominar a forma.
//   * forceRef: referencia do passo sigmoide |F|/(|F|+forceRef). Calibrado na
//     ESCALA da forca resultante tipica (medida ~300-400 no trace de uma
//     galaxia de 400 estrelas com k1/k2 default; picos de ~14000 em close
//     encounters). forceRef pequeno (ex: 10) satura o sigmoide para a maioria
//     das estrelas (|F| >> forceRef -> passo ~stepFrac, sempre) e o sistema
//     DERIVA em orcitas caoticas — cada build congela num ponto arbitrario da
//     trajetoria e o aceite #6 (estabilidade entre builds) falha por ~10x.
//     forceRef ~300 mantem o passo proporcional a forca, convergencia rapida
//     perto do minimo do potencial (funcao suave dos dados) e a estabilidade
//     medida entre builds < 0.5% do raio (evidencia GU-503, secao calibracao).

/** Constantes da simulacao de forcas (SDD Secao 5) — aceite #3. */
export interface ForceConfig {
  /** Atracao ao nucleo: forca = k1 * sqrt(commits_total) rumo ao centro da galaxia. */
  readonly k1: number;
  /** Repulsao mutua: multiplica a saida do Barnes-Hut (GU-502), F = k2 * m_i * m_j / d². */
  readonly k2: number;
  /** Atracao constelacional: forca = k3 * (total_commits / member_count) rumo ao centroide dos membros. */
  readonly k3: number;
  /** Deriva poliglota: forca = k4 * fracao da linguagem secundaria rumo a galaxia secundaria. */
  readonly k4: number;
  /** Ruido Perlin: forca = k5 * noise2(x/scale, y/scale) por eixo planar. */
  readonly k5: number;
  /** Seed de todo o ruido (permutacao do Perlin). Default: mesmo valor do gerador sintetico. */
  readonly seed: number;
  /** Teto de iteracoes por galaxia (aceite #5) — estourar e reportado, nunca silencioso. */
  readonly maxIterations: number;
  /** Convergencia: deslocamento medio abaixo de convergenceFrac * raio da galaxia (aceite #5). */
  readonly convergenceFrac: number;
  /** Passo maximo por iteracao no cooling=1: stepFrac * raio da galaxia. */
  readonly stepFrac: number;
  /** Forca de referencia do passo sigmoide: |F|/(|F|+forceRef) — |F|=forceRef da passo meio. */
  readonly forceRef: number;
  /** Cooling minimo (fracao do passo na ultima iteracao). */
  readonly minCooling: number;
  /** Barnes-Hut: limiar de aproximacao (repassado ao GU-502; default do modulo). */
  readonly bhTheta: number;
  /** Barnes-Hut: capacidade da folha (repassado ao GU-502; default do modulo). */
  readonly bhBucketSize: number;
  /** Raio inicial: R * (1 - initialRadiusCommitFrac * rank_commits/(n-1)) — mais commits, mais perto do nucleo. */
  readonly initialRadiusCommitFrac: number;
  /** Ruido angular do angulo dourado: amplitude em fracoes de 2*pi (aceite #2). */
  readonly angularNoiseFrac: number;
  /** z inicial: z0 em [-zInitFrac*R, +zInitFrac*R] em volta do plano da galaxia (aceite #7). */
  readonly zInitFrac: number;
  /** z sutil: deslocamento vertical = zForceFrac * |deslocamento planar| (aceite #7). */
  readonly zForceFrac: number;
  /** z: restauracao suave ao z0 por iteracao (0..1 — disco fino sem clamp). */
  readonly zRestoreK: number;
  /** Perlin espacial: escala do campo = perlinScaleFrac * raio da galaxia. */
  readonly perlinScaleFrac: number;
  /** Deriva poliglota: |forca| <= driftMaxFrac * distancia ate a galaxia secundaria (SDD: max. 15%). */
  readonly driftMaxFrac: number;
}

/** Seed default — mesmo valor do gerador sintetico (bytes "GUNI"), universo reproduzivel. */
export const FORCE_DEFAULT_SEED = 0x47554e49;

/** Defaults da calibracao (header deste arquivo). */
export const DEFAULT_FORCE_CONFIG: ForceConfig = {
  k1: 1.0,
  k2: 0.04,
  k3: 0.02,
  k4: 3.0,
  k5: 0.1,
  seed: FORCE_DEFAULT_SEED,
  maxIterations: 150,
  convergenceFrac: 0.01,
  stepFrac: 0.06,
  forceRef: 300,
  minCooling: 0.05,
  bhTheta: 0.5,
  bhBucketSize: 64,
  initialRadiusCommitFrac: 0.7,
  angularNoiseFrac: 0.05,
  zInitFrac: 0.1,
  zForceFrac: 0.1,
  zRestoreK: 0.05,
  perlinScaleFrac: 0.25,
  driftMaxFrac: 0.15,
};

/** Prefixo das variaveis de ambiente que sobrescrevem os defaults (aceite #3). */
export const FORCE_ENV_PREFIX = 'GU_FORCE_';

/** Campos numericos sobrescreviveis por env (k1..k5 + convergencia/seed/teto). */
const ENV_OVERRIDABLE: readonly (keyof ForceConfig)[] = [
  'k1',
  'k2',
  'k3',
  'k4',
  'k5',
  'seed',
  'maxIterations',
  'convergenceFrac',
];

/**
 * Valida um ForceConfig completo (usado pelos resolve* e pela fronteira do
 * fluxo). Valores invalidos LANÇAM — calibracao corrompida nao entra em
 * silencio no build.
 */
export function validateForceConfig(config: ForceConfig): void {
  for (const key of ['k1', 'k2', 'k3', 'k4', 'k5'] as const) {
    const value = config[key];
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`ForceConfig.${key} invalido: ${String(value)} (esperado numero finito >= 0)`);
    }
  }
  if (!Number.isInteger(config.maxIterations) || config.maxIterations < 1) {
    throw new RangeError(`ForceConfig.maxIterations invalido: ${config.maxIterations} (esperado inteiro >= 1)`);
  }
  if (!Number.isFinite(config.convergenceFrac) || config.convergenceFrac <= 0 || config.convergenceFrac > 0.5) {
    throw new RangeError(
      `ForceConfig.convergenceFrac invalido: ${config.convergenceFrac} (esperado 0 < frac <= 0.5)`,
    );
  }
  if (!Number.isFinite(config.stepFrac) || config.stepFrac <= 0 || config.stepFrac > 1) {
    throw new RangeError(`ForceConfig.stepFrac invalido: ${config.stepFrac} (esperado 0 < frac <= 1)`);
  }
  if (!Number.isFinite(config.forceRef) || config.forceRef <= 0) {
    throw new RangeError(`ForceConfig.forceRef invalido: ${config.forceRef} (esperado > 0)`);
  }
  if (!Number.isFinite(config.minCooling) || config.minCooling <= 0 || config.minCooling > 1) {
    throw new RangeError(`ForceConfig.minCooling invalido: ${config.minCooling} (esperado 0 < frac <= 1)`);
  }
  if (!Number.isFinite(config.bhTheta) || config.bhTheta < 0) {
    throw new RangeError(`ForceConfig.bhTheta invalido: ${config.bhTheta} (esperado >= 0)`);
  }
  if (!Number.isInteger(config.bhBucketSize) || config.bhBucketSize < 1) {
    throw new RangeError(`ForceConfig.bhBucketSize invalido: ${config.bhBucketSize} (esperado inteiro >= 1)`);
  }
  for (const key of ['initialRadiusCommitFrac', 'angularNoiseFrac', 'zInitFrac', 'zForceFrac', 'zRestoreK', 'perlinScaleFrac', 'driftMaxFrac'] as const) {
    const value = config[key];
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`ForceConfig.${key} invalido: ${String(value)} (esperado 0..1)`);
    }
  }
  if (!Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffff_ffff) {
    throw new RangeError(`ForceConfig.seed invalido: ${config.seed} (esperado inteiro u32)`);
  }
}

/**
 * Parcial tipada de ForceConfig — o que o CLI/env passam para sobrescrever.
 * Mapeamento explicito com `-readonly`: `Partial` homomorfico PRESERVARIA o
 * `readonly` de ForceConfig e impediria montar o patch no CLI/env.
 */
export type ForceConfigPatch = { -readonly [K in keyof ForceConfig]?: ForceConfig[K] };

/**
 * Junta um patch sobre os defaults e valida o resultado (aceite #3).
 * Campos ausentes ficam com o default; campos invalidos LANÇAM.
 */
export function resolveForceConfig(patch: ForceConfigPatch = {}): ForceConfig {
  const merged: ForceConfig = { ...DEFAULT_FORCE_CONFIG, ...patch };
  validateForceConfig(merged);
  return merged;
}

function parseEnvNumber(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new RangeError(`${key} deve ser numerico, recebido: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/** camelCase -> SCREAMING_SNAKE_CASE (maxIterations -> MAX_ITERATIONS). */
function envKeyFor(configKey: keyof ForceConfig): string {
  return configKey.replace(/([A-Z])/g, '_$1').toUpperCase();
}

/**
 * Sobrescrita por variavel de ambiente (aceite #3): GU_FORCE_K1..K5,
 * GU_FORCE_SEED, GU_FORCE_MAX_ITERATIONS, GU_FORCE_CONVERGENCE_FRAC.
 * Variaveis ausentes nao alteram nada; presentes mas invalidas LANÇAM
 * (nunca calibracao corrompida em silencio).
 */
export function forceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ForceConfig {
  const patch: ForceConfigPatch = {};
  for (const key of ENV_OVERRIDABLE) {
    const parsed = parseEnvNumber(env, `${FORCE_ENV_PREFIX}${envKeyFor(key)}`);
    if (parsed !== undefined) {
      patch[key] = parsed;
    }
  }
  return resolveForceConfig(patch);
}

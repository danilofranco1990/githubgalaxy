/**
 * Seeds da pulsacao da corona (GU-805, SDD Secao 14).
 *
 * A corona pulsa com `sin(time * frequency + seed)` POR INSTANCIA — sem seed
 * per-instancia, todas as estrelas do universo piscariam em sincronia (o "pisca-pisca"
 * que o CLAUDE.md proibe). Este modulo define de onde o `seed` (fase, em radianos)
 * vem, em dois pontos:
 *
 * == `coronaSeed(devId)` — a regra do modelo (aceite #4) ==
 * O SDD/CLAUDE.md mandam derivar o seed do `devId` (chave estavel do dev, nunca o
 * login). Funcao pura e deterministica: mesmo devId -> mesma fase, devIds diferentes
 * -> fases decorrelacionadas (hash de 32 bits, mix Wang).
 *
 * == `coronaSeedFromMetrics` — o que roda na GPU (desvio registrado) ==
 * O contrato GPU do GU-804 liga 7 atributos instanciados no tile e NAO inclui o
 * `devId` (GU-804: "o contrato que o shader do GU-805 le"). Adicionar um oitavo
 * atributo ao StarPool e mudanca de contrato fora do escopo desta task. O vertex
 * shader entao computa a fase das unicas `uint` por estrela que existem na GPU — as
 * tres metricas — com o MESMO mix de 32 bits, e `coronaSeedFromMetrics` e o espelho
 * TS dessa aritmetica (testes de determinismo e decorrelacao).
 *
 * Consequencia aceita e documentada: estrelas com a MESMA tupla (metricMass,
 * metricRecent, metricImpact) pulsam em fase. Sao estrelas visualmente identicas
 * (mesmo raio, mesma cor, mesmo brilho) — a correlacao residual nao e observavel como
 * artefato; o que a regra proibe (sincronia GLOBAL) nao acontece. Se no futuro o
 * devId na GPU for exigido, basta adicionar o atributo instanciado `devId` (u32,
 * zero-copia — o tile ja o carrega) e trocar a funcao do vertex por `coronaSeed`.
 */

// ---------------------------------------------------------------------------------------
// Hash de 32 bits (mix Wang) — mesma estrutura no TS e no GLSL (star.vert.ts)
// ---------------------------------------------------------------------------------------

/**
 * Hash de 32 bits (mix Wang: xor-shift + multiplos impares). `Math.imul` preserva o
 * wrap de 32 bits (multiplicacao truncada), `>>> 0` mantem o resultado como uint32.
 * O GLSL espelha exatamente esta sequencia de operacoes com `uint` (o wrap de uint em
 * GLSL ES 3.0 e modulo 2^32, como em C).
 */
export function hashU32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Converte um uint32 em fase `[0, 2π)` — a forma do seed consumida por `sin(...)`. */
function phaseFromU32(h: number): number {
  // 24 bits (mascara) e nao 32: `float` tem mantissa de 24 bits, entao
  // `float(h & 0xFFFFFF) / 16777216.0` e exato no GLSL; o TS espelha com a mesma
  // mascara. A granularidade de fase (~2^-24 do circulo) e irrelevante visualmente.
  return ((h & 0xffffff) / 16777216) * Math.PI * 2;
}

// ---------------------------------------------------------------------------------------
// API publica
// ---------------------------------------------------------------------------------------

/**
 * Fase da corona derivada do `devId` (aceite #4) — `[0, 2π)`, deterministica.
 * A aritmetica (hash de 32 bits + mascara de 24) espelha o que a GPU faz com as
 * metricas (`coronaSeedFromMetrics`), para que o modelo e o shader tenham a MESMA
 * distribuicao de fases.
 */
export function coronaSeed(devId: number): number {
  return phaseFromU32(hashU32(devId >>> 0));
}

/**
 * Espelho TS da funcao `coronaSeedFromMetrics` do vertex shader (star.vert.ts): mixa
 * as tres metricas `u32` do tile com a mesma sequencia de operacoes do GLSL
 * (`h ^= b + 0x9e3779b9 + (h << 6) + (h >> 2)` por metrica, depois `hashU32`) e
 * devolve a fase `[0, 2π)`. Existe para os testes de determinismo/decorrelacao do
 * caminho GPU; o shader e o consumidor real.
 *
 * Parenteses EXPLICITOS em toda operacao: `+` tem precedencia maior que `>>>` em JS, e
 * uma soma sem parenteses (`x >>> 0 + c`) viraria um shift por `0 + c` — o bug de
 * precedencia mais silencioso que existe nessa aritmetica.
 */
export function coronaSeedFromMetrics(metricMass: number, metricRecent: number, metricImpact: number): number {
  let h = metricMass >>> 0;
  h = (h ^ (((metricRecent >>> 0) + 0x9e3779b9 + ((h << 6) >>> 0) + (h >>> 2)) >>> 0)) >>> 0;
  h = (h ^ (((metricImpact >>> 0) + 0x9e3779b9 + ((h << 6) >>> 0) + (h >>> 2)) >>> 0)) >>> 0;
  return phaseFromU32(hashU32(h));
}
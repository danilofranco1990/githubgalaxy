/**
 * Configuração do post-processing com bloom seletivo (GU-806, L8)
 * — src/render/postfx.ts.
 *
 * A lógica pura e testável do `PostFX.tsx`. É aqui que mora TUDO o que o
 * componente decide, em TS puro, para que o vinculo com o modelo (@gu/schema e
 * os `BRIGHTNESS_PARAMS` do GU-805) seja provado em jsdom — o componente em si
 * monta `EffectComposer`/`Bloom` reais, que exigem WebGL (GU-808 mede o custo).
 *
 * == Por que o bloom é seletivo por CONSTRUÇÃO (aceite #2/#3) ==
 * O `BloomEffect` do postprocessing usa um `luminanceThreshold`: só os pixels
 * cuja luminance ULTRAPASSA o limiar produzem bloom (o resto é rejeitado no
 * passo de luminance). O shader de estrela do GU-805 já emite radiance por
 * CLASSE de brilho (`baseColor * radiance`, radiance = EMISSION_TABLE[c] *
 * luminance) e a classe V emite ZERO (cinza fosco, `MATTE_GRAY`). Logo:
 *
 *   - classes emissivas (Ia..IV): o pixel final tem luminance proporcional a
 *     `brightnessClass` -> florescem, Ia com muito mais intensidade que II/III;
 *   - classe V: o pixel final e o cinza `MATTE_GRAY` puro (emissão 0) -> sua
 *     luminance fica ABAIXO do limiar derivado do próprio `MATTE_GRAY` -> não
 *     contribui para o bloom (aceite #3).
 *
 * O limiar (threshold) não é um número mágico: é derivado do `MATTE_GRAY_RGB`
 * do modelo (a única cor que a classe V produz). Isso respeita a regra #2 —
 * o limiar de corte entre "floresce" e "não floresce" vem dos parâmetros
 * visuais de brilho do GU-805, nunca hardcoded aqui.
 *
 * == Qualidade degradável (aceite #5) ==
 * Em GPU fraca o `EffectComposer` reduz o `resolutionScale` (a resolução do
 * framebuffer pós-processado, que inclui o bloom) e, em `low`, também o raio do
 * blur — degrada progressivamente em vez de desligar o efeito por completo.
 */

import { BRIGHTNESS_PARAMS, MATTE_GRAY_RGB } from '../shaders/star-tables.js';

// ---------------------------------------------------------------------------------------
// Luminance perceptual (mesmos pesos Rec.709 do shader do postprocessing)
// ---------------------------------------------------------------------------------------

/** Peso da luminance verde — exponho para o teste checar a derivada do limiar. */
export const LUMINANCE_RED_WEIGHT = 0.2126;
export const LUMINANCE_GREEN_WEIGHT = 0.7152;
export const LUMINANCE_BLUE_WEIGHT = 0.0722;

/**
 * Luminance perceptual Rec.709 de uma cor rgb 0..1 — o mesmo cálculo que o
 * postprocessing usa pro threshold. `#6b7280` (MATTE_GRAY) ~ 0.445.
 */
export function luminanceOf(color: readonly [number, number, number]): number {
  return (
    LUMINANCE_RED_WEIGHT * color[0] +
    LUMINANCE_GREEN_WEIGHT * color[1] +
    LUMINANCE_BLUE_WEIGHT * color[2]
  );
}

// ---------------------------------------------------------------------------------------
// Limiar derivado do modelo (aceites #2/#3, regra #2)
// ---------------------------------------------------------------------------------------

/**
 * Luminance da classe V: a do `MATTE_GRAY` do modelo (a única cor que ela
 * produz, pois `emission = 0`). É o teto do que a classe V pode emitir.
 */
export const MATTE_LUMINANCE = luminanceOf(MATTE_GRAY_RGB);

/**
 * Margem do limiar sobre a luminance da classe V. `threshold = matteLuminance +
 * margin` garante que, com o `luminanceSmoothing` (suaviza o corte) e o
 * anti-alias das bordas da corona, a classe V nunca cruza o limiar; o valor é
 * um parâmetro VISUAL de efeito (não um limiar de classificação — regra #2).
 */
export const LUMINANCE_MARGIN = 0.15;

/**
 * O limiar do bloom derivado do modelo: a luminance da classe V mais uma
 * margem. Pixel com luminance < este valor (incl. toda a classe V) não floresce;
 * acima (classes emissivas, Ia com folga) floresce — com intensidade crescente
 * por `brightnessClass`.
 */
export function resolveBloomThreshold(margin = LUMINANCE_MARGIN): number {
  if (!Number.isFinite(margin)) {
    throw new RangeError(`margin deve ser um numero finito: ${String(margin)}`);
  }
  return MATTE_LUMINANCE + margin;
}

// ---------------------------------------------------------------------------------------
// Qualidade degradável (aceite #5)
// ---------------------------------------------------------------------------------------

/** Nivel de qualidade do post-processing. */
export type BloomQuality = 'high' | 'medium' | 'low';

/** Configuração de post-processing que o `PostFX` aplica. */
export interface BloomConfig {
  /** Resolução do framebuffer do `EffectComposer` (1 = nativa, < 1 degrada). */
  readonly resolutionScale: number;
  /** Limiar de luminance (acima = floresce): derivado do modelo (regra #2). */
  readonly luminanceThreshold: number;
  /** Suavização do corte do limiar (`effect.luminanceSmoothing`). */
  readonly luminanceSmoothing: number;
  /** Intensidade global do bloom. */
  readonly intensity: number;
  /** Raio do blur (mipmap). */
  readonly radius: number;
  /** true = bloom por mipmap (moderno, não-resolução-era). */
  readonly mipmapBlur: boolean;
}

/**
 * Resolve a configuração do bloom para um nível de qualidade. `resolutionScale`
 * cai (high 1 -> medium .75 -> low .5) e o raio do blur encolhe em `low` — a
 * degradação é progressiva (reduz resolução) e NUNCA desliga o bloom por
 * completo (aceite #5). O limiar vem sempre do modelo, independente da
 * qualidade.
 */
export function resolveBloom(quality: BloomQuality): BloomConfig {
  const concrete =
    quality === 'low'
      ? { resolutionScale: 0.5, luminanceSmoothing: 0.06, intensity: 0.9, radius: 0.7 }
      : quality === 'medium'
        ? { resolutionScale: 0.75, luminanceSmoothing: 0.04, intensity: 1.1, radius: 0.85 }
        : { resolutionScale: 1, luminanceSmoothing: 0.03, intensity: 1.25, radius: 0.85 };

  return {
    resolutionScale: concrete.resolutionScale,
    luminanceThreshold: resolveBloomThreshold(),
    luminanceSmoothing: concrete.luminanceSmoothing,
    intensity: concrete.intensity,
    radius: concrete.radius,
    mipmapBlur: true,
  };
}

// ---------------------------------------------------------------------------------------
// Mapeamento do Componente PostFX (testavel sem montar DOM/GPU)
// ---------------------------------------------------------------------------------------

/** Props que o PostFX repassa ao `<EffectComposer>` do @react-three/postprocessing. */
export interface ComposerProps {
  readonly enabled: boolean;
  readonly resolutionScale: number;
  readonly multisampling: number;
}

/** Props que o PostFX repassa ao `<Bloom>` do @react-three/postprocessing. */
export interface BloomProps {
  readonly luminanceThreshold: number;
  readonly luminanceSmoothing: number;
  readonly intensity: number;
  readonly radius: number;
  readonly mipmapBlur: boolean;
}

/** A config exata que o `PostFX` aplica aos dois elementos, em TS puro. */
export interface PostFXConfig {
  /** Props do `EffectComposer`. */
  readonly composer: ComposerProps;
  /** Props do `Bloom`. */
  readonly bloom: BloomProps;
}

/**
 * O que o `PostFX` passa ao `<EffectComposer>`/`<Bloom>` para um dado nivel de
 * qualidade (aceite #4/#5). Função pura: derivada de `resolveBloom(quality)` +
 * a decisão `enabled` e o `multisampling` fixo. O componente `PostFX.tsx` apenas
 * consome isso via `useMemo` e monta os elementos — o contrato fica testável em
 * jsdom sem montar WebGL (jsdom não compila o EffectComposer real).
 */
export function resolvePostFX(quality: BloomQuality, enabled: boolean): PostFXConfig {
  const config = resolveBloom(quality);
  return {
    composer: { enabled, resolutionScale: config.resolutionScale, multisampling: 4 },
    bloom: {
      luminanceThreshold: config.luminanceThreshold,
      luminanceSmoothing: config.luminanceSmoothing,
      intensity: config.intensity,
      radius: config.radius,
      mipmapBlur: config.mipmapBlur,
    },
  };
}

/** Valid order das qualidades (para o teste de monotonicidade). */
export const BLOOM_QUALITIES: readonly BloomQuality[] = ['high', 'medium', 'low'];

// Re-export para o teste confirmar o vinculo com o modelo de emissao.
/** Emissao por classe do modelo de brilho (GU-805) — a fonte da seletividade. */
export const BRIGHTNESS_EMISSION = BRIGHTNESS_PARAMS.map((p) => p.emission);
/**
 * PostFX — post-processing com bloom seletivo (GU-806, L8)
 * — src/render/PostFX.tsx.
 *
 * Componente fino: monta o `EffectComposer` + `Bloom` do @react-three/postprocessing
 * sobre a cena do universe. Nenhuma decisão de parâmetro vive aqui — tudo vem de
 * `resolveBloom(quality)` (src/render/postfx.ts), a lógica pura testável que deriva
 * o limiar do modelo de brilho (regra #2).
 *
 * == Seletividade por construção ==
 * O `BloomEffect` opera por `luminanceThreshold`: só floresce o que estiver acima.
 * O shader de estrela do GU-805 já emite radiance por `brightnessClass` (Ia=1.6...
 * V=0), então:
 *   - o limiar vem de `MATTE_GRAY` (a única cor da classe V) + margem. A classe V
 *     (emissão 0, cinza fosco) fica ABAIXO -> não contribui ao bloom (aceite #3);
 *   - as classes emissivas ficam acima, com intensidade crescente por brilho —
 *     Ia floresce intenso, II/III menos (aceite #2, "não uniforme na cena").
 *
 * == Qualidade degradável (aceite #5) ==
 * `quality: 'high' | 'medium' | 'low'`; `low` reduz o `resolutionScale` do
 * `EffectComposer` (e o raio do blur) — degrada a resolução do pós-processo em
 * GPU fraca em vez de desligar o bloom. Ver `resolveBloom` em postfx.ts.
 *
 * == Testabilidade ==
 * jsdom não tem WebGL, então o `EffectComposer`/`Bloom` reais não montam em
 * teste. A decisão de parâmetros vive em `resolvePostFX(quality, enabled)`
 * (src/render/postfx.ts) — função pura que devolve exatamente o que o
 * `PostFX` repassa aos dois elementos. O `postfx.test.ts` valida essa função
 * sem montar nada (sem jsdom/WebGL); o componente aqui é só o consumo dela.
 */

import { useMemo, type ReactNode } from 'react';
import type {} from '@react-three/fiber';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
import { resolvePostFX, type BloomQuality } from './postfx-core.js';

/** Props do PostFX. */
export interface PostFXProps {
  /**
   * Nivel de qualidade do post-processing (default 'high').
   * - `high`:   bloom em resolução nativa (1.0);
   * - `medium`: resolução 0.75;
   * - `low`:    resolução 0.5 + raio de blur menor — degrada em GPU fraca
   *             (aceite #5), nunca desliga o bloom por completo.
   */
  readonly quality?: BloomQuality;
  /** Desliga o composer inteiro (nenhum post-process). Default: ligado. */
  readonly enabled?: boolean;
}

/** Monta o EffectComposer + Bloom seletivo derivado do modelo de brilho. */
export function PostFX({ quality = 'high', enabled = true }: PostFXProps): ReactNode {
  const { composer, bloom } = useMemo(() => resolvePostFX(quality, enabled), [quality, enabled]);

  return (
    <EffectComposer
      enabled={composer.enabled}
      resolutionScale={composer.resolutionScale}
      multisampling={composer.multisampling}
    >
      <Bloom
        luminanceThreshold={bloom.luminanceThreshold}
        luminanceSmoothing={bloom.luminanceSmoothing}
        intensity={bloom.intensity}
        radius={bloom.radius}
        mipmapBlur={bloom.mipmapBlur}
      />
    </EffectComposer>
  );
}
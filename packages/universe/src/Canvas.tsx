import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Canvas } from '@react-three/fiber';
import { Skybox } from './render/Skybox';
import { applyColorManagement, buildRendererConfig, detectWebGL2 } from './webgl';

export interface UniverseCanvasProps {
  /** Substitui o fallback padrao quando WebGL2 nao esta disponivel. */
  fallback?: ReactNode;
  /** Propagado para o div do Canvas (R3F) ou para o div do fallback. */
  className?: string;
}

export const DEFAULT_FALLBACK_MESSAGE =
  'WebGL2 nao esta disponivel neste navegador. O universo precisa de WebGL2 ' +
  'para renderizar — tente um navegador atualizado (Chrome, Edge, Firefox ou Safari 15+).';

/**
 * Canvas do universo, montavel em qualquer app React (SSR-safe: sem `document`
 * ou sem WebGL2, renderiza o fallback informativo em vez de tela preta).
 */
export function UniverseCanvas({ fallback, className }: UniverseCanvasProps) {
  const [webgl2] = useState(() => detectWebGL2());
  const rendererConfig = useMemo(() => buildRendererConfig(), []);

  if (!webgl2) {
    return (
      <div className={className} role="status">
        {fallback ?? <p>{DEFAULT_FALLBACK_MESSAGE}</p>}
      </div>
    );
  }

  return (
    <Canvas
      className={className}
      gl={rendererConfig}
      camera={{ near: 0.1, far: 200_000 }}
      onCreated={({ gl }) => applyColorManagement(gl)}
    >
      <Skybox />
    </Canvas>
  );
}
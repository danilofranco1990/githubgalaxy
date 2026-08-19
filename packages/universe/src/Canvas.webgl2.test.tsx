import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactElement } from 'react';
import * as THREE from 'three';

/** Captura as props passadas ao Canvas do R3F (mock pass-through, sem renderizar). */
const captured = vi.hoisted(
  () =>
    [] as Array<{
      gl?: unknown;
      camera?: { far?: number; near?: number };
      onCreated?: (state: { gl: THREE.WebGLRenderer }) => void;
      children?: unknown;
    }>,
);

vi.mock('@react-three/fiber', () => ({
  Canvas: (props: (typeof captured)[number]) => {
    captured.push(props);
    return null;
  },
}));

// Mantem buildRendererConfig/applyColorManagement reais; so forca detectWebGL2=true
// para exercitar o caminho feliz em ambiente jsdom (que nao tem WebGL2).
vi.mock('./webgl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./webgl')>();
  return { ...actual, detectWebGL2: () => true };
});

import { UniverseCanvas } from './Canvas';
import { Skybox } from './render/Skybox';

const container = document.createElement('div');
document.body.appendChild(container);
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container.innerHTML = '';
  captured.length = 0;
});

describe('UniverseCanvas com WebGL2 (caminho feliz)', () => {
  it('passa gl com antialias + high-performance e camera far 200000 ao Canvas', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas />);
    });
    expect(captured).toHaveLength(1);
    const props = captured[0]!;
    expect(props.gl).toEqual({ antialias: true, powerPreference: 'high-performance' });
    expect(props.camera?.far).toBe(200_000);
    expect(props.camera?.near).toBe(0.1);
  });

  it('monta o Skybox como filho do Canvas (criterio 2: skybox procedural)', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas />);
    });
    const children = captured[0]!.children;
    const childrenList = Array.isArray(children) ? children : [children];
    expect(childrenList.some((child) => (child as ReactElement).type === Skybox)).toBe(true);
  });

  it('aplica ACESFilmic + sRGB no onCreated (criterio 5)', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(<UniverseCanvas />);
    });
    const onCreated = captured[0]!.onCreated!;
    const fakeGl = { toneMapping: 0, outputColorSpace: '' } as unknown as THREE.WebGLRenderer;
    onCreated({ gl: fakeGl });
    expect(fakeGl.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(fakeGl.outputColorSpace).toBe(THREE.SRGBColorSpace);
  });
});
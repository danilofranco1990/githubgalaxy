import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { applyColorManagement, buildRendererConfig, detectWebGL2 } from './webgl';

describe('buildRendererConfig (criterio 5)', () => {
  it('WebGL2 renderer com antialias e high-performance', () => {
    expect(buildRendererConfig()).toEqual({
      antialias: true,
      powerPreference: 'high-performance',
    });
  });
});

describe('applyColorManagement (criterio 5: ACESFilmic + sRGB)', () => {
  it('aplica tone mapping ACESFilmic e espaco de saida sRGB', () => {
    const gl = { toneMapping: 0, outputColorSpace: '' } as unknown as THREE.WebGLRenderer;
    applyColorManagement(gl);
    expect(gl.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(gl.outputColorSpace).toBe(THREE.SRGBColorSpace);
  });
});

describe('detectWebGL2 (criterio 6)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('false sem document (SSR — nao existe canvas)', () => {
    vi.stubGlobal('document', undefined);
    expect(detectWebGL2()).toBe(false);
  });

  it('false em jsdom (WebGL2RenderingContext nao existe)', () => {
    expect(detectWebGL2()).toBe(false);
  });

  it('true quando o canvas expoe webgl2', () => {
    vi.stubGlobal('WebGL2RenderingContext', class {});
    const fakeCanvas = {
      getContext: (type: string) => (type === 'webgl2' ? {} : null),
    };
    vi.spyOn(document, 'createElement').mockReturnValue(fakeCanvas as unknown as HTMLElement);
    expect(detectWebGL2()).toBe(true);
  });

  it('false quando getContext retorna null (sem GPU)', () => {
    vi.stubGlobal('WebGL2RenderingContext', class {});
    const fakeCanvas = { getContext: () => null };
    vi.spyOn(document, 'createElement').mockReturnValue(fakeCanvas as unknown as HTMLElement);
    expect(detectWebGL2()).toBe(false);
  });

  it('false quando getContext lanca (driver quebrado)', () => {
    vi.stubGlobal('WebGL2RenderingContext', class {});
    const fakeCanvas = {
      getContext: () => {
        throw new Error('context creation failed');
      },
    };
    vi.spyOn(document, 'createElement').mockReturnValue(fakeCanvas as unknown as HTMLElement);
    expect(detectWebGL2()).toBe(false);
  });
});
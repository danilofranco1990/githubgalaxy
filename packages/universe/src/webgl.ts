import * as THREE from 'three';

/**
 * Funcoes puras de WebGL/color management — isoladas em modulo proprio para
 * serem testaveis sem canvas real (criterios 5 e 6 da GU-801).
 */

/** Detecta suporte a WebGL2 de forma SSR-safe (sem `document` nao ha canvas). */
export function detectWebGL2(): boolean {
  if (typeof document === 'undefined' || typeof WebGL2RenderingContext === 'undefined') {
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    return canvas.getContext('webgl2') !== null;
  } catch {
    return false;
  }
}

/** Parametros do renderer WebGL2 do Three.js — antialias + alta performance. */
export function buildRendererConfig(): THREE.WebGLRendererParameters {
  return {
    antialias: true,
    powerPreference: 'high-performance',
  };
}

/** Tone mapping ACESFilmic + espaco de saida sRGB (SDD Secao 14, criterio 5). */
export function applyColorManagement(gl: THREE.WebGLRenderer): void {
  gl.toneMapping = THREE.ACESFilmicToneMapping;
  gl.outputColorSpace = THREE.SRGBColorSpace;
}
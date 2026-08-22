export const PACKAGE_NAME = '@gu/universe';

export { UniverseCanvas } from './Canvas';
export type { UniverseCanvasProps } from './Canvas';
export { Skybox } from './render/Skybox';
export { Stars, createStarPool } from './render/Stars';
export type { StarsProps } from './render/Stars';
export { StarPool, DEFAULT_SLOT_CAPACITY, StarPoolError } from './render/StarPool';
export type {
  StarPoolErrorCode,
  StarPoolEvent,
  StarPoolOptions,
  StarPoolStats,
} from './render/StarPool';
export { PostFX } from './render/PostFX.js';
export type { PostFXProps } from './render/PostFX.js';
export {
  resolveBloom,
  resolveBloomThreshold,
  luminanceOf,
  BLOOM_QUALITIES,
  BRIGHTNESS_EMISSION,
  resolvePostFX,
} from './render/postfx-core.js';
export type { BloomConfig, BloomQuality } from './render/postfx-core.js';
export type { PostFXConfig, ComposerProps, BloomProps } from './render/postfx-core.js';
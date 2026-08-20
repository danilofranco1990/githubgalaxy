export const PACKAGE_NAME = '@gu/universe';

export { UniverseCanvas } from './Canvas';
export type { UniverseCanvasProps } from './Canvas';
export { Skybox } from './render/Skybox';
export { Stars, createStarPool } from './render/Stars';
export type { StarsProps } from './render/Stars';
export { DEFAULT_SLOT_CAPACITY, StarPool, StarPoolError } from './render/StarPool';
export type {
  StarPoolErrorCode,
  StarPoolEvent,
  StarPoolOptions,
  StarPoolStats,
} from './render/StarPool';
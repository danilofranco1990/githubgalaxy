import { useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import {
  BACKGROUND_STAR_COUNT,
  BACKGROUND_STAR_MAX_RADIUS,
  BACKGROUND_STAR_MIN_RADIUS,
  BACKGROUND_STARS_SEED,
  deepSpaceGradient,
  generateBackgroundStars,
  generateMilkyWay,
  MILKY_WAY_COUNT,
  MILKY_WAY_RADIUS,
  MILKY_WAY_SEED,
  MILKY_WAY_SIGMA,
  SKYBOX_RADIUS,
} from './skybox-data';

/** Gradiente de deep space por direcao MUNDIAL: t = dir.z em [-1,1] -> [0,1].
 *  dir calculado em espaco mundo (cameraPosition e uniform built-in do Three). */
const GRADIENT_VERTEX = /* glsl */ `
varying vec3 vWorldDir;
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldDir = normalize(worldPos.xyz - cameraPosition);
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const GRADIENT_FRAGMENT = /* glsl */ `
uniform vec3 uColorMin;
uniform vec3 uColorMax;
varying vec3 vWorldDir;
void main() {
  float t = vWorldDir.z * 0.5 + 0.5;
  gl_FragColor = vec4(mix(uColorMin, uColorMax, t), 1.0);
}
`;

/**
 * Skybox procedural (SDD Secao 14): esfera BackSide com gradiente de deep space
 * (#0a0a0f -> #050510 no eixo Z), estrelas de fundo geradas e banda da Via Lactea
 * com particulas gaussianas no Y sobre o plano XZ do universo.
 *
 * O grupo inteiro segue a camera a cada frame: o fundo fica "no infinito" sem
 * custo de reposicionar os buffers. Dados pre-computados uma vez (useMemo) —
 * zero alocacao por frame.
 */
export function Skybox() {
  const groupRef = useRef<THREE.Group>(null);

  const backgroundStars = useMemo(
    () =>
      generateBackgroundStars(
        BACKGROUND_STAR_COUNT,
        BACKGROUND_STARS_SEED,
        BACKGROUND_STAR_MIN_RADIUS,
        BACKGROUND_STAR_MAX_RADIUS,
      ),
    [],
  );
  const milkyWay = useMemo(
    () => generateMilkyWay(MILKY_WAY_COUNT, MILKY_WAY_SEED, MILKY_WAY_RADIUS, MILKY_WAY_SIGMA),
    [],
  );
  const gradientColors = useMemo(() => {
    const min = deepSpaceGradient(0);
    const max = deepSpaceGradient(1);
    return {
      min: new THREE.Color(min.r, min.g, min.b),
      max: new THREE.Color(max.r, max.g, max.b),
    };
  }, []);

  useFrame(({ camera }) => {
    const group = groupRef.current;
    if (group) group.position.copy(camera.position);
  });

  return (
    <group ref={groupRef}>
      {/* Gradiente de deep space: renderiza primeiro (renderOrder -2), sem escrever depth. */}
      <mesh frustumCulled={false} renderOrder={-2}>
        <sphereGeometry args={[SKYBOX_RADIUS, 32, 24]} />
        <shaderMaterial
          side={THREE.BackSide}
          depthWrite={false}
          uniforms={{
            uColorMin: { value: gradientColors.min },
            uColorMax: { value: gradientColors.max },
          }}
          vertexShader={GRADIENT_VERTEX}
          fragmentShader={GRADIENT_FRAGMENT}
        />
      </mesh>

      {/* Estrelas de fundo procedurais: pontos fixos em pixels (sizeAttenuation=false). */}
      <points frustumCulled={false} renderOrder={-1}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[backgroundStars.positions, 3]} />
          <bufferAttribute attach="attributes-size" args={[backgroundStars.sizes, 1]} />
        </bufferGeometry>
        <pointsMaterial size={2} sizeAttenuation={false} depthWrite={false} />
      </points>

      {/* Banda da Via Lactea: particulas com y ~ N(0, sigma) sobre o plano XZ. */}
      <points frustumCulled={false} renderOrder={-1}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[milkyWay.positions, 3]} />
          <bufferAttribute attach="attributes-color" args={[milkyWay.colors, 3]} />
          <bufferAttribute attach="attributes-size" args={[milkyWay.sizes, 1]} />
        </bufferGeometry>
        <pointsMaterial
          size={2}
          sizeAttenuation={false}
          vertexColors
          transparent
          opacity={0.6}
          depthWrite={false}
        />
      </points>
    </group>
  );
}
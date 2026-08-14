/**
 * FOLLOWUP prazo=GU-003 sev=MEDIO (verify.md de GU-002, secao 8): assertar por consumo
 * real as 6 interfaces de `entities.ts` e os nomes de campo de `Star`.
 *
 * Motivo medido: hoje, sem este arquivo, renomear `Star.devId` -> `userId` ou renomear
 * `interface BlackHole` passa `tsc --noEmit` verde, porque nenhum consumidor real existe
 * neste repositorio (ver verify.md de GU-002, mutacoes E e G: "SOBREVIVEU"). Construir um
 * objeto de cada interface com todos os campos e ler os campos pelo nome exato transforma
 * esses renomes em erro de compilacao — `Property 'devId' does not exist`.
 *
 * `vitest` NAO checa tipos (transpila com esbuild — ver CLAUDE.md, "Armadilhas
 * conhecidas"). A protecao real deste arquivo vem de `tsc --noEmit`, nao do `vitest run`.
 * Isso so funciona porque `tsconfig.json` do pacote tem `"include": ["src"]`, que cobre
 * `*.test.ts` alem de `*.ts` — confirmado na evidencia da task (ver summary.md/commands.txt
 * de GU-003: `tsc --listFiles` lista este arquivo, e um erro de digitacao introduzido
 * deliberadamente neste arquivo falhou `tsc --noEmit` antes de ser corrigido).
 */
import { describe, expect, it } from 'vitest';
import type { BlackHole, Galaxy, Moon, Org, Planet, Star, Vec3 } from './entities.js';

describe('Star — todos os campos, lidos pelo nome exato', () => {
  const position: Vec3 = [1, 2, 3];

  const star: Star = {
    devId: 42,
    login: 'octocat',
    name: 'The Octocat',
    avatarUrl: 'https://example.test/avatar.png',
    position,
    galaxyId: 'galaxy-typescript',
    colorClass: 'supergiant_red',
    brightnessClass: 'V',
    metrics: {
      commitsTotal: 12345,
      commits12m: 0,
      reposCount: 7,
      starsReceived: 999,
      followers: 10,
    },
  };

  it('devId e a chave estavel (actor_id) — nunca login', () => {
    expect(star.devId).toBe(42);
  });

  it('login, name e avatarUrl sao legiveis pelo nome exato', () => {
    expect(star.login).toBe('octocat');
    expect(star.name).toBe('The Octocat');
    expect(star.avatarUrl).toBe('https://example.test/avatar.png');
  });

  it('name aceita null (dev sem nome publico configurado)', () => {
    const anon: Star = { ...star, name: null };
    expect(anon.name).toBeNull();
  });

  it('position e a tupla Vec3 [x, y, z]', () => {
    expect(star.position).toEqual([1, 2, 3]);
  });

  it('galaxyId, colorClass, brightnessClass sao legiveis pelo nome exato', () => {
    expect(star.galaxyId).toBe('galaxy-typescript');
    expect(star.colorClass).toBe('supergiant_red');
    expect(star.brightnessClass).toBe('V');
  });

  it('todos os 5 campos de metrics sao legiveis pelo nome exato', () => {
    expect(star.metrics.commitsTotal).toBe(12345);
    expect(star.metrics.commits12m).toBe(0);
    expect(star.metrics.reposCount).toBe(7);
    expect(star.metrics.starsReceived).toBe(999);
    expect(star.metrics.followers).toBe(10);
  });
});

describe('Galaxy — todos os campos', () => {
  const galaxy: Galaxy = {
    id: 'galaxy-typescript',
    name: 'TypeScript',
    color: '#3178c6',
    position: [0, 0, 0],
    radius: 500,
    stats: {
      devCount: 100,
      totalCommits: 50_000,
    },
  };

  it('id, name, color, position, radius sao legiveis pelo nome exato', () => {
    expect(galaxy.id).toBe('galaxy-typescript');
    expect(galaxy.name).toBe('TypeScript');
    expect(galaxy.color).toBe('#3178c6');
    expect(galaxy.position).toEqual([0, 0, 0]);
    expect(galaxy.radius).toBe(500);
  });

  it('stats.devCount e stats.totalCommits sao legiveis pelo nome exato', () => {
    expect(galaxy.stats.devCount).toBe(100);
    expect(galaxy.stats.totalCommits).toBe(50_000);
  });

  it('name aceita o sentinela "unknown" (string livre — ~200 galaxias, resolvido em GU-501)', () => {
    const g: Galaxy = { ...galaxy, name: 'unknown' };
    expect(g.name).toBe('unknown');
  });
});

describe('Planet — todos os campos', () => {
  const planet: Planet = {
    id: 'repo-1',
    name: 'octocat/hello-world',
    ownerDevId: 42,
    starsCount: 10,
    forksCount: 2,
    language: 'TypeScript',
    orbitRadius: 3,
    orbitSpeed: 0.5,
  };

  it('todos os campos sao legiveis pelo nome exato', () => {
    expect(planet.id).toBe('repo-1');
    expect(planet.name).toBe('octocat/hello-world');
    expect(planet.ownerDevId).toBe(42);
    expect(planet.starsCount).toBe(10);
    expect(planet.forksCount).toBe(2);
    expect(planet.language).toBe('TypeScript');
    expect(planet.orbitRadius).toBe(3);
    expect(planet.orbitSpeed).toBe(0.5);
  });

  it('language aceita null (repo ainda nao resolvido)', () => {
    const p: Planet = { ...planet, language: null };
    expect(p.language).toBeNull();
  });

  it('ownerDevId referencia Star.devId', () => {
    expect(planet.ownerDevId).toBe(42);
  });
});

describe('Moon — todos os campos', () => {
  const moon: Moon = {
    id: 'moon-1',
    planetId: 'repo-1',
    type: 'issue',
    openCount: 3,
  };

  it('todos os campos sao legiveis pelo nome exato', () => {
    expect(moon.id).toBe('moon-1');
    expect(moon.planetId).toBe('repo-1');
    expect(moon.type).toBe('issue');
    expect(moon.openCount).toBe(3);
  });

  it('type tambem aceita "pr"', () => {
    const m: Moon = { ...moon, type: 'pr' };
    expect(m.type).toBe('pr');
  });
});

describe('Org — todos os campos', () => {
  const org: Org = {
    orgId: 99,
    login: 'octo-org',
    name: 'Octo Org',
    position: [1, 1, 1],
    memberDevIds: [42, 7],
    centralDevId: 42,
    totalCommits: 100,
  };

  it('todos os campos sao legiveis pelo nome exato', () => {
    expect(org.orgId).toBe(99);
    expect(org.login).toBe('octo-org');
    expect(org.name).toBe('Octo Org');
    expect(org.position).toEqual([1, 1, 1]);
    expect(org.memberDevIds).toEqual([42, 7]);
    expect(org.centralDevId).toBe(42);
    expect(org.totalCommits).toBe(100);
  });

  it('memberDevIds e centralDevId referenciam Star.devId', () => {
    expect(org.memberDevIds).toContain(org.centralDevId);
  });
});

describe('BlackHole — todos os campos', () => {
  const blackHole: BlackHole = {
    devId: 7,
    login: 'ghost',
    lastPublicCommitAt: null,
    position: [0, 0, 0],
    formerGalaxyId: null,
  };

  it('devId identifica o dev mesmo sem luz propria', () => {
    expect(blackHole.devId).toBe(7);
  });

  it('login e legivel pelo nome exato', () => {
    expect(blackHole.login).toBe('ghost');
  });

  it('lastPublicCommitAt e formerGalaxyId aceitam null', () => {
    expect(blackHole.lastPublicCommitAt).toBeNull();
    expect(blackHole.formerGalaxyId).toBeNull();
  });

  it('lastPublicCommitAt aceita string ISO-8601 quando resolvido', () => {
    const bh: BlackHole = { ...blackHole, lastPublicCommitAt: '2024-01-01T00:00:00Z' };
    expect(bh.lastPublicCommitAt).toBe('2024-01-01T00:00:00Z');
  });
});

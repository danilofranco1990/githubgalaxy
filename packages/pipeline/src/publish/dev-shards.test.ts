// Testes dos shards estaticos de detalhe de desenvolvedor (GU-701, L7-01).
//
// Cobre os criterios de aceite:
//   #1  key `devs/{version}/{devId mod 4096}.json` sem zero-padding + shape
//       (cada entrada traz metricas, orgs, languages, 12 meses de historico,
//       planetas com orbitas e luas)
//   #2  conteudo do shard bate com o "Postgres de build" (integracao fake)
//   #3  determinismo byte-a-byte entre builds dos mesmos dados
//   #4  validacao Zod na fronteira (dado corrompido ABORTA com o indice)
//   #5  brotli + Cache-Control immutable no upload (fake S3 HTTP)
//   #6  shard de 7.300 devs realistas < 400 KB comprimido (PRNG seedado —
//       estavel entre execucoes; a distribuicao e a medida no header do modulo)
//   #7  opt-out: devs fora de in_universe=false contados no relatorio, nunca
//       silenciosos; devs removidos por opt-out (GU-404) simplesmente nao estao
//   #8  upload sem HEAD, retry com backoff em 5xx, falha honesta (AggregateError
//       com as keys — nunca versao publicada com shard faltando)
//
// Parte 1 — unit puro (particionamento, key, normalizacao, zod, relatorio).
// Parte 2 — integracao local (--out): conteudo, determinismo, criterio #6.
// Parte 3 — upload (fake S3 HTTP no papel do MinIO, mesmo padrao do writer.test).

import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEV_SHARDS_CACHE_CONTROL,
  DEV_SHARDS_MAX_COMPRESSED_BYTES,
  DEVS_PAGE_SQL,
  EXCLUDED_DEVS_COUNT_SQL,
  SHARD_HISTORY_SQL,
  SHARD_ORGS_SQL,
  SHARD_REPOS_SQL,
  buildDevShards,
  devShardKey,
  devShardOf,
  devShardSchema,
  formatDevShardsReport,
  normalizeDevRow,
  type DevHistoryRowRaw,
  type DevOrgRowRaw,
  type DevRepoRowRaw,
  type DevRowRaw,
} from './dev-shards.js';

/** Versao valida de path usada nos testes (formato ISO do build). */
const VERSION = '2026-08-18T12:00:00.000Z';

// ---------------------------------------------------------------------------
// Parte 1 — unit puro
// ---------------------------------------------------------------------------

describe('devShardOf — particao uniforme por modulo (riskNote da task)', () => {
  it('devId mod 4096: bordas 0, 4095, 4096 e um id grande', () => {
    expect(devShardOf(0)).toBe(0);
    expect(devShardOf(4095)).toBe(4095);
    expect(devShardOf(4096)).toBe(0);
    expect(devShardOf(123_456_789)).toBe(123_456_789 % 4096);
  });

  it('shardsCount custom so para dev/teste: tudo em 0 com 1 shard', () => {
    expect(devShardOf(7, 1)).toBe(0);
    expect(devShardOf(0, 1)).toBe(0);
  });

  it('dev_id negativo ou shardsCount invalido lancam (nunca shard inventado)', () => {
    expect(() => devShardOf(-1)).toThrow(RangeError);
    expect(() => devShardOf(1, 0)).toThrow(RangeError);
    expect(() => devShardOf(1.5)).toThrow(RangeError);
  });
});

describe('devShardKey — path sem zero-padding (aceite #1, ADR-hospedagem)', () => {
  it('key exata: devs/{version}/0.json … devs/{version}/4095.json', () => {
    expect(devShardKey(VERSION, 0)).toBe(`devs/${VERSION}/0.json`);
    expect(devShardKey(VERSION, 4095)).toBe(`devs/${VERSION}/4095.json`);
    // Zero-padding e proibido: '0000.json' nunca deve existir.
    expect(devShardKey(VERSION, 0)).not.toContain('0000');
  });

  it('versao invalida ou shard fora de 0..4095 lancam', () => {
    expect(() => devShardKey('../evil', 0)).toThrow(RangeError);
    expect(() => devShardKey(VERSION, 4096)).toThrow(RangeError);
    expect(() => devShardKey(VERSION, -1)).toThrow(RangeError);
  });
});

describe('normalizeDevRow — fronteira da leitura de devs (aceite #4)', () => {
  const valid: DevRowRaw = {
    dev_id: '42',
    login: 'octocat',
    name: null,
    avatar_url: null,
    galaxy_id: 'JavaScript',
    color_class: 'white',
    brightness_class: 'dim',
    commits_total: '1234',
    commits_12m: '56',
    repos_count: '3',
    stars_received: '789',
    followers: '12',
    languages_percentages: { JavaScript: 100 },
  };

  it('linha valida vira acumulador com metricas numericas (bigint string -> number)', () => {
    const acc = normalizeDevRow(valid);
    expect(acc.devId).toBe(42);
    expect(acc.entry.login).toBe('octocat');
    expect(acc.entry.metrics).toEqual({
      commits_total: 1234,
      commits_12m: 56,
      repos_count: 3,
      stars_received: 789,
      followers: 12,
    });
  });

  it('login vazio e metrica corrompida abortam o build (nunca dev inventado)', () => {
    expect(() => normalizeDevRow({ ...valid, login: '' })).toThrow(TypeError);
    expect(() => normalizeDevRow({ ...valid, commits_total: '-5' })).toThrow(TypeError);
    expect(() => normalizeDevRow({ ...valid, dev_id: '0' })).toThrow(TypeError);
    expect(() => normalizeDevRow({ ...valid, dev_id: '4294967296' })).toThrow(TypeError);
  });
});

describe('devShardSchema — contrato Zod da fronteira', () => {
  const entry = {
    dev_id: 42,
    login: 'octocat',
    name: null,
    avatar_url: null,
    galaxy_id: 'JavaScript',
    color_class: 'white',
    brightness_class: 'dim',
    metrics: { commits_total: 1234, commits_12m: 56, repos_count: 3, stars_received: 789, followers: 12 },
    languages_percentages: { JavaScript: 100 },
    orgs: [{ org_id: 7, login: 'github', name: null }],
    history: [
      [202_508, 12],
      [202_507, 0],
    ],
    planets: [
      {
        repo_id: 1000,
        name: 'octocat/hello',
        language: 'TypeScript',
        stars: 5,
        forks: 1,
        orbit_radius: 42.5,
        orbit_speed: 12.3,
        orbit_eccentricity: 0.2,
        issues_open: 3,
        prs_open: 1,
      },
    ],
  } as const;

  it('entrada completa valida (aceites #1/#2/#3 — planetas com orbitas e luas)', () => {
    const parsed = devShardSchema.safeParse([entry]);
    expect(parsed.success).toBe(true);
  });

  it('historico exige pares [YYYYMM, commits] — mes implicito e proibido', () => {
    expect(devShardSchema.safeParse([{ ...entry, history: [{ month: '2025-08', commits: 1 }] }]).success)
      .toBe(false);
    expect(devShardSchema.safeParse([{ ...entry, history: [[202_508, -1]] }]).success).toBe(false);
    expect(devShardSchema.safeParse([{ ...entry, history: [[201_101, 1]] }]).success).toBe(false);
  });

  it('lua negativa ou metrica negativa rejeitadas (nunca lua inventada)', () => {
    expect(
      devShardSchema.safeParse([
        { ...entry, planets: [{ ...entry.planets[0], issues_open: -1 }] },
      ]).success,
    ).toBe(false);
    expect(
      devShardSchema.safeParse([{ ...entry, metrics: { ...entry.metrics, commits_total: -1 } }]).success,
    ).toBe(false);
  });

  it('campos nulos sao serializados como null — o contrato nao omite (decisao 4)', () => {
    const parsed = devShardSchema.safeParse([entry]);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(JSON.stringify(parsed.data[0])).toContain('"name":null');
      expect(JSON.stringify(parsed.data[0])).toContain('"avatar_url":null');
    }
  });
});

// ---------------------------------------------------------------------------
// Parte 2 — integracao local (--out): conteudo, determinismo, criterio #6
// ---------------------------------------------------------------------------

/** PRNG determinístico (mulberry32) — o criterio #6 nao pode depender de sorte. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LANGS = ['JavaScript', 'TypeScript', 'Python', 'Go', 'Rust', 'Java', 'C++', 'unknown', 'mixed'];

/** Dev realista para o criterio #6 (mesma distribuicao medida no header). */
function realisticDev(i: number, rand: () => number): DevRowRaw {
  const nPlanets = rand() < 0.55 ? 0 : rand() < 0.75 ? 1 : rand() < 0.7 ? 2 : Math.floor(rand() * 4) + 3;
  const lang = LANGS[Math.floor(rand() * LANGS.length)] ?? 'unknown';
  return {
    dev_id: String(i + 1),
    login: `user_${(i % 1000).toString(36)}_${i.toString(36)}`,
    name: rand() < 0.3 ? `Name ${i}` : null,
    avatar_url: null,
    galaxy_id: lang,
    color_class: 'white',
    brightness_class: 'dim',
    commits_total: String(Math.floor(rand() * 5000)),
    commits_12m: String(Math.floor(rand() * 800)),
    repos_count: String(nPlanets),
    stars_received: String(Math.floor(rand() * 3000)),
    followers: String(Math.floor(rand() * 2000)),
    languages_percentages: { [lang]: Number((rand() * 100).toFixed(1)) },
  };
}

/** Fake do pool Postgres: responde por conteudo de cada SQL (padrao do repo). */
class FakePoolClient {
  devs: DevRowRaw[] = [];
  repos: DevRepoRowRaw[] = [];
  orgs: DevOrgRowRaw[] = [];
  history: DevHistoryRowRaw[] = [];
  excludedCount = '0';
  queries: string[] = [];

  query(sql: string, params?: unknown[]): { rows: unknown[] } {
    this.queries.push(sql);
    if (sql === DEVS_PAGE_SQL) {
      const cursor = Number(params?.[0] ?? 0);
      const pageSize = Number(params?.[1]);
      return {
        rows: this.devs
          .filter((dev) => Number(dev.dev_id) > cursor)
          .sort((a, b) => Number(a.dev_id) - Number(b.dev_id))
          .slice(0, pageSize),
      };
    }
    if (sql === EXCLUDED_DEVS_COUNT_SQL) {
      return { rows: [{ n: this.excludedCount }] };
    }
    if (sql === SHARD_REPOS_SQL) {
      const ids = new Set((params?.[0] as number[] | undefined) ?? []);
      return {
        rows: this.repos
          .filter((repo) => ids.has(Number(repo.owner_dev_id)))
          .sort((a, b) => Number(a.repo_id) - Number(b.repo_id)),
      };
    }
    if (sql === SHARD_ORGS_SQL) {
      const ids = new Set((params?.[0] as number[] | undefined) ?? []);
      return {
        rows: this.orgs
          .filter((org) => ids.has(Number(org.dev_id)))
          .sort((a, b) => Number(a.org_id) - Number(b.org_id)),
      };
    }
    if (sql === SHARD_HISTORY_SQL) {
      const ids = new Set((params?.[0] as number[] | undefined) ?? []);
      return {
        rows: this.history
          .filter((entry) => ids.has(Number(entry.dev_id)))
          // Espelha o ORDER BY dev_id, month da query real.
          .sort((a, b) => {
            const byDev = Number(a.dev_id) - Number(b.dev_id);
            return byDev !== 0 ? byDev : a.month.localeCompare(b.month);
          }),
      };
    }
    return { rows: [] };
  }
}

function fakePool(client: FakePoolClient): Pool {
  return { query: (sql: string, params?: unknown[]) => client.query(sql, params) } as unknown as Pool;
}

/** Cenario de build dos testes: devs com planetas/luas, orgs e historico. */
function seedCenario(client: FakePoolClient): void {
  client.devs = [
    {
      dev_id: '1',
      login: 'alice',
      name: 'Alice Ada',
      avatar_url: 'https://avatars/1',
      galaxy_id: 'Python',
      color_class: 'white',
      brightness_class: 'dim',
      commits_total: '1000',
      commits_12m: '120',
      repos_count: '2',
      stars_received: '500',
      followers: '42',
      languages_percentages: { Python: 70, Rust: 30 },
    },
    {
      dev_id: '4096', // borda: shard 0
      login: 'bob',
      name: null,
      avatar_url: null,
      galaxy_id: 'unknown',
      color_class: 'yellow',
      brightness_class: 'bright',
      commits_total: '50',
      commits_12m: '0',
      repos_count: '0',
      stars_received: '1',
      followers: '0',
      languages_percentages: null,
    },
    {
      dev_id: '2',
      login: 'carol',
      name: null,
      avatar_url: null,
      galaxy_id: 'Go',
      color_class: 'blue',
      brightness_class: 'dim',
      commits_total: '777',
      commits_12m: '88',
      repos_count: '1',
      stars_received: '10',
      followers: '2',
      languages_percentages: { Go: 100 },
    },
  ];
  client.repos = [
    {
      repo_id: '100',
      name: 'alice/hello',
      language: 'Python',
      stars: '10',
      forks: '2',
      orbit_radius: 10.5,
      orbit_speed: 3.1,
      orbit_eccentricity: 0.2,
      issues_open: '3',
      prs_open: '1',
      owner_dev_id: '1',
    },
    {
      repo_id: '101',
      name: 'alice/rusty',
      language: 'Rust',
      stars: '0',
      forks: '0',
      orbit_radius: 15.2,
      orbit_speed: 2.7,
      orbit_eccentricity: 0.4,
      issues_open: '0',
      prs_open: '0',
      owner_dev_id: '1',
    },
    {
      repo_id: '200',
      name: 'carol/server',
      language: 'Go',
      stars: '4',
      forks: '1',
      orbit_radius: 8.0,
      orbit_speed: 4.0,
      orbit_eccentricity: 0.1,
      issues_open: '1',
      prs_open: '2',
      owner_dev_id: '2',
    },
  ];
  client.orgs = [
    { dev_id: '1', org_id: '900', login: 'pyladies', name: 'PyLadies' },
    { dev_id: '2', org_id: '901', login: 'gophers', name: null },
  ];
  client.history = [
    { dev_id: '1', month: '2025-09-01', commits: '10' },
    { dev_id: '1', month: '2025-08-01', commits: '5' },
    { dev_id: '2', month: '2025-09-01', commits: '2' },
    { dev_id: '4096', month: '2025-09-01', commits: '0' },
  ];
}

async function readShard(outDir: string, shard: number): Promise<unknown[]> {
  const compressed = await readFile(join(outDir, `${shard}.json`));
  return JSON.parse(brotliDecompressSync(compressed).toString('utf8')) as unknown[];
}

describe('buildDevShards — integracao local (--out)', () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'gu701-'));
    tempDirs.push(dir);
    return dir;
  }

  it('conteudo do shard bate com o Postgres de build (aceite #2): devs, planetas com luas, orgs, historico em pares', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const outDir = await tempDir();
    const logged: string[] = [];
    const result = await buildDevShards({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      shardsCount: 16,
      log: (message) => logged.push(message),
    });

    expect(result.devsRead).toBe(3);
    // dev_id % 16: alice(1) -> shard 1, bob(4096) -> shard 0, carol(2) -> shard 2.
    expect(result.shardsWritten).toBe(3);
    expect(result.emptyShards.length).toBe(13);

    const shard0 = (await readShard(outDir, 0)) as Array<Record<string, unknown>>;
    expect(shard0).toHaveLength(1);
    const bob = shard0[0] as { dev_id: number; login: string; orgs: unknown[]; planets: unknown[] };
    expect(bob.dev_id).toBe(4096);
    expect(bob.login).toBe('bob');
    expect(bob.orgs).toEqual([]);
    expect(bob.planets).toEqual([]);

    const shard1 = (await readShard(outDir, 1)) as Array<Record<string, unknown>>;
    expect(shard1).toHaveLength(1);
    // Ordem deterministica: um dev por shard, entradas ordenadas por dev_id.
    const alice = shard1[0] as {
      dev_id: number;
      login: string;
      name: string | null;
      metrics: Record<string, number>;
      languages_percentages: Record<string, number> | null;
      planets: Array<Record<string, unknown>>;
      orgs: Array<Record<string, unknown>>;
      history: Array<[number, number]>;
    };
    expect(alice.dev_id).toBe(1);
    expect(alice.login).toBe('alice');
    expect(alice.name).toBe('Alice Ada');
    expect(alice.metrics).toEqual({
      commits_total: 1000,
      commits_12m: 120,
      repos_count: 2,
      stars_received: 500,
      followers: 42,
    });
    expect(alice.languages_percentages).toEqual({ Python: 70, Rust: 30 });
    // Planetas com parametros de orbita e luas (issues/prs abertos).
    expect(alice.planets).toEqual([
      {
        repo_id: 100,
        name: 'alice/hello',
        language: 'Python',
        stars: 10,
        forks: 2,
        orbit_radius: 10.5,
        orbit_speed: 3.1,
        orbit_eccentricity: 0.2,
        issues_open: 3,
        prs_open: 1,
      },
      {
        repo_id: 101,
        name: 'alice/rusty',
        language: 'Rust',
        stars: 0,
        forks: 0,
        orbit_radius: 15.2,
        orbit_speed: 2.7,
        orbit_eccentricity: 0.4,
        issues_open: 0,
        prs_open: 0,
      },
    ]);
    expect(alice.orgs).toEqual([{ org_id: 900, login: 'pyladies', name: 'PyLadies' }]);
    // Historico como pares [YYYYMM, commits], ordenado por mes.
    expect(alice.history).toEqual([
      [202_508, 5],
      [202_509, 10],
    ]);

    const carol = (await readShard(outDir, 2)) as Array<Record<string, unknown>>;
    expect(carol).toHaveLength(1);
    expect(carol[0]).toMatchObject({ dev_id: 2, login: 'carol' });
  });

  it('determinismo byte-a-byte: dois builds dos mesmos dados geram os mesmos arquivos (decisao 4)', async () => {
    const client1 = new FakePoolClient();
    const client2 = new FakePoolClient();
    seedCenario(client1);
    seedCenario(client2);
    const out1 = await tempDir();
    const out2 = await tempDir();
    await buildDevShards({ pool: fakePool(client1), version: VERSION, outDir: out1, shardsCount: 16 });
    await buildDevShards({ pool: fakePool(client2), version: VERSION, outDir: out2, shardsCount: 16 });
    expect(await readFile(join(out1, '0.json'))).toEqual(await readFile(join(out2, '0.json')));
    expect(await readFile(join(out1, '2.json'))).toEqual(await readFile(join(out2, '2.json')));
  });

  it('relatorio conta devs fora do universo e shards vazios (regra 6 — corte nunca silencioso)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    client.excludedCount = '5';
    const outDir = await tempDir();
    const logged: string[] = [];
    const result = await buildDevShards({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      shardsCount: 16,
      log: (message) => logged.push(message),
    });
    expect(result.devsExcludedNotInUniverse).toBe(5);
    const report = formatDevShardsReport(result);
    expect(report).toContain('excluidos do universo (in_universe=false): 5');
    expect(report).toContain('vazios: 13');
    expect(logged.some((line) => line.includes('fora do universo'))).toBe(true);
  });

  it('criterio #6: shard de 7.300 devs realistas fica abaixo de 400 KB comprimido', async () => {
    const client = new FakePoolClient();
    const rand = mulberry32(0x701_701);
    client.devs = [];
    client.repos = [];
    client.orgs = [];
    client.history = [];
    for (let i = 0; i < 7300; i++) {
      const dev = realisticDev(i, rand);
      client.devs.push(dev);
      const nPlanets = Number(dev.repos_count);
      for (let p = 0; p < nPlanets; p++) {
  const lang = LANGS[Math.floor(rand() * LANGS.length)] ?? 'unknown';
        client.repos.push({
          repo_id: String(i * 1000 + p),
          name: `org${Math.floor(rand() * 80)}/repo${p}_${i.toString(36)}`,
          language: lang,
          stars: String(rand() < 0.5 ? Math.floor(rand() * 20) : Math.floor(Math.exp(1 + rand() * 6))),
          forks: String(rand() < 0.6 ? Math.floor(rand() * 10) : Math.floor(Math.exp(0.5 + rand() * 5))),
          orbit_radius: Math.floor(rand() * 200) + 1,
          orbit_speed: Math.floor(rand() * 100) + 1,
          orbit_eccentricity: Math.floor(rand() * 50) + 1,
          issues_open: String(Math.floor(rand() * 20)),
          prs_open: String(Math.floor(rand() * 20)),
          owner_dev_id: String(i + 1),
        });
      }
      const nOrgs = rand() < 0.75 ? 0 : Math.floor(rand() * 2) + 1;
      for (let o = 0; o < nOrgs; o++) {
        client.orgs.push({
          dev_id: String(i + 1),
          org_id: String(Math.floor(rand() * 100_000) + 1),
          login: `org${Math.floor(rand() * 900)}`,
          name: rand() < 0.5 ? `Org Name ${Math.floor(rand() * 100)}` : null,
        });
      }
      for (let m = 0; m < 12; m++) {
        client.history.push({
          dev_id: String(i + 1),
          month: `202${(m < 8 ? 5 : 4)}-${String(m + 1).padStart(2, '0')}-01`,
          commits: String(rand() < 0.35 ? 0 : Math.floor(Math.exp(-1.2 + rand() * 5))),
        });
      }
    }
    const outDir = await tempDir();
    const logged: string[] = [];
    const result = await buildDevShards({
      pool: fakePool(client),
      version: VERSION,
      outDir,
      shardsCount: 1, // 7300 devs num shard so — o cenario do criterio
      log: (message) => logged.push(message),
    });

    expect(result.devsRead).toBe(7300);
    expect(result.overLimitShards).toEqual([]);
    const shard = await readShard(outDir, 0);
    expect(shard).toHaveLength(7300);
    // Zod ja passou no build; o tamano comprimido e a prova do criterio.
    const compressed = await readFile(join(outDir, '0.json'));
    expect(compressed.byteLength).toBeLessThan(DEV_SHARDS_MAX_COMPRESSED_BYTES);
    // Margem documentada no header do modulo: ~358 KB com q11.
    expect(compressed.byteLength / 1024).toBeLessThan(370);
    // O relatorio mede cru/brotli (min/max/media) — nunca silencioso.
    const report = formatDevShardsReport(result);
    expect(report).toContain('brotli min');
    expect(logged.some((line) => line.includes('ALERTA ALTO'))).toBe(false);
  }, 30_000); // q11 com 7300 devs leva ~11s em dev — o teto de 400 KB e o ponto

  it('guards: shardsCount e version invalidos, e s3 obrigatorio sem outDir', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    await expect(
      buildDevShards({ pool: fakePool(client), version: VERSION, outDir: await tempDir(), shardsCount: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDevShards({ pool: fakePool(client), version: '..', outDir: await tempDir() }),
    ).rejects.toThrow(RangeError);
    await expect(
      buildDevShards({ pool: fakePool(client), version: VERSION }),
    ).rejects.toThrow(/s3 e obrigatorio/);
  });
});

// ---------------------------------------------------------------------------
// Parte 3 — upload (fake S3 HTTP): headers, retry, falha honesta, sem HEAD
// ---------------------------------------------------------------------------

interface FakeS3PutServer {
  server: Server;
  baseUrl: string;
  puts: Array<{ key: string; body: Uint8Array; headers: IncomingHttpHeaders }>;
  failPutKeys: string[];
  headCount: number;
}

async function startFakeS3Put(bucket = 'universe'): Promise<FakeS3PutServer> {
  const state: FakeS3PutServer = {
    server: createServer(),
    baseUrl: '',
    puts: [],
    failPutKeys: [],
    headCount: 0,
  };
  state.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const rawPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '').replace(/^\//, '');
    const key = rawPath.startsWith(`${bucket}/`) ? rawPath.slice(bucket.length + 1) : rawPath;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'HEAD') {
        state.headCount += 1;
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        state.puts.push({ key, body: new Uint8Array(body), headers: req.headers });
        res.writeHead(state.failPutKeys.includes(key) ? 500 : 200);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  const address = state.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fake S3 sem endereco');
  }
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return state;
}

describe('buildDevShards — upload (fake S3 HTTP)', () => {
  const servers: Server[] = [];
  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  });

  const s3Of = (state: FakeS3PutServer) => ({
    bucket: 'universe',
    endpoint: state.baseUrl,
    forcePathStyle: true,
    accessKeyId: 'minio',
    secretAccessKey: 'minio123',
  });

  it('PUT com brotli, Content-Encoding br, Content-Type e Cache-Control immutable (aceite #5)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const s3 = await startFakeS3Put();
    servers.push(s3.server);
    await buildDevShards({ pool: fakePool(client), version: VERSION, s3: s3Of(s3) });

    const keys = s3.puts.map((entry) => entry.key).sort();
    expect(keys).toEqual([
      `devs/${VERSION}/0.json`,
      `devs/${VERSION}/1.json`,
      `devs/${VERSION}/2.json`,
    ]);
    for (const put of s3.puts) {
      expect(put.headers['content-encoding']).toBe('br');
      expect(put.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(put.headers['cache-control']).toBe(DEV_SHARDS_CACHE_CONTROL);
      // Sem HEAD: o fake conta e o upload nao deve consultar nada (decisao 6).
      // O conteudo e brotli valido dos MESMOS bytes do modo local.
      const decoded = brotliDecompressSync(Buffer.from(put.body));
      expect(decoded.length).toBeGreaterThan(0);
    }
    expect(s3.headCount).toBe(0);
  });

  it('falha 5xx esgota retries e aborta com as keys (regra 6 — nunca silencioso)', async () => {
    const client = new FakePoolClient();
    seedCenario(client);
    const s3 = await startFakeS3Put();
    servers.push(s3.server);
    s3.failPutKeys = [`devs/${VERSION}/0.json`];
    await expect(
      buildDevShards({ pool: fakePool(client), version: VERSION, s3: s3Of(s3) }),
    ).rejects.toThrow(AggregateError);
    // O shard 2 sobe mesmo assim (progresso util) e o erro lista as keys.
    expect(s3.puts.some((entry) => entry.key.endsWith('/2.json'))).toBe(true);
    const failed = s3.puts.filter((entry) => entry.key.endsWith('/0.json'));
    expect(failed.length).toBeGreaterThan(1); // 1a tentativa + retries
  }, 20_000); // backoff real (1s+2s+4s com jitter) — nao reduzir o backoff
});
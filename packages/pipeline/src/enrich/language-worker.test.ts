// Testes do worker de resolucao de linguagem (GU-204) — API mockada, sem rede.
//
// Criterios de aceite:
//   #1  consome a fila de GU-201 em ordem decrescente de peso e chama
//       GET /repos/{owner}/{repo}
//   #2  grava language, topics, resolved_at e http_status em repo_languages
//       (topics vem na mesma resposta — sem request extra)
//   #3  404, 451 e 403 viram resolvidos-sem-linguagem (repo nunca volta a fila)
//   #4  servico continuo com graceful shutdown (AbortSignal)
//   #5  metricas: resolvidos, taxa/hora, tamanho da fila, erros por status
//   #6  restart sem perder posicao (posicao = estado do Postgres)
//   #7  integracao com API mockada: 1000 repos com 404s e rate limit
//
// Persistencia:
//   - test-unitaria: FakeStore em memoria (determinismo, roda sem infra).
//   - integracao (#7): Postgres REAL em banco descartavel proprio
//     (universe_test_worker — NUNCA o mesmo nome do migrate.test.ts: dois
//     arquivos DROP/CREATE do mesmo banco em paralelo colidem no
//     pg_database_datname_index), padrao do migrate.test.ts — skipIf sem
//     servidor local. Escrita real valida a query de upsert (ON CONFLICT).

import { generateKeyPairSync } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_METRICS_MS, DEFAULT_POLL_IDLE_MS, parseResolveLanguageArgs } from '../cli.js';
import { defaultMigrationsDir, pgConfigFromEnv, runMigrations } from '../db/migrate.js';
import {
  GitHubClient,
  type GetRepoResult,
} from './github-client.js';
import {
  LanguageWorker,
  PostgresRepoLanguageStore,
  parseFullName,
  type RepoLanguageWrite,
  type RepoLanguageStore,
} from './language-worker.js';
import type { RepoRankingCursor, RepoRankingPage, RepoRankingRow } from './ranking.js';

// ---------------------------------------------------------------------------
// Fixtures e helpers
// ---------------------------------------------------------------------------

class FakeStore implements RepoLanguageStore {
  rows = new Map<number, RepoLanguageWrite>();

  async upsert(row: RepoLanguageWrite): Promise<void> {
    this.rows.set(row.repo_id, row);
  }

  has(repoId: number): boolean {
    return this.rows.has(repoId);
  }

  get(repoId: number): RepoLanguageWrite | undefined {
    return this.rows.get(repoId);
  }
}

function makeRow(id: number, name: string, commits = 1): RepoRankingRow {
  return { repo_id: id, repo_name: name, commits, pushes: commits };
}

/** Pagina final (fila exausta). */
function onePage(rows: RepoRankingRow[]): RepoRankingPage {
  return {
    rows,
    nextCursor: null,
    exhausted: true,
    scanned: rows.length,
    resolved_skipped: 0,
  };
}

/** Pagina com cursor para a proxima (fila ainda tem linhas). */
function nextPage(rows: RepoRankingRow[], nextCursor: RepoRankingCursor): RepoRankingPage {
  return {
    rows,
    nextCursor,
    exhausted: false,
    scanned: rows.length,
    resolved_skipped: 0,
  };
}

/** Ranking fake que imita o GU-201: exclui repos ja resolvidos, registra cursors. */
function fakeRanking(
  rows: RepoRankingRow[],
  isResolved: (repoId: number) => boolean,
): { fn: (cursor: RepoRankingCursor | null) => Promise<RepoRankingPage>; cursors: Array<RepoRankingCursor | null> } {
  const cursors: Array<RepoRankingCursor | null> = [];
  const fn = async (cursor: RepoRankingCursor | null): Promise<RepoRankingPage> => {
    cursors.push(cursor);
    const remaining = rows.filter((row) => !isResolved(row.repo_id));
    return onePage(remaining);
  };
  return { fn, cursors };
}

function repoBody(id: number, language: string | null, topics: string[]): NonNullable<GetRepoResult['repo']> {
  return {
    id,
    owner: `o${id}`,
    name: `r${id}`,
    language,
    topics,
    pushed_at: '2026-08-01T00:00:00Z',
    archived: false,
    description: null,
  };
}

function ok200(id = 1, language: string | null = 'TypeScript'): GetRepoResult {
  return { status: 200, repo: repoBody(id, language, ['t1', 't2']) };
}

const http404 = (): GetRepoResult => ({ status: 404, repo: null });
const http403 = (): GetRepoResult => ({ status: 403, repo: null });
const http451 = (): GetRepoResult => ({ status: 451, repo: null });

/** Worker com fakes; client default responde 200 para qualquer repo. */
function buildWorker(opts: {
  ranking: (cursor: RepoRankingCursor | null) => Promise<RepoRankingPage>;
  client?: { getRepo: (owner: string, repo: string) => Promise<GetRepoResult> };
  store?: RepoLanguageStore;
  now?: () => Date;
  log?: (message: string) => void;
}): LanguageWorker {
  return new LanguageWorker({
    ranking: opts.ranking,
    client:
      (opts.client ?? {
        getRepo: async (): Promise<GetRepoResult> => ok200(),
      }) as never,
    store: opts.store ?? new FakeStore(),
    now: opts.now,
    log: opts.log,
  });
}

// ---------------------------------------------------------------------------
// parseFullName
// ---------------------------------------------------------------------------

describe('parseFullName', () => {
  it('separa owner/repo do full_name do GH Archive', () => {
    expect(parseFullName('torvalds/linux')).toEqual({ owner: 'torvalds', repo: 'linux' });
    expect(parseFullName('o/r.name')).toEqual({ owner: 'o', repo: 'r.name' });
    expect(parseFullName('group/project/sub')).toEqual({ owner: 'group/project', repo: 'sub' });
  });

  it('rejeita nomes malformados', () => {
    expect(parseFullName('sem-barra')).toBeNull();
    expect(parseFullName('barra/no-fim/')).toBeNull();
    expect(parseFullName('/comeca-com-barra')).toBeNull();
    expect(parseFullName('')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1 / #2 — consumo da fila em ordem + gravacao do contrato
// ---------------------------------------------------------------------------

describe('LanguageWorker.runOnce', () => {
  it('#1/#2 consome paginas em ordem e grava language, topics, resolved_at e http_status', async () => {
    const store = new FakeStore();
    const calls: string[] = [];
    const cursors: Array<RepoRankingCursor | null> = [];
    const ranking = async (cursor: RepoRankingCursor | null): Promise<RepoRankingPage> => {
      cursors.push(cursor);
      if (cursors.length === 1) {
        return nextPage([makeRow(1, 'a/repo1'), makeRow(2, 'b/repo2')], { commits: 1, repo_id: 2 });
      }
      return onePage([makeRow(3, 'c/repo3')]);
    };
    const client = {
      getRepo: async (owner: string, repo: string): Promise<GetRepoResult> => {
        calls.push(`${owner}/${repo}`);
        return repo === 'repo2' ? ok200(2, 'Rust') : ok200(1, 'TypeScript');
      },
    };

    const worker = buildWorker({
      ranking,
      client,
      store,
      now: () => new Date('2026-08-05T12:00:00.000Z'),
    });
    await worker.runOnce();

    // #1: cada linha da fila vira exatamente um GET /repos/{owner}/{repo}, na ordem.
    expect(calls).toEqual(['a/repo1', 'b/repo2', 'c/repo3']);
    // #6: cursor keyset avancou pagina a pagina (null -> apos pagina 1).
    expect(cursors).toEqual([null, { commits: 1, repo_id: 2 }]);

    // #2: contrato de repo_languages (GU-203), resolved_at = relogio do worker.
    const one = store.get(1)!;
    expect(one.repo_name).toBe('o1/r1');
    expect(one.language).toBe('TypeScript');
    expect(one.topics).toEqual(['t1', 't2']);
    expect(one.http_status).toBe(200);
    expect(one.resolved_at.toISOString()).toBe('2026-08-05T12:00:00.000Z');
    expect(store.get(2)!.language).toBe('Rust');
    expect(store.get(3)!.language).toBe('TypeScript');

    // #5: metricas.
    const metrics = worker.metricsSnapshot();
    expect(metrics.reposResolvedTotal).toBe(3);
    expect(metrics.byStatus).toEqual({ '200': 3 });
    expect(metrics.pages).toBe(2);
    expect(metrics.queueExhausted).toBe(true);
    expect(metrics.queueSize).toBe(1);
  });

  it('#3 404, 451 e 403 viram resolvido-sem-linguagem com http_status preservado', async () => {
    const store = new FakeStore();
    const client = {
      getRepo: async (owner: string): Promise<GetRepoResult> => {
        if (owner === 'o1') return http404();
        if (owner === 'o2') return http451();
        if (owner === 'o3') return http403();
        return ok200(4, null);
      },
    };
    const worker = buildWorker({
      ranking: async () =>
        onePage([
          makeRow(1, 'o1/r1'),
          makeRow(2, 'o2/r2'),
          makeRow(3, 'o3/r3'),
          makeRow(4, 'o4/r4'),
        ]),
      client,
      store,
    });
    await worker.runOnce();

    // Nome observado na fila (sem resposta da API para carregar nome fresco).
    expect(store.get(1)).toMatchObject({ language: null, topics: null, http_status: 404, repo_name: 'o1/r1' });
    expect(store.get(2)).toMatchObject({ language: null, topics: null, http_status: 451, repo_name: 'o2/r2' });
    expect(store.get(3)).toMatchObject({ language: null, topics: null, http_status: 403, repo_name: 'o3/r3' });
    // 200 com language null = repo sem linguagem — distinguido de 404 pelo http_status (GU-203).
    expect(store.get(4)).toMatchObject({ language: null, http_status: 200 });
    // #2: topics da MESMA resposta, sem request extra.
    expect(store.get(4)!.topics).toEqual(['t1', 't2']);
  });

  it('repo_name malformado: conta erro, loga e NAO grava (anomalia honesta)', async () => {
    const store = new FakeStore();
    const calls: string[] = [];
    const client = {
      getRepo: async (owner: string, repo: string): Promise<GetRepoResult> => {
        calls.push(`${owner}/${repo}`);
        return ok200();
      },
    };
    const logs: string[] = [];
    const worker = buildWorker({
      ranking: async () => onePage([makeRow(1, 'sem-barra'), makeRow(2, 'ok/rok')]),
      client,
      store,
      log: (message) => logs.push(message),
    });
    await worker.runOnce();

    expect(calls).toEqual(['ok/rok']);
    expect(store.has(1)).toBe(false);
    expect(store.get(2)!.repo_name).toBe('o1/r1');
    expect(worker.metricsSnapshot().errors).toBe(1);
    expect(logs.some((line) => line.includes('sem-barra'))).toBe(true);
  });

  it('#5 taxa/hora e calculada desde o inicio do worker', async () => {
    const clock = { t: 1_757_000_000_000 };
    const now = (): Date => new Date(clock.t);
    const store = new FakeStore();
    const worker = buildWorker({
      ranking: async () => onePage([makeRow(1, 'a/r1'), makeRow(2, 'b/r2')]),
      store,
      now,
    });
    await worker.runOnce();
    clock.t += 2 * 3_600_000; // 2 horas depois
    const metrics = worker.metricsSnapshot();
    expect(metrics.reposResolvedTotal).toBe(2);
    expect(metrics.ratePerHour).toBe(1); // 2 repos / 2h
    expect(metrics.errors).toBe(0);
  });

  it('#6 posicao deriva do Postgres: falha no meio da pagina NAO avanca o cursor', async () => {
    const store = new FakeStore();
    const isResolved = (id: number): boolean => store.has(id);
    const { fn: ranking, cursors: recorded } = fakeRanking(
      [makeRow(1, 'a/r1'), makeRow(2, 'b/r2'), makeRow(3, 'c/r3')],
      isResolved,
    );

    let failB = true;
    const client = {
      getRepo: async (owner: string): Promise<GetRepoResult> => {
        if (owner === 'b' && failB) {
          throw new Error('rede caiu');
        }
        return ok200(Number(owner.slice(1)), 'Go');
      },
    };
    const worker = buildWorker({ ranking, client, store });

    await expect(worker.runOnce()).rejects.toThrow('rede caiu');
    // A falhou, B falhou antes do upsert: nada avancou.
    expect(store.has(1)).toBe(true);
    expect(store.has(2)).toBe(false);
    expect(worker.metricsSnapshot().reposResolvedTotal).toBe(1);

    // "Restart": mesmo ranking fake (que exclui o que ja esta resolvido) e
    // mesmo store. A posicao esta no Postgres, nao em memoria do processo.
    failB = false;
    await worker.runOnce();

    expect(store.has(2)).toBe(true);
    expect(store.has(3)).toBe(true);
    expect(store.get(2)!.language).toBe('Go');
    // O ranking voltou do MESMO cursor (null) — quem pulou a linha 1 foi o
    // filtro de resolvidos, nao um cursor salvo em memoria.
    expect(recorded).toEqual([null, null]);
    expect(worker.metricsSnapshot().reposResolvedTotal).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// #4 — servico continuo e graceful shutdown
// ---------------------------------------------------------------------------

describe('LanguageWorker.runForever', () => {
  it('#4 abort no meio da fila: termina a linha em andamento e para', async () => {
    const store = new FakeStore();
    const calls: string[] = [];
    const ranking = async (): Promise<RepoRankingPage> =>
      nextPage([makeRow(1, 'a/r1'), makeRow(2, 'b/r2')], { commits: 1, repo_id: 2 });
    const second = { started: false, gate: deferred<void>() };
    const client = {
      getRepo: async (owner: string, repo: string): Promise<GetRepoResult> => {
        calls.push(`${owner}/${repo}`);
        if (owner === 'b') {
          second.started = true;
          await second.gate.promise;
          return http404();
        }
        return ok200(1, 'TS');
      },
    };
    const abort = new AbortController();
    const worker = buildWorker({ ranking, client, store });

    const running = worker.runOnce(abort.signal);
    // Espera a linha B (a segunda) estar pendurada na rede.
    await vi.waitFor(() => expect(second.started).toBe(true));
    abort.abort();
    second.gate.resolve();
    await running;

    // A linha EM ANDAMENTO foi concluida (graceful); o resto nao foi tocado.
    expect(store.has(1)).toBe(true);
    expect(store.has(2)).toBe(true);
    expect(calls).toEqual(['a/r1', 'b/r2']);
    expect(worker.metricsSnapshot().reposResolvedTotal).toBe(2);
  });

  it('#4 pre-abortado: nao chama o ranking e retorna', async () => {
    const abort = new AbortController();
    abort.abort();
    let rankingCalls = 0;
    const worker = buildWorker({
      ranking: async () => {
        rankingCalls += 1;
        return onePage([]);
      },
    });
    await worker.runForever(abort.signal, 1000);
    expect(rankingCalls).toBe(0);
  });

  it('passada que falha nao derruba o servico: erros contados, retoma no poll', async () => {
    const abort = new AbortController();
    const calls: string[] = [];
    const ranking = async (): Promise<RepoRankingPage> => {
      calls.push('ranking');
      if (calls.length === 1) {
        throw new Error('ClickHouse fora do ar');
      }
      // Segunda passada entrega o repo; as seguintes nao (a fila acabou —
      // como o ranking real faria ao ver o repo em repo_languages).
      return calls.length <= 2 ? onePage([makeRow(1, 'a/r1')]) : onePage([]);
    };
    const store = new FakeStore();
    const worker = buildWorker({ ranking, store });

    setTimeout(() => abort.abort(), 30);
    await worker.runForever(abort.signal, 1);

    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(store.has(1)).toBe(true);
    const metrics = worker.metricsSnapshot();
    expect(metrics.errors).toBe(1);
    expect(metrics.reposResolvedTotal).toBe(1);
  });

  it('abort durante o poll de fila vazia interrompe a espera', async () => {
    const abort = new AbortController();
    let calls = 0;
    const worker = buildWorker({
      ranking: async () => {
        calls += 1;
        return onePage([]);
      },
    });
    const started = Date.now();
    setTimeout(() => abort.abort(), 20);
    await worker.runForever(abort.signal, 60_000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(calls).toBe(1);
  });
});

describe('parseResolveLanguageArgs (CLI)', () => {
  it('defaults: servico continuo (nao once), poll/metrics de 60s, page de 1000', () => {
    expect(parseResolveLanguageArgs([])).toEqual({
      once: false,
      pollMs: DEFAULT_POLL_IDLE_MS,
      pageSize: 1000,
      metricsMs: DEFAULT_METRICS_MS,
    });
  });

  it('--once vira passada unica', () => {
    expect(parseResolveLanguageArgs(['--once']).once).toBe(true);
  });

  it('flags numericas com valor', () => {
    expect(parseResolveLanguageArgs(['--poll-ms', '5000', '--page-size', '250', '--metrics-ms', '30000'])).toEqual({
      once: false,
      pollMs: 5000,
      pageSize: 250,
      metricsMs: 30000,
    });
  });

  it('valor ausente, nao-inteiro ou zero lancam RangeError', () => {
    expect(() => parseResolveLanguageArgs(['--poll-ms'])).toThrow(RangeError);
    expect(() => parseResolveLanguageArgs(['--poll-ms', 'abc'])).toThrow(RangeError);
    expect(() => parseResolveLanguageArgs(['--page-size', '0'])).toThrow(RangeError);
  });

  it('flag desconhecida lancou RangeError', () => {
    expect(() => parseResolveLanguageArgs(['--nope'])).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// #7 — integracao: 1000 repos com API mockada e Postgres real
// ---------------------------------------------------------------------------

const TEST_DATABASE = 'universe_test_worker';
const TEST_TIMEOUT_MS = 60_000;

async function probePostgres(): Promise<boolean> {
  const probe = new Pool({
    ...pgConfigFromEnv(),
    database: 'postgres',
    max: 1,
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

const postgresAvailable = await probePostgres();

describe.skipIf(!postgresAvailable)('integracao do worker com Postgres real', () => {
  let adminPool: Pool;

  beforeAll(() => {
    adminPool = new Pool({ ...pgConfigFromEnv(), database: 'postgres', max: 1 });
  });

  afterAll(async () => {
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPool.end();
  });

  async function recreateTestDb(): Promise<Pool> {
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
    await adminPool.query(`CREATE DATABASE ${TEST_DATABASE}`);
    return new Pool({ ...pgConfigFromEnv(), database: TEST_DATABASE, max: 4 });
  }

  it(
    '#7 processa 1000 repos (200/404/rate limit), grava no Postgres e restart nao reprocessa',
    async () => {
      const pool = await recreateTestDb();
      try {
        await runMigrations(pool, defaultMigrationsDir(import.meta.url));

        // Fila de 1000 repos (como a de GU-201, ja paginada em 1 pagina).
        const queue: RepoRankingRow[] = Array.from({ length: 1000 }, (_, index) =>
          makeRow(index + 1, `owner-${index + 1}/repo-${index + 1}`),
        );

        // API mockada por URL (o GitHubClient real do GU-202 consome isto):
        //   i%25==0 -> 404 (sem retry — o cliente devolve direto)
        //   i%97==0 -> 403 secondary com Retry-After 0 -> 200 no retry
        //   repo 5  -> 403 com Retry-After 1 (caminho do header, 1s real)
        //   demais  -> 200 com language/topics
        const repoCalls = new Map<string, number>();
        const mockApi = async (url: string): Promise<Response> => {
          if (url.includes('/app/installations/')) {
            return mockResponse(201, {
              token: 'integration-token',
              expires_at: '2099-01-01T00:00:00Z',
            });
          }
          const match = /\/repos\/([^/]+)\/([^/]+)$/.exec(new URL(url).pathname);
          if (match === null) {
            throw new Error(`url inesperada: ${url}`);
          }
          const owner = match[1]!;
          const repo = match[2]!;
          const i = Number(repo.slice('repo-'.length));
          const calls = (repoCalls.get(repo) ?? 0) + 1;
          repoCalls.set(repo, calls);
          if (repo === 'repo-5' && calls === 1) {
            return mockResponse(403, { message: 'secondary' }, { 'retry-after': '1' });
          }
          if (i % 97 === 0 && calls === 1) {
            return mockResponse(403, { message: 'secondary' }, { 'retry-after': '0' });
          }
          if (i % 25 === 0) {
            return mockResponse(404, { message: 'Not Found' });
          }
          return mockResponse(200, {
            id: i,
            full_name: `${owner}/${repo}`,
            name: repo,
            language: i % 2 === 0 ? 'TypeScript' : 'Rust',
            topics: ['t1', 't2'],
            pushed_at: '2026-08-01T00:00:00Z',
            archived: false,
            description: null,
            owner: { login: owner },
          });
        };

        const client = new GitHubClient({
          config: {
            appId: 1,
            installationId: 1,
            privateKey: rsaPrivateKey(),
            apiBaseUrl: 'https://api.github.test',
            // Orcamento generoso: o teste nao deve esbarrar no bucket
            // (o rate limit propriamente dito e cenario do GU-202, com
            // relogio virtual). Aqui o cenario e o WORKER + fila de 1000.
            tokensPerHour: 1_000_000_000,
            safetyFloor: 0,
          },
          fetchImpl: mockApi,
          log: () => {},
        });

        const store = new PostgresRepoLanguageStore(pool);
        // Espelho em memoria para o ranking fake excluir o que ja foi
        // resolvido — exatamente o que o listRepoRankingPage real faz
        // consultando repo_languages (GU-201).
        const resolved = new Set<number>();
        const mirrorStore: RepoLanguageStore = {
          upsert: async (row) => {
            resolved.add(row.repo_id);
            await store.upsert(row);
          },
        };
        const { fn: ranking } = fakeRanking(queue, (id) => resolved.has(id));

        const worker = new LanguageWorker({ ranking, client, store: mirrorStore, log: () => {} });
        await worker.runOnce();

        const metrics = worker.metricsSnapshot();
        expect(metrics.reposResolvedTotal).toBe(1000);
        // 1000 repos = 40 404 (i%25==0) + 960 200 (inclui os 10 do rate
        // limit i%97==0, que resolveram no retry, e o repo-5 com Retry-After).
        expect(metrics.byStatus).toEqual({ '200': 960, '404': 40 });

        const written = await pool.query(
          'SELECT repo_id, repo_name, language, topics, http_status FROM repo_languages ORDER BY repo_id',
        );
        expect(written.rowCount).toBe(1000);
        const rows = (written.rows as Array<{
          repo_id: number | string;
          repo_name: string;
          language: string | null;
          topics: string[] | null;
          http_status: number;
        }>).map((row) => ({ ...row, repo_id: Number(row.repo_id) }));
        expect(rows[0]).toMatchObject({
          repo_id: 1,
          repo_name: 'owner-1/repo-1',
          language: 'Rust',
          topics: ['t1', 't2'],
          http_status: 200,
        });
        const unresolved = rows.filter((row) => row.http_status !== 200);
        expect(unresolved.length).toBe(40);
        for (const row of unresolved) {
          expect(row.http_status).toBe(404);
          expect(row.language).toBeNull();
          expect(row.topics).toBeNull();
        }
        const rateLimited = rows.filter((row) => row.repo_id % 97 === 0);
        expect(rateLimited.every((row) => row.http_status === 200)).toBe(true);

        // "Restart" (criterio #6): novo worker, mesmo Postgres. Nada e
        // reprocessado — a posicao mora no banco.
        const worker2 = new LanguageWorker({ ranking, client, store: mirrorStore, log: () => {} });
        await worker2.runOnce();
        expect(worker2.metricsSnapshot().reposResolvedTotal).toBe(0);
        expect(worker2.metricsSnapshot().queueSize).toBe(0);
      } finally {
        await pool.end();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Utilitarios de mock (Response fake, chave RSA efemera, deferred)
// ---------------------------------------------------------------------------

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: '',
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response;
}

let cachedPrivateKey: string | null = null;
function rsaPrivateKey(): string {
  if (cachedPrivateKey === null) {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    cachedPrivateKey = privateKey;
  }
  return cachedPrivateKey;
}

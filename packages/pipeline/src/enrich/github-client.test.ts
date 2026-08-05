// Testes do GitHubClient (GU-202) — mock de API, sem rede.
//
// Criterios de aceite:
//   #1  autenticacao GitHub App (JWT RS256 -> installation token) com
//       renovacao automatica antes do expiry
//   #3  headers x-ratelimit-remaining/reset/limit ajustam o ritmo
//   #4  piso de seguranca (default 100): para antes de zerar a janela
//   #5  backoff exponencial + jitter em 403 secondary rate limit
//   #6  respeita Retry-After quando presente
//   #7  mock de API simulando 200, 403 secondary, 404 e reset de janela
//
// Determinismo: virtualClock controla now/sleep (nenhum sleep real); fetch
// injetado por MockApi. A assinatura do JWT e VERIFICADA com chave publica
// (node:crypto verify) — nao so estrutura do token.

import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  GitHubClient,
  githubAppConfigFromEnv,
  signAppJwt,
  type GitHubAppConfig,
} from './github-client.js';

// ---------------------------------------------------------------------------
// Fixtures e helpers
// ---------------------------------------------------------------------------

function rsaKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKey, publicKey };
}

function virtualClock(msEpoch = 1_757_000_000_000) {
  let t = msEpoch;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function mockResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: '',
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response;
}

/** Repo 200 padrao, com todos os campos que o GU-204 consome. */
function repo200(headers: Record<string, string> = {}): Response {
  return mockResponse(
    200,
    {
      id: 42,
      full_name: 'torvalds/linux',
      name: 'linux',
      language: 'C',
      topics: ['linux', 'kernel'],
      pushed_at: '2026-08-01T00:00:00Z',
      archived: false,
      description: 'Linux kernel source tree',
      owner: { login: 'torvalds' },
    },
    headers,
  );
}

/**
 * Router de API mockado: POST /app/installations/{id}/access_tokens devolve
 * tokens de uma sequencia; GET /repos/* consome a fila de respostas.
 */
class MockApi {
  calls: Array<{ url: string; init?: RequestInit }> = [];
  failNextRepo = false;

  private tokenQueue: Array<{ token: string; expires_at: string }> = [];
  private repoQueue: Response[] = [];

  constructor(private readonly now: () => number) {}

  withTokens(...tokens: Array<{ token: string; expires_at: string }>): this {
    this.tokenQueue = tokens;
    return this;
  }

  withRepos(...responses: Response[]): this {
    this.repoQueue = responses;
    return this;
  }

  handler = async (url: string, init?: RequestInit): Promise<Response> => {
    this.calls.push({ url, init });
    const path = new URL(url).pathname;
    if (path.includes('/app/installations/')) {
      const token = this.tokenQueue.shift();
      if (token === undefined) {
        throw new Error('access_tokens: fila de tokens vazia');
      }
      return mockResponse(201, token);
    }
    if (this.failNextRepo) {
      this.failNextRepo = false;
      throw new Error('network down');
    }
    const next = this.repoQueue.shift();
    if (next === undefined) {
      throw new Error(`repos: fila de respostas vazia — ${url}`);
    }
    return next;
  };

  repoCalls(): Array<{ url: string; init?: RequestInit }> {
    return this.calls.filter((c) => c.url.includes('/repos/'));
  }

  authCalls(): Array<{ url: string; init?: RequestInit }> {
    return this.calls.filter((c) => c.url.includes('/app/installations/'));
  }

  /** Authorization da i-esima chamada (Bearer do installation token). */
  authOf(call: { init?: RequestInit } | undefined): string {
    const value = new Headers(call?.init?.headers).get('authorization');
    return value ?? '';
  }
}

function makeClient(
  clock: ReturnType<typeof virtualClock>,
  api: MockApi,
  overrides: Partial<GitHubAppConfig> = {},
): GitHubClient {
  const keys = rsaKeys();
  const config: GitHubAppConfig = {
    appId: 12345,
    installationId: 1,
    privateKey: keys.privateKey,
    apiBaseUrl: 'https://api.github.test',
    tokensPerHour: 15_000,
    safetyFloor: 100,
    ...overrides,
  };
  return new GitHubClient({ config, fetchImpl: api.handler, now: clock.now, sleep: clock.sleep });
}

function rateHeaders(remaining: number, resetInSeconds: number, limit = 15_000): Record<string, string> {
  return {
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-reset': String(1_757_000_000 + resetInSeconds),
  };
}

// ---------------------------------------------------------------------------
// JWT (criterio #1, metade)
// ---------------------------------------------------------------------------

describe('signAppJwt — JWT da App (RS256)', () => {
  it('alg RS256 + typ JWT, iss=appId, iat/exp com 9 min de validade, assinatura VERIFICADA', () => {
    const { privateKey, publicKey } = rsaKeys();
    const now = () => 1_757_000_000_000;
    const jwt = signAppJwt(12345, privateKey, now);

    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString());
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString());
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload).toEqual({ iss: 12345, iat: 1_757_000_000, exp: 1_757_000_540 });

    const valid = cryptoVerify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`),
      publicKey,
      Buffer.from(sigB64, 'base64url'),
    );
    expect(valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Autenticacao (criterio #1)
// ---------------------------------------------------------------------------

describe('GitHubClient — autenticacao GitHub App', () => {
  it('POST access_tokens com Bearer JWT; /repos usa o installation token', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(repo200());
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(200);
    expect(api.authCalls()).toHaveLength(1);
    expect(api.authCalls()[0]?.init?.method).toBe('POST');
    expect(api.authOf(api.authCalls()[0])).toMatch(/^Bearer .+\..+\..+$/);
    expect(api.authOf(api.repoCalls()[0])).toBe('Bearer tok-1');
  });

  it('renova automaticamente ANTES do expiry (margem de 10 min)', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens(
      { token: 'tok-1', expires_at: new Date(clock.now() + 3_600_000).toISOString() },
      { token: 'tok-2', expires_at: new Date(clock.now() + 3_600_000).toISOString() },
    );
    api.withRepos(repo200(), repo200(), repo200());
    const client = makeClient(clock, api);

    await client.getRepo('torvalds', 'linux');
    expect(api.authCalls()).toHaveLength(1);

    // +40 min: faltam 20 min para expirar — bem acima da margem, nao renova.
    clock.advance(40 * 60_000);
    await client.getRepo('torvalds', 'linux');
    expect(api.authCalls()).toHaveLength(1);
    expect(api.authOf(api.repoCalls()[1])).toBe('Bearer tok-1');

    // +10 min a mais: faltam 10 min (margem) — RENOVA antes de expirar.
    clock.advance(10 * 60_000);
    await client.getRepo('torvalds', 'linux');
    expect(api.authCalls()).toHaveLength(2);
    expect(api.authOf(api.repoCalls()[2])).toBe('Bearer tok-2');
  });

  it('githubAppConfigFromEnv: parseia env completo; credencial ausente lanca ReferenceError', () => {
    const { privateKey } = rsaKeys();
    vi.stubEnv('GITHUB_APP_ID', '77');
    vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '9');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', `PEM\\nINLINE\\n${privateKey}`);
    const cfg = githubAppConfigFromEnv();
    expect(cfg.appId).toBe(77);
    expect(cfg.installationId).toBe(9);
    expect(cfg.privateKey).toContain('INLINE');

    vi.unstubAllEnvs();
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_INSTALLATION_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', 'x');
    expect(() => githubAppConfigFromEnv()).toThrow(ReferenceError);
    vi.unstubAllEnvs();
  });

  it('nome invalido de owner/repo e rejeitado antes de qualquer request', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now);
    const client = makeClient(clock, api);

    await expect(client.getRepo('../etc', 'passwd')).rejects.toThrow(TypeError);
    expect(api.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Rate limit (criterios #3/#4/#5/#6/#7)
// ---------------------------------------------------------------------------

describe('GitHubClient — rate limit', () => {
  it('200 devolve o repo resolvido (language/topics/owner) e alimenta o bucket', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(repo200(rateHeaders(14_999, 3_600)));
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(200);
    expect(result.repo?.id).toBe(42);
    expect(result.repo?.owner).toBe('torvalds');
    expect(result.repo?.language).toBe('C');
    expect(result.repo?.topics).toEqual(['linux', 'kernel']);
    expect(result.repo?.archived).toBe(false);
  });

  it('404 e 451: resolvido-sem-linguagem, SEM retry (uma chamada por repo)', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(mockResponse(404, {}), mockResponse(451, {}));
    const client = makeClient(clock, api);

    const notFound = await client.getRepo('some', 'deleted-repo');
    const censored = await client.getRepo('x', 'privatizado');

    expect(notFound.status).toBe(404);
    expect(notFound.repo).toBeNull();
    expect(censored.status).toBe(451);
    expect(api.repoCalls()).toHaveLength(2);
  });

  it('403 com Retry-After: respeita o header (criterio #6) e completa depois', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(mockResponse(403, {}, { 'retry-after': '2' }), repo200());
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(200);
    expect(clock.now() - 1_757_000_000_000).toBeGreaterThanOrEqual(2_000);
    expect(api.repoCalls()).toHaveLength(2);
  });

  it('403 sem Retry-After: backoff exponencial com full jitter em [0, base)', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(mockResponse(403, {}), repo200());
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(200);
    const waited = clock.now() - 1_757_000_000_000;
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(waited).toBeLessThan(1_000);
    expect(api.repoCalls()).toHaveLength(2);
  });

  it('403 persistente esgota MAX_RETRIES e devolve o status como RESULTADO', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(
      mockResponse(403, {}),
      mockResponse(403, {}),
      mockResponse(403, {}),
      mockResponse(403, {}),
      mockResponse(403, {}),
      mockResponse(403, {}),
    );
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(403);
    expect(result.repo).toBeNull();
    expect(api.repoCalls()).toHaveLength(5); // MAX_RETRIES=5 tentativas
  });

  it('remaining <= piso: para ate a virada da janela (reset de janela, criterio #7)', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(repo200(rateHeaders(1, 10)), repo200());
    const client = makeClient(clock, api);

    const first = await client.getRepo('torvalds', 'linux');
    expect(first.status).toBe(200);

    const before = clock.now();
    const second = await client.getRepo('torvalds', 'linux');

    expect(second.status).toBe(200);
    expect(clock.now() - before).toBeGreaterThanOrEqual(10_000);
    expect(api.repoCalls()).toHaveLength(2);
  });

  it('falha de rede: retry com backoff e sucesso na tentativa seguinte', async () => {
    const clock = virtualClock();
    const api = new MockApi(clock.now).withTokens({
      token: 'tok-1',
      expires_at: new Date(clock.now() + 3_600_000).toISOString(),
    });
    api.withRepos(repo200());
    api.failNextRepo = true;
    const client = makeClient(clock, api);

    const result = await client.getRepo('torvalds', 'linux');

    expect(result.status).toBe(200);
    expect(api.repoCalls()).toHaveLength(2);
  });
});

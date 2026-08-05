// Cliente da API do GitHub com autenticacao de GitHub App e limite de ritmo
// (GU-202). Consumido pelo worker de resolucao de linguagem (GU-204).
//
// AUTENTICACAO (criterio #1):
//   GitHub App = JWT de app (RS256, max 10 min) -> GET /app/installations/
//   {id}/access_tokens -> installation token (validade 1h). O JWT e assinado
//   com node:crypto (RSA PKCS#1 v1.5: a assinatura RSA ja sai no tamanho do
//   modulo — nenhuma conversao DER como no ECDSA; zero dependencia). O
//   installation token e renovado AUTOMATICAMENTE antes do expiry (margem de
//   10 min — GitHub recomenda renovar antes de expirar).
//
// RATE LIMIT (criterios #3/#4/#5/#6): cada request passa pelo RateLimiter
// (rate-limiter.ts). A resposta alimenta observe() com x-ratelimit-remaining/
// limit/reset; 403 secondary + Retry-After respeita o header; 403/429 sem
// header volta com backoff exponencial + FULL JITTER (comeca em 1s, dobra,
// teto 60s). Piso de seguranca default 100: o bucket para antes de zerar.
// 404 e 451 retornam RESOLVIDO-SEM-LINGUAGEM (GU-204 grava e o repo nunca
// volta para a fila) — SEM retry.
//
// LIMITE DA CONTA, NAO DO PROCESSO: o bucket e parametrizado pelo
// x-ratelimit-limit da propria resposta (5k ou 15k req/h conforme a App) e
// recalibrado por remaining/reset a cada chamada. Sem Redis, sem replicas —
// divergencia registrada no cabecalho de rate-limiter.ts.
//
// INJECAO: fetchImpl/now/sleep/log injetaveis — os testes mockam a API
// inteira (criterio #7) e usam relogio virtual (sem sleeps reais).

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { RateLimiter, DEFAULT_SAFETY_FLOOR, DEFAULT_TOKENS_PER_HOUR } from './rate-limiter.js';

/** Config da App lida do ambiente (fail-fast no construtor). */
export interface GitHubAppConfig {
  appId: number;
  installationId: number;
  /** PEM da chave privada da App (PKCS#1 ou PKCS#8). */
  privateKey: string;
  /** Base da API. Default https://api.github.com (teste usa mock). */
  apiBaseUrl: string;
  /** Limite da App em req/hora (ADR-escala: 15k). Override por env. */
  tokensPerHour: number;
  /** Piso de seguranca (nao opcional — riskNote de GU-202). */
  safetyFloor: number;
}

export interface GitHubClientOptions {
  config: GitHubAppConfig;
  /** HTTP (Node 22 global fetch por default; mock nos testes). */
  fetchImpl?: FetchLike;
  rateLimiter?: RateLimiter;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Log honesto (renovacao de token, backoff, piso). Opcional. */
  log?: (message: string) => void;
}

/**
 * Fetch limitado a URL string (o cliente so chama a API com strings) —
 * aceita o mock dos testes sem a assinatura generosa de `typeof fetch`.
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Campos do repo consumidos pelo worker (GU-204) e pelas nebulosas (GU-405). */
export interface RepoInfo {
  id: number;
  owner: string;
  name: string;
  /** Linguagem declarada pelo proprio repo (null = sem linguagem). */
  language: string | null;
  topics: string[];
  pushed_at: string | null;
  archived: boolean;
  description: string | null;
}

/** Status que o cliente devolve como RESULTADO (o worker grava em repo_languages). */
export type RepoStatus = 200 | 403 | 404 | 429 | 451 | 500 | 503;

export interface GetRepoResult {
  status: RepoStatus;
  repo: RepoInfo | null;
}

const JWT_TTL_SECONDS = 9 * 60; // GitHub: JWT max 10 min. 9 deixa folga de clock skew.
const TOKEN_RENEW_MARGIN_MS = 10 * 60_000; // renova 10 min ANTES do expiry.
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const MAX_RETRIES = 5;

const GITHUB_ACCEPT = 'application/vnd.github+json';
const GITHUB_API_VERSION = '2022-11-28';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new ReferenceError(
      `env ${name} ausente — veja a secao "GitHub App" do .env.example`,
    );
  }
  return value;
}

/** Config por env + defaults do .env.example (fail-fast em credencial ausente). */
export function githubAppConfigFromEnv(): GitHubAppConfig {
  const privateKeyInline = process.env.GITHUB_APP_PRIVATE_KEY;
  const privateKeyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  let privateKey: string;
  if (privateKeyInline !== undefined && privateKeyInline !== '') {
    privateKey = privateKeyInline.replace(/\\\\n/g, '\n');
  } else if (privateKeyPath !== undefined && privateKeyPath !== '') {
    privateKey = readFileSync(privateKeyPath, 'utf8');
  } else {
    throw new ReferenceError(
      'GITHUB_APP_PRIVATE_KEY ou GITHUB_APP_PRIVATE_KEY_PATH ausente. Veja o .env.example.',
    );
  }
  return {
    appId: Number(requiredEnv('GITHUB_APP_ID')),
    installationId: Number(requiredEnv('GITHUB_APP_INSTALLATION_ID')),
    privateKey,
    apiBaseUrl: process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com',
    tokensPerHour: Number(process.env.GITHUB_RATE_LIMIT_PER_HOUR ?? DEFAULT_TOKENS_PER_HOUR),
    safetyFloor: Number(process.env.GITHUB_RATE_SAFETY_FLOOR ?? DEFAULT_SAFETY_FLOOR),
  };
}

interface CachedToken {
  value: string;
  expiresAt: number; // ms epoch
}

/**
 * JWT da App (RS256). Assinatura RSA PKCS#1 v1.5 e CRUA (mesmo tamanho do
 * modulo) — Node `sign()` devolve direto o que o JWT espera, sem a conversao
 * DER->raw que o ECDSA exigiria. Estrutura: {alg,typ}.{iss,iat,exp}.sig.
 */
export function signAppJwt(appId: number, privateKey: string, now: () => number): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const iat = Math.floor(now() / 1000);
  const payload = { iss: appId, iat, exp: iat + JWT_TTL_SECONDS };
  const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const input = `${b64(header)}.${b64(payload)}`;
  const key = createPrivateKey(privateKey);
  const signature = sign('RSA-SHA256', Buffer.from(input), key);
  return `${input}.${signature.toString('base64url')}`;
}

/** Backoff exponencial com FULL JITTER: [0, base * 2^(attempt-1)), teto 60s. */
function backoffDelay(attempt: number): number {
  const cap = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(attempt - 1, 0), BACKOFF_MAX_MS);
  return Math.floor(Math.random() * cap);
}

/**
 * Cliente da API GitHub App com rate limit honesto.
 *
 * getRepo nunca fura o piso de seguranca (o RateLimiter para na virada da
 * janela quando remaining <= floor); 403 secondary e retentado com backoff +
 * jitter ATE MAX_RETRIES, depois devolvido como resultado (GU-204 grava 403
 * como resolvido-sem-linguagem — o repo nao volta para a fila).
 */
export class GitHubClient {
  private readonly config: GitHubAppConfig;
  private readonly fetchImpl: FetchLike;
  private readonly limiter: RateLimiter;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;

  private token: CachedToken | null = null;

  constructor(opts: GitHubClientOptions) {
    if (!Number.isInteger(opts.config.appId) || opts.config.appId < 1) {
      throw new ReferenceError(`GITHUB_APP_ID invalido: ${opts.config.appId}`);
    }
    if (!Number.isInteger(opts.config.installationId) || opts.config.installationId < 1) {
      throw new ReferenceError(
        `GITHUB_APP_INSTALLATION_ID invalido: ${opts.config.installationId}`,
      );
    }
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.limiter =
      opts.rateLimiter ??
      new RateLimiter({
        tokensPerHour: opts.config.tokensPerHour,
        safetyFloor: opts.config.safetyFloor,
        now: opts.now,
        sleep: opts.sleep,
      });
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.log ?? (() => {});
  }

  /**
   * GET /repos/{owner}/{repo} com rate limit e retentativas.
   *
   * 200 -> repo resolvido. 404/451 -> resolvido-sem-linguagem (sem retry).
   * 403/429 -> backoff exp + jitter (criterio #5); com Retry-After respeita o
   * header (#6). Apos MAX_RETRIES devolve o 403/429 (criterio de GU-204:
   * 403 gravado como resolvido-sem-linguagem). 5xx -> retry transitorio.
   */
  async getRepo(owner: string, repo: string): Promise<GetRepoResult> {
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9-_.]+$/.test(repo)) {
      throw new TypeError(`nome invalido para /repos/${owner}/${repo}`);
    }
    const url = `${this.config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo,
    )}`;

    let attempts = 0;
    for (;;) {
      await this.limiter.acquire();
      attempts += 1;
      const token = await this.issueToken();

      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: GITHUB_ACCEPT,
            'X-GitHub-Api-Version': GITHUB_API_VERSION,
            Authorization: `Bearer ${token.value}`,
          },
        });
      } catch (error) {
        // Falha de rede: transitoria, retry com backoff.
        if (attempts >= MAX_RETRIES) {
          throw error instanceof Error ? error : new Error(`fetch falhou: ${String(error)}`);
        }
        const wait = backoffDelay(attempts);
        this.log(`request ${attempts} falhou na rede; retry em ${wait}ms (${owner}/${repo})`);
        await this.sleep(wait);
        continue;
      }

      this.observeLimiter(resp);

      const status = resp.status;
      if (status === 200) {
        return { status, repo: await this.parseRepo(resp) };
      }
      if (status === 404 || status === 451) {
        return { status: status as 404 | 451, repo: null };
      }
      if (status === 403 || status === 429) {
        const retryAfter = this.retryAfterSeconds(resp);
        if (retryAfter !== null) {
          this.limiter.retryAfter(retryAfter);
          this.log(
            `rate limit secundario (${status}) em ${owner}/${repo}; Retry-After ${retryAfter}s`,
          );
          if (attempts >= MAX_RETRIES) {
            return { status: status as 403 | 429, repo: null };
          }
          await this.sleep(retryAfter * 1000);
          continue;
        }
        if (attempts >= MAX_RETRIES) {
          return { status: status as 403 | 429, repo: null };
        }
        // 403 sem Retry-After: secondary rate limit — backoff exp + jitter.
        const wait = backoffDelay(attempts);
        this.log(
          `GitHub 403 em ${owner}/${repo}: backoff ${wait}ms (tentativa ${attempts})`,
        );
        await this.sleep(wait);
        continue;
      }
      // 5xx transitorio: retry com backoff curto; outros 4xx nao retentam.
      if (status >= 500 && attempts < MAX_RETRIES) {
        const wait = backoffDelay(attempts);
        this.log(`GitHub ${status} em ${owner}/${repo}: retry em ${wait}ms`);
        await this.sleep(wait);
        continue;
      }
      return { status: status as RepoStatus, repo: null };
    }
  }

  /** Installation token com renovacao automatica ANTES do expiry (criterio #1). */
  private async issueToken(): Promise<CachedToken> {
    const cached = this.token;
    if (cached !== null && cached.expiresAt - this.now() > TOKEN_RENEW_MARGIN_MS) {
      return cached;
    }
    const jwt = signAppJwt(this.config.appId, this.config.privateKey, this.now);
    const url = `${this.config.apiBaseUrl}/app/installations/${this.config.installationId}/access_tokens`;
    const resp = await this.fetchImpl(url, {
      method: 'POST',
      headers: { Accept: GITHUB_ACCEPT, Authorization: `Bearer ${jwt}` },
    });
    let body: { token?: string; expires_at?: string };
    try {
      body = (await resp.json()) as { token?: string; expires_at?: string };
    } catch {
      body = {};
    }
    if (!resp.ok || typeof body.token !== 'string' || body.token === '') {
      throw new Error(
        `falhou ao obter installation token: ${resp.status} ${resp.statusText}`,
      );
    }
    const expiresAt = Date.parse(body.expires_at ?? '');
    if (Number.isNaN(expiresAt)) {
      throw new Error(`installation token: expires_at invalida ${body.expires_at}`);
    }
    this.token = { value: body.token, expiresAt };
    this.log(`installation token renovado — expira ${new Date(expiresAt).toISOString()}`);
    return this.token;
  }

  /** Alimenta o bucket com os headers de rate limit da resposta (#3). */
  private observeLimiter(resp: Response): void {
    const remaining = Number(resp.headers.get('x-ratelimit-remaining'));
    const resetAt = Number(resp.headers.get('x-ratelimit-reset'));
    const limit = Number(resp.headers.get('x-ratelimit-limit'));
    if (Number.isFinite(remaining) && Number.isFinite(resetAt)) {
      this.limiter.observe(
        remaining,
        resetAt,
        Number.isFinite(limit) && limit >= 1 ? limit : undefined,
      );
    }
  }

  /** Retry-After em segundos (numero ou data HTTP); null quando ausente. */
  private retryAfterSeconds(resp: Response): number | null {
    const header = resp.headers.get('retry-after');
    if (header === null) {
      return null;
    }
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
    const date = Date.parse(header);
    if (!Number.isNaN(date)) {
      return Math.max(0, Math.ceil((date - this.now()) / 1000));
    }
    return null;
  }

  private async parseRepo(resp: Response): Promise<RepoInfo> {
    const body = (await resp.json()) as {
      id?: number;
      full_name?: string;
      name?: string;
      language?: string | null;
      topics?: string[];
      pushed_at?: string | null;
      archived?: boolean;
      description?: string | null;
      owner?: { login?: string };
    };
    const full = body.full_name ?? '';
    const [ownerFromFull, nameFromFull] = full.split('/');
    return {
      id: Number(body.id),
      owner: (body.owner?.login ?? ownerFromFull ?? '').trim(),
      name: (body.name ?? nameFromFull ?? '').trim(),
      language: body.language ?? null,
      topics: body.topics ?? [],
      pushed_at: body.pushed_at ?? null,
      archived: body.archived ?? false,
      description: body.description ?? null,
    };
  }
}
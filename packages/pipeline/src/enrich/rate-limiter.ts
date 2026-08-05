// Limitador de ritmo do cliente GitHub (GU-202) — token bucket EM PROCESSO.
//
// DIVERGENCIA REGISTRADA (mesma do GU-007, agora para o cliente):
//   O acceptance original pedia "token bucket em Redis compartilhado entre
//   replicas". O ADR-20260728-hospedagem (ACCEPTED) ELIMINOU o Redis da
//   arquitetura: "nao ha API para limitar". Nao ha servidor, nao ha replicas
//   — o pipeline e um build local e o worker de resolucao (GU-204) roda em
//   processo unico. Um token bucket distribuido sem distribuicao e um
//   middleware procurando problema.
//
//   O que o criterio queria dizer de verdade — "o limite e da conta, nao do
//   processo" — e preservado de outra forma: o bucket e parametrizado pelo
//   limite REAL da App (x-ratelimit-limit da resposta, 5k ou 15k req/h), e o
//   `observe()` recalibra o bucket pelo x-ratelimit-remaining/limit/reset a
//   CADA resposta. O bucket nunca inventa folga: o servidor e a fonte da
//   verdade do consumo.
//
// SEMANTICA:
//   - Refill continuo a taxa limite/3600s dentro da janela; a janela e a do
//     servidor (x-ratelimit-reset) quando informada — na virada da janela o
//     bucket volta ao limite integral.
//   - `observe()`: clamp de tokens no que o servidor reportou (nunca acima
//     de x-ratelimit-limit) e registra o resetAt da janela.
//   - `retryAfter(sec)`: pausa global (403 secondary / 429), sobrepoe a
//     refill natural.
//   - PISO DE SEGURANCA (criterio #4): quando a janela e conhecida e os
//     tokens restantes <= piso, `acquire` espera a virada da janela — nunca
//     consome os ultimos `floor` tokens. Estourar o limite pode gerar
//     bloqueio da App (riskNote de GU-202): o piso nao e opcional.
//
// DETERMINISMO: `now` e `sleep` sao injetaveis (tests usam relogio virtual —
// o mesmo padrao de FakeClickHouse do ranking).
//
// NOTA: o bucket e por instancia do processo. Se um dia houver mais de um
// processo consumindo a MESMA App simultaneamente, o bucket precisa de
// estado externo — mas essa decisao esta congelada pelo ADR-hospedagem ate
// nova ADR.

export interface RateLimiterOptions {
  /** Tokens por hora (limite da App). Default 15000 (ADR-escala: 15k req/h). */
  tokensPerHour?: number;
  /** Piso de seguranca: nao usar os ultimos `floor` tokens da janela. */
  safetyFloor?: number;
  /** Relogio (ms epoch). Injetavel para determinismo. */
  now?: () => number;
  /** Espera. Injetavel (relogio virtual nos testes). */
  sleep?: (ms: number) => Promise<void>;
}

/** Constante do piso de seguranca (criterio GU-202 #4: default 100). */
export const DEFAULT_SAFETY_FLOOR = 100;
/** Limite default da App (ADR-20260728-escala: 15.000 req/hora). */
export const DEFAULT_TOKENS_PER_HOUR = 15_000;

/**
 * Token bucket com refill continuo e janela sincronizada com o servidor.
 *
 * Thread-safety nao e problema: JS e single-threaded e o consumidor (GU-204)
 * serializa chamadas por este bucket. Promises pendentes resolvem na ordem de
 * chegada.
 */
export class RateLimiter {
  /** Capacidade do bucket (tokens por janela); recalibrada pelo x-ratelimit-limit. */
  private capacity: number;
  private readonly floor: number;
  private readonly ratePerMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private tokens: number;
  private lastRefillAt: number;
  /** Fim da janela do servidor (ms epoch); null enquanto nao observada. */
  private windowEnd: number | null = null;
  /** Pausa global (Retry-After); ms epoch ate quando o bucket fica parado. */
  private pausedUntil = 0;

  constructor(opts: RateLimiterOptions = {}) {
    const tokensPerHour = opts.tokensPerHour ?? DEFAULT_TOKENS_PER_HOUR;
    if (!Number.isInteger(tokensPerHour) || tokensPerHour < 1) {
      throw new RangeError(`tokensPerHour invalido: ${tokensPerHour}`);
    }
    this.floor = opts.safetyFloor ?? DEFAULT_SAFETY_FLOOR;
    if (!Number.isInteger(this.floor) || this.floor < 0) {
      throw new RangeError(`safetyFloor invalido: ${this.floor}`);
    }
    this.capacity = tokensPerHour;
    this.ratePerMs = tokensPerHour / 3_600_000;
    this.tokens = tokensPerHour;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.lastRefillAt = this.now();
  }

  /** Tokens disponiveis agora (leitura honesta para log/metria). */
  remaining(): number {
    this.refill(this.now());
    return this.tokens;
  }

  /**
   * Espera ate conseguir `n` tokens (default 1) e consome.
   *
   * Espera em tres situacoes: pausa de Retry-After, piso de seguranca (ate a
   * virada da janela) e refill continuo quando o bucket zerou sem janela
   * conhecida.
   */
  async acquire(n = 1): Promise<void> {
    if (!Number.isInteger(n) || n < 1) {
      throw new RangeError(`acquire n invalido: ${n}`);
    }
    for (;;) {
      const t = this.now();
      this.refill(t);
      if (this.windowEnd !== null && t >= this.windowEnd) {
        // Janela do servidor virou: saldo integral de novo.
        this.windowEnd = null;
        this.tokens = this.capacity;
      }
      if (t < this.pausedUntil) {
        await this.sleep(this.pausedUntil - t);
        continue;
      }
      if (this.windowEnd !== null && this.tokens <= this.floor) {
        // PISO: nao tocar nos ultimos `floor` tokens da janela. Espera a
        // virada — se o servidor resetar antes do previsto, `observe` da
        // proxima resposta recalibra.
        const wait = this.windowEnd - t;
        if (wait > 0) {
          await this.sleep(wait);
          continue;
        }
      }
      if (this.tokens >= n) {
        this.tokens -= n;
        return;
      }
      // Bucket sem janela observada: espera o refill continuo repor `n`.
      const wait = Math.max((n - this.tokens) / this.ratePerMs, 1);
      await this.sleep(wait);
    }
  }

  /**
   * Recalibra o bucket pela resposta do servidor (criterio #3): clamp dos
   * tokens no x-ratelimit-remaining e janela ate x-ratelimit-reset. O limite
   * (x-ratelimit-limit) atualiza a capacidade — o limite e da conta, nao do
   * processo.
   */
  observe(remaining: number, resetAtSeconds: number, limit?: number): void {
    if (!Number.isFinite(remaining) || !Number.isFinite(resetAtSeconds)) {
      return;
    }
    const t = this.now();
    const resetMs = resetAtSeconds * 1000;
    if (resetMs <= t) {
      // Janela ja virou (ou relogios dessincronizados): saldo integral.
      this.tokens = this.capacity;
      this.windowEnd = null;
      this.lastRefillAt = t;
      return;
    }
    if (limit !== undefined && Number.isFinite(limit) && limit >= 1) {
      this.capacity = limit;
    }
    // clamp: nunca mais que o limite da janela, nunca negativo.
    this.tokens = Math.min(Math.max(remaining, 0), this.capacity);
    this.windowEnd = resetMs;
    this.lastRefillAt = t;
  }

  /**
   * Pausa global por Retry-After (403 secondary rate limit / 429). Soma-se a
   * qualquer pausa anterior (o bucket nunca re-abre antes do prometido).
   */
  retryAfter(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + seconds * 1000);
  }

  private refill(t: number): void {
    if (t <= this.lastRefillAt) {
      return;
    }
    const gained = (t - this.lastRefillAt) * this.ratePerMs;
    this.tokens = Math.min(this.tokens + gained, this.capacity);
    this.lastRefillAt = t;
  }
}

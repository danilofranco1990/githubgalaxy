// Testes unitarios do RateLimiter (GU-202) — token bucket em processo.
//
// Sem relogio real: virtualClock() controla now/sleep — o teste avanca o
// tempo manualmente e o sleep pula o intervalo (mesmo padrao de determinismo
// do FakeClickHouse do ranking).
//
// Cobertura:
//   refill continuo quando o bucket zera sem janela observada
//   observe() recalibra por remaining/limit/reset (criterio #3)
//   piso de seguranca para na virada da janela (criterio #4)
//   virada da janela volta o saldo ao limite integral (criterio #7)
//   retryAfter pausa global (criterio #6)
//   capacidade recalibrada pelo x-ratelimit-limit (o limite e da conta)
//   params invalidos rejeitados

import { describe, expect, it } from 'vitest';
import { DEFAULT_SAFETY_FLOOR, RateLimiter } from './rate-limiter.js';

/** Relogio virtual: sleep avanca `t` pelo intervalo (sem espera real). */
function virtualClock(msEpoch = 1_000_000_000_000) {
  let t = msEpoch;
  const now = () => t;
  const sleep = async (ms: number) => {
    t += ms;
  };
  const advance = (ms: number) => {
    t += ms;
  };
  return { now, sleep, advance };
}

describe('RateLimiter — unidade (relogio virtual)', () => {
  it('adquire do saldo inicial sem espera e reporta remaining()', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({ tokensPerHour: 15_000, now: clock.now, sleep: clock.sleep });

    await limiter.acquire(3);

    expect(clock.now()).toBe(1_000_000_000_000); // nada esperou
    expect(limiter.remaining()).toBe(14_997);
  });

  it('bucket zerado sem janela: refill continuo repoe em 1 token/ms (3.6M/h)', async () => {
    const clock = virtualClock();
    // 3.600.000/h = 1 token por ms — contas limpas.
    const limiter = new RateLimiter({ tokensPerHour: 3_600_000, now: clock.now, sleep: clock.sleep });

    await limiter.acquire(3_600_000); // zera o bucket
    expect(limiter.remaining()).toBe(0);

    await limiter.acquire(1); // precisa de 1 token -> espera exatamente 1ms

    expect(clock.now() - 1_000_000_000_000).toBe(1);
    expect(limiter.remaining()).toBe(0);
  });

  it('observe() recorta o saldo ao remaining do servidor (nunca inventa folga)', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({ tokensPerHour: 15_000, now: clock.now, sleep: clock.sleep });

    limiter.observe(5, (clock.now() + 3_600_000) / 1000, 15_000);

    expect(limiter.remaining()).toBe(5);
  });

  it('piso de seguranca: remaining <= floor para a fila ate a virada da janela', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({
      tokensPerHour: 15_000,
      safetyFloor: DEFAULT_SAFETY_FLOOR,
      now: clock.now,
      sleep: clock.sleep,
    });
    const resetInMs = 10_000;
    limiter.observe(DEFAULT_SAFETY_FLOOR, (clock.now() + resetInMs) / 1000, 15_000);

    await limiter.acquire();

    // Nao consumiu um token da janela: esperou exatamente a virada.
    expect(clock.now() - 1_000_000_000_000).toBe(10_000);
    expect(limiter.remaining()).toBe(14_999); // 15000 de volta - 1 consumido
  });

  it('virada da janela devolve o saldo integral (criterio reset de janela)', async () => {
    const clock = virtualClock();
    // floor=0: o teste quer exercitar o consumo do saldo observado, nao o
    // piso (o piso e o caso de teste acima, com remaining <= floor).
    const limiter = new RateLimiter({
      tokensPerHour: 15_000,
      safetyFloor: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    limiter.observe(1, (clock.now() + 5_000) / 1000, 15_000);
    await limiter.acquire(); // consome o unico token da janela
    expect(limiter.remaining()).toBe(0);

    clock.advance(5_000); // janela vira
    await limiter.acquire();

    expect(limiter.remaining()).toBe(14_999);
  });

  it('retryAfter pausa o bucket pelo numero de segundos prometido', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({ tokensPerHour: 15_000, now: clock.now, sleep: clock.sleep });

    limiter.retryAfter(7);
    await limiter.acquire();

    expect(clock.now() - 1_000_000_000_000).toBe(7_000);
  });

  it('capacidade recalibra pelo x-ratelimit-limit (limite da conta, nao do processo)', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({ tokensPerHour: 15_000, now: clock.now, sleep: clock.sleep });
    const resetInMs = 3_600_000;

    // App com limite menor (5k/h): o bucket inteiro passa a ser 5000.
    limiter.observe(4_000, (clock.now() + resetInMs) / 1000, 5_000);
    await limiter.acquire(4_000); // consome ate o remaining do servidor
    clock.advance(resetInMs);
    await limiter.acquire(1);

    expect(limiter.remaining()).toBe(4_999); // 5000 - 1, e nao 15000 - 1
  });

  it('acquire() negativo/invalido e opcoes invalidas sao rejeitados', async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter({ tokensPerHour: 15_000, now: clock.now, sleep: clock.sleep });

    await expect(limiter.acquire(0)).rejects.toThrow(RangeError);
    await expect(limiter.acquire(-1)).rejects.toThrow(RangeError);
    expect(() => new RateLimiter({ tokensPerHour: 0 })).toThrow(RangeError);
    expect(() => new RateLimiter({ safetyFloor: -1 })).toThrow(RangeError);
  });
});

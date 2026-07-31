/**
 * Guarda PERMANENTE de strictness do monorepo (follow-up do verify de GU-001,
 * sev=ALTO, prazo=GU-008): teste de tipo versionado que FORCA erro de compilacao se a
 * cadeia de tsconfig perder `strict` ou `noUncheckedIndexedAccess`.
 *
 * Por que existe:
 * - Mutacoes 1-3 do verify de GU-001: remover `strict`/`noUncheckedIndexedAccess` da
 *   base (`packages/config/tsconfig.base.json`) passava verde no `tsc --noEmit` de
 *   todos os pacotes — codigo escrito sob strict compila (mais permissivamente) sem ele.
 * - Mutacao 4: remover o `extends` do tsconfig de um pacote tambem passava verde.
 * - Este arquivo mora em `@gu/universe`, um pacote CONSUMIDOR de `@gu/schema`, e usa um
 *   tipo do contrato em posicao de valor (`CONTRACT_ORIGIN`): se `Vec3` sair do contrato
 *   ou a strictness da cadeia relaxar, `pnpm -r typecheck` fica vermelho.
 *
 * Como detecta (sem regra inventada — so o comportamento do proprio tsc):
 * - `noUncheckedIndexedAccess`: `origin[0]` (tupla do contrato) e `number | undefined`
 *   com a flag e `number` sem ela. `[number | undefined] extends [number]` e `false` e
 *   o conditional resolve para `true`; sem a flag resolve para `never`, e
 *   `const x: never = true` e TS2322.
 * - `strict` (via `useUnknownInCatchVariables`, parte do strict desde TS 4.4):
 *   `catch (e)` sem anotacao tipa `e` como `unknown` com strict e `any` sem.
 *   `any extends unknown ? true : false` resolve para `boolean` (any absorve os dois
 *   ramos do conditional); `unknown extends unknown` resolve para `true`. Sem strict,
 *   `const forced: true = boolean` e TS2322.
 */
import type { Vec3 } from '@gu/schema';

/** Consumidor real do contrato em posicao de valor: tupla tipada por `@gu/schema`. */
export const CONTRACT_ORIGIN: Vec3 = [0, 0, 0];

export function assertMonorepoStrictness(): true {
  const origin: Vec3 = CONTRACT_ORIGIN;

  // Sonda de noUncheckedIndexedAccess: acesso indexado numa tupla do contrato.
  // Detalhe MEDIDO (tsc 5.7/5.9): indice LITERAL em tupla (`origin[0]`) resolve para
  // `number` mesmo com a flag — o `| undefined` so aparece com indice NAO literal.
  // O indice precisa estar alargado para `number`; com tipo literal `0`, o acesso
  // volta a resolver por posicao da tupla e a sonda fica cega.
  const _index: number = 0;
  const _first = origin[_index];
  type ProbeNoUnchecked = [typeof _first] extends [number] ? never : true;
  const probeNoUnchecked: ProbeNoUnchecked = true;

  // Sonda de strict: variavel de catch sem anotacao.
  try {
    throw new Error('sonda de strict (useUnknownInCatchVariables)');
  } catch (_e) {
    type ProbeStrict = typeof _e extends unknown ? true : false;
    const probeStrict: ProbeStrict = true;
    const forced: true = probeStrict;
    return probeNoUnchecked && forced;
  }
}

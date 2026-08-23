/**
 * Worker de decode de tiles de estrelas — GU-802 (L8, Motor 3D).
 *
 * == Por que existe um worker ==
 * Criterio de aceite #2 do GU-802: "decode em Web Worker — a thread principal nunca
 * bloqueia por parse". Um tile de 8192 estrelas (tile_capacity do ADR-tiles) decodifica
 * em ~0,5-2 ms — pouco isolado, mas o TileSelector do GU-803 tem orcamento de 2 ms por
 * frame; um tile caindo no meio do render derruba o frame. No browser o decode acontece
 * neste worker dedicado; a thread principal so posta o buffer e recebe o tile pronto.
 *
 * == FONTE UNICA da logica de decode (padrao createWorkerCore do GU-504) ==
 * `decodeTileMessage` e a unica funcao que conhece o protocolo id/result/error. Tres
 * caminhos consomem a MESMA funcao — nunca tres implementacoes:
 *
 *   1. o entrypoint real do worker (guard abaixo);
 *   2. o fallback inline do TileLoader (ambientes sem `Worker`: jsdom, SSR);
 *   3. o worker fake dos testes (loader.test.ts), que delega a `decodeTileMessage`.
 *
 * O parse binario em si e sempre `decodeTile` de @gu/schema (regra inviolavel #4 do
 * CLAUDE.md): writer e reader compartilham o codec unico; qualquer reimplementacao
 * produziria lixo silencioso, nao excecao. Nenhum byte do tile e lido aqui diretamente.
 *
 * == Zero-copy ==
 * O main thread posta o buffer com transferable (perde a referencia); o worker decodifica
 * (as views do `DecodedTile` apontam para o MESMO buffer) e posta a resposta transferindo
 * o buffer de volta. Os `TypedArray` do tile continuam sobre o unico `ArrayBuffer` que
 * viajou: nenhuma copia em nenhum sentido. O contrato do layout (40 B de header + 36
 * B/estrela, offsets naturalmente alinhados) e o que torna isso possivel sem copiar.
 *
 * == Guard do entrypoint ==
 * O TileLoader importa este modulo na thread principal para usar `decodeTileMessage` no
 * fallback inline. O bloco `if` abaixo so instala `onmessage` quando o contexto e um
 * worker de verdade (`window` inexistente + `self` presente) — caso contrario, importar
 * este arquivo sobrescreveria `window.onmessage` no app. Nos testes (jsdom) `window`
 * existe, entao o entrypoint nunca roda la.
 */

import { decodeTile, TileDecodeError, type DecodedTile, type TileDecodeErrorCode } from '@gu/schema';

/** Mensagem que o main thread posta para o worker. */
export interface DecodeRequest {
  /** Correlaciona resposta e pedido (o worker nao guarda estado). */
  readonly id: number;
  /** Buffer binario do tile (40 + 36N bytes). Transferido, nunca clonado. */
  readonly buffer: ArrayBuffer;
}

/**
 * Erro serializado de decode. So viaja por `postMessage` o que `TileDecodeError` ja
 * carrega (name/code/message) — o worker nao inventa campos.
 */
export interface DecodeErrorEnvelope {
  readonly name: string;
  /** `TileDecodeErrorCode` do @gu/schema (BUFFER_TOO_SHORT, BAD_MAGIC, ...). */
  readonly code: TileDecodeErrorCode;
  readonly message: string;
}

/** Resposta do worker: resultado ou erro — nunca ambos. */
export type DecodeResponse =
  | { readonly id: number; readonly result: DecodedTile }
  | { readonly id: number; readonly error: DecodeErrorEnvelope };

/**
 * Nucleo puro do worker (padrao createWorkerCore do GU-504). Recebe o pedido e devolve
 * a resposta SEM efeitos colaterais — o entrypoint real, o fallback inline do TileLoader
 * e o worker fake dos testes chamam exatamente esta funcao, entao o decode testado e o
 * decode de producao.
 *
 * `TileDecodeError` (do codec) vira envelope estruturado. Qualquer outro erro escapa de
 * proposito: no worker real ele vira o evento 'error' do Worker (o TileLoader falha os
 * pedidos pendentes); no fallback inline ele propaga para o laco de retry do loader.
 */
export function decodeTileMessage(request: DecodeRequest): DecodeResponse {
  const { id, buffer } = request;
  try {
    return { id, result: decodeTile(buffer) };
  } catch (error) {
    if (error instanceof TileDecodeError) {
      return { id, error: { name: error.name, code: error.code, message: error.message } };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------
// Entrypoint real do Web Worker (ver "Guard do entrypoint" no cabecalho)
// ---------------------------------------------------------------------------------------

/**
 * Escopo minimo do worker dedicado que este modulo usa. `DedicatedWorkerGlobalScope`
 * mora em `lib.webworker.d.ts`, que nao entra no tsconfig do pacote (`lib: DOM` —
 * adicionar WebWorker junto com DOM conflita). O tipo estrutural cobre so o que o
 * entrypoint toca: `onmessage` e `postMessage` com transferable.
 */
interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(message: unknown, transfer?: readonly Transferable[]): void;
}

if (typeof window === 'undefined' && typeof self !== 'undefined') {
  const scope = self as unknown as DedicatedWorkerScopeLike;
  scope.onmessage = (event: MessageEvent<DecodeRequest>) => {
    const response = decodeTileMessage(event.data);
    if ('result' in response) {
      // Devolve o buffer transferido de volta (transferable list): as views do
      // DecodedTile continuam sobre o UNICO ArrayBuffer — zero-copy nos dois sentidos.
      scope.postMessage(response, [event.data.buffer]);
    } else {
      scope.postMessage(response);
    }
  };
}

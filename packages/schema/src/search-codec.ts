/**
 * Codec binario dos shards do indice de busca estatico (GU-702, L7-02).
 *
 * O cliente de busca (GU-703) baixa UM shard por prefixo de login
 * (`/search/{version}/{aa}.bin`, particionado pelos 2 primeiros caracteres) e filtra em
 * memoria — para o fly-to acontecer sem segundo request, cada entrada carrega a posicao
 * espacial do dev (3x f32) e o indice u16 da galaxia, alem do login e do dev_id.
 *
 * O formato e contrato entre o pipeline (escritor) e o cliente (leitor), mesma natureza do
 * `tile-codec.ts`: divergir offsets produz lixo silencioso, nao excecao (risco R-05), por
 * isso encode e decode moram neste MESMO arquivo e leem as MESMAS constantes (regra
 * inviolavel #4 do CLAUDE.md — writer e reader NUNCA com implementacoes separadas).
 *
 * ## Layout (autoritativo)
 *
 * Header — 16 bytes:
 *
 * | offset | campo         | tipo   |
 * |--------|---------------|--------|
 * | 0      | magic         | u32 (= `SEARCH_INDEX_MAGIC`) |
 * | 4      | schemaVersion | u16 (= `SEARCH_INDEX_SCHEMA_VERSION`) |
 * | 6      | reserved      | u16 (zero) |
 * | 8      | entryCount (E)| u32 |
 * | 12     | payloadBytes  | u32 (tamanho do blob = corpo das E entradas) |
 *
 * Corpo — **Array of Structures** (uma entrada por dev), 57 bytes por entrada, nesta
 * ordem exata:
 *
 * | offset (dentro da entrada) | campo    | tipo   |
 * |----------------------------|----------|--------|
 * | 0                          | login    | 39 bytes ASCII (largura fixa) |
 * | 39                         | devId    | u32    |
 * | 43                         | position | f32 x3 |
 * | 55                         | galaxyId | u16    |
 *
 * `byteLength === 16 + E * 57`, sem byte de padding em lugar nenhum.
 *
 * ## Login em largura fixa de 39 bytes — decisao documentada
 *
 * O teto real do login do GitHub e **39 caracteres** (regra oficial de usernames
 * `[a-zA-Z0-9-]`, maximo 39; um login mais longo e rejeitado na criacao da conta). O
 * teto vale em bytes: o GitHub so aceita ASCII, entao 39 caracteres = 39 bytes UTF-8.
 *
 * Largura fixa foi escolhida sobre largura variavel porque:
 *  1. **Leitura O(1)** — entrada `i` comeca em `16 + i * 57`, sem indice de offsets e sem
 *     scan; o cliente de busca itera as 23k entradas do shard em laco simples.
 *  2. **Custo desprezivel** — 23.000 entradas x 57 B = ~1,31 MB cru; o espaco "perdido"
 *     pelo padding (login medio ~12 B) e o que o brotli q11 recupera com folga
 *     (criterio #3: < 300 KB comprimido). Medido no teste do criterio #3 (GU-702).
 *
 * Padding: o login e gravado no comeco do campo e o restante e **zero** (`0x00`). O decode
 * corta no primeiro zero — um login com byte zero interno e impossivel (ASCII puro, e
 * `0x00` nao e `[a-zA-Z0-9-]`), entao o primeiro zero e sempre fim de string. Um login de
 * exatamente 39 caracteres ocupa o campo inteiro, sem zero de terminacao.
 *
 * O login gravado e o **ORIGINAL** (case preservada, para exibicao). A normalizacao para
 * minusculas e responsabilidade do particionamento no pipeline (GU-702), que usa
 * `lower(login).slice(0, 2)` como chave de shard — a busca case-insensitive acontece por
 * a chave ser minuscula, nao por o valor armazenado ser alterado.
 *
 * ## Endianness
 *
 * Todo acesso via `DataView` passa `littleEndian = true` EXPLICITAMENTE (armadilha
 * registrada no CLAUDE.md: omitir da big-endian, e encode/decode erram juntos passando no
 * round-trip). `setUint8`/`getUint8` nao recebem o flag: um unico byte nao tem ordem.
 *
 * ## Validacao
 *
 * `decodeSearchShard` rejeita com `SearchIndexDecodeError` (nomeado, com `code`) quando:
 * buffer menor que o header, `magic` nao bate, `schemaVersion` nao bate, `payloadBytes`
 * nao bate com `E * 57`, ou `byteLength` nao e exatamente `16 + E * 57` (cobre download
 * truncado e arquivo com APPEND).
 *
 * `encodeSearchShard` rejeita com `SearchIndexEncodeError` (nomeado, com `code`): login
 * vazio, login acima de 39 bytes UTF-8 (truncar em silencio esconderia um dev da busca), e
 * float nao finito em `position` (mesmo gate do `tile-codec.ts` — `NaN` grava bytes
 * validos que decodificam como `NaN`, uma estrela que some do fly-to sem erro nenhum).
 */

import {
  SEARCH_INDEX_MAGIC,
  SEARCH_INDEX_SCHEMA_VERSION,
} from './constants.js';
import type { Vec3 } from './entities.js';

/**
 * Passado em TODO acesso a `DataView`. Constante nomeada para que a omissao do argumento
 * (que daria big-endian) seja visivel numa revisao, e nao um espaco em branco.
 */
const LITTLE_ENDIAN = true;

/** Tamanho do header do shard em bytes. */
export const SEARCH_INDEX_HEADER_BYTES = 16;

/**
 * Teto do login do GitHub em bytes: 39 caracteres ASCII (regra oficial de usernames,
 * maximo 39). Largura fixa — ver decisao no cabecalho.
 */
export const SEARCH_INDEX_LOGIN_BYTES = 39;

/** Custo de uma entrada no corpo do shard em bytes: 39 (login) + 4 + 12 + 2. */
export const SEARCH_INDEX_BYTES_PER_ENTRY = 57;

/**
 * Offsets dos campos do header. Unica declaracao — `encodeSearchShard` e
 * `decodeSearchShard` leem daqui, nunca de literais soltos, para que um deslocamento seja
 * impossivel de introduzir so num dos lados.
 */
const HEADER_OFFSET = {
  magic: 0,
  schemaVersion: 4,
  reserved: 6,
  entryCount: 8,
  payloadBytes: 12,
} as const;

/**
 * Offsets dos campos dentro de UMA entrada. `encodeSearchShard` e `decodeSearchShard`
 * leem daqui — a ordem dos campos na entrada e contrato, nao estilo.
 */
const ENTRY_OFFSET = {
  login: 0,
  devId: 39,
  position: 43,
  galaxyId: 55,
} as const;

/** Tamanho total do shard, em bytes, para `entryCount` entradas: `16 + 57E`. */
export function searchShardByteLength(entryCount: number): number {
  return SEARCH_INDEX_HEADER_BYTES + entryCount * SEARCH_INDEX_BYTES_PER_ENTRY;
}

/** Uma entrada do indice, em termos do layout binario (nao do tile). */
export interface SearchIndexEntry {
  /** Login ORIGINAL (case preservada — exibicao). A busca normaliza para minuscula. */
  readonly login: string;
  /** `actor_id` do GH Archive. Nunca `login` — logins sao renomeaveis (CLAUDE.md). */
  readonly devId: number;
  /** Posicao no espaco do universo — o fly-to do cliente sem segundo request. */
  readonly position: Vec3;
  /**
   * Indice `u16` da galaxia no manifest, JA resolvido pelo pipeline (mesma ordem
   * `GALAXIES_SQL`, COLLATE "C", dos tiles — GU-604). Nao e `Galaxy.id`; o codec nao
   * conhece o mapeamento string->indice (quem faz e o pipeline).
   */
  readonly galaxyId: number;
}

/** Shard decodificado — entradas materializadas, na ordem em que foram gravadas. */
export interface DecodedSearchShard {
  readonly schemaVersion: number;
  readonly entryCount: number;
  /** `payloadBytes` do header: o tamanho do blob declarado pelo escritor. */
  readonly payloadBytes: number;
  readonly entries: SearchIndexEntry[];
}

/** Motivo de rejeicao de um buffer pelo `decodeSearchShard`. */
export type SearchIndexDecodeErrorReason =
  | 'BUFFER_TOO_SHORT'
  | 'BAD_MAGIC'
  | 'SCHEMA_VERSION_MISMATCH'
  | 'BUFFER_LENGTH_MISMATCH';

/**
 * Erro de decodificacao de um shard do indice de busca. Sempre lançado, nunca tolerado:
 * um shard corrompido decodificado "na tolerancia" produziria busca com logins/posicoes
 * errados sem nenhum aviso (regra inviolavel #6 do CLAUDE.md — corte silencioso e
 * proibido).
 */
export class SearchIndexDecodeError extends Error {
  override readonly name = 'SearchIndexDecodeError';

  constructor(
    readonly code: SearchIndexDecodeErrorReason,
    message: string,
  ) {
    super(message);
  }
}

/** Motivo de rejeicao de uma entrada pelo `encodeSearchShard`. */
export type SearchIndexEncodeErrorReason =
  | 'EMPTY_LOGIN'
  | 'LOGIN_TOO_LONG'
  | 'NOT_FINITE';

/**
 * Erro de encode de um shard. Existe por um motivo especifico: um login de 40 bytes
 * truncado em 39 viraria um dev que a busca encontra pelo login errado — falhar no build e
 * barato, publicar lixo silencioso e o risco que o formato binario existe para evitar.
 */
export class SearchIndexEncodeError extends Error {
  override readonly name = 'SearchIndexEncodeError';

  constructor(
    readonly code: SearchIndexEncodeErrorReason,
    message: string,
  ) {
    super(message);
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Codifica `login` no campo de largura fixa `SEARCH_INDEX_LOGIN_BYTES` (zero-padded).
 * O GitHub so aceita ASCII em usernames, entao `byteLength === login.length` sempre; a
 * validacao e por bytes mesmo assim (um dado corrompido com multibyte nao pode passar).
 */
function encodeLogin(login: string, what: string): Uint8Array {
  if (login.length === 0) {
    throw new SearchIndexEncodeError('EMPTY_LOGIN', `${what}: login vazio`);
  }
  const bytes = textEncoder.encode(login);
  if (bytes.byteLength > SEARCH_INDEX_LOGIN_BYTES) {
    throw new SearchIndexEncodeError(
      'LOGIN_TOO_LONG',
      `${what}: login ${JSON.stringify(login)} tem ${bytes.byteLength} bytes, ` +
        `acima do teto de ${SEARCH_INDEX_LOGIN_BYTES} do GitHub — nunca truncar em silencio`,
    );
  }
  const field = new Uint8Array(SEARCH_INDEX_LOGIN_BYTES);
  field.set(bytes);
  return field;
}

/** Le o campo de login de largura fixa, cortando no primeiro zero (fim de string). */
function decodeLogin(view: DataView, offset: number): string {
  const field = new Uint8Array(view.buffer, view.byteOffset + offset, SEARCH_INDEX_LOGIN_BYTES);
  let end = SEARCH_INDEX_LOGIN_BYTES;
  for (let i = 0; i < SEARCH_INDEX_LOGIN_BYTES; i += 1) {
    if (field[i] === 0) {
      end = i;
      break;
    }
  }
  return textDecoder.decode(field.subarray(0, end));
}

/**
 * Lanca `SearchIndexEncodeError` para todo float nao finito. Nomear a entrada e o eixo na
 * mensagem: um `NaN` silencioso vira uma estrela que o fly-to nao consegue localizar, sem
 * rastro nenhum (regra inviolavel #6 do CLAUDE.md).
 */
function assertFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) {
    throw new SearchIndexEncodeError('NOT_FINITE', `${what} e ${value}, nao finito`);
  }
}

/**
 * Serializa um shard no layout binario acima. O buffer devolvido tem exatamente
 * `16 + 57 * entries.length` bytes, com as entradas NA ORDEM EM QUE VIERAM — quem emite
 * deve entregar ordenadas por (login lowercase, devId) ascendente (o contrato de ordem do
 * pipeline, GU-702); o codec nao reordena nada.
 */
export function encodeSearchShard(entries: readonly SearchIndexEntry[]): ArrayBuffer {
  const entryCount = entries.length;
  const buffer = new ArrayBuffer(searchShardByteLength(entryCount));
  const view = new DataView(buffer);
  const body = new Uint8Array(buffer);

  view.setUint32(HEADER_OFFSET.magic, SEARCH_INDEX_MAGIC, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.schemaVersion, SEARCH_INDEX_SCHEMA_VERSION, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.reserved, 0, LITTLE_ENDIAN);
  view.setUint32(HEADER_OFFSET.entryCount, entryCount, LITTLE_ENDIAN);
  view.setUint32(HEADER_OFFSET.payloadBytes, entryCount * SEARCH_INDEX_BYTES_PER_ENTRY, LITTLE_ENDIAN);

  for (const [i, entry] of entries.entries()) {
    const at = SEARCH_INDEX_HEADER_BYTES + i * SEARCH_INDEX_BYTES_PER_ENTRY;
    body.set(encodeLogin(entry.login, `entrada ${i}`), at + ENTRY_OFFSET.login);
    view.setUint32(at + ENTRY_OFFSET.devId, entry.devId, LITTLE_ENDIAN);
    // Indices literais (0/1/2) e nao um laco: `Vec3` e uma tupla de 3, e indexar tupla com
    // variavel sob `noUncheckedIndexedAccess` devolveria `number | undefined`.
    assertFinite(entry.position[0], `entrada ${i} (devId ${entry.devId}) position[0]`);
    assertFinite(entry.position[1], `entrada ${i} (devId ${entry.devId}) position[1]`);
    assertFinite(entry.position[2], `entrada ${i} (devId ${entry.devId}) position[2]`);
    view.setFloat32(at + ENTRY_OFFSET.position + 0, entry.position[0], LITTLE_ENDIAN);
    view.setFloat32(at + ENTRY_OFFSET.position + 4, entry.position[1], LITTLE_ENDIAN);
    view.setFloat32(at + ENTRY_OFFSET.position + 8, entry.position[2], LITTLE_ENDIAN);
    view.setUint16(at + ENTRY_OFFSET.galaxyId, entry.galaxyId, LITTLE_ENDIAN);
  }

  return buffer;
}

/**
 * Le um shard do indice de busca. Diferente do tile (views zero-copia), as entradas sao
 * materializadas: o login e uma string por natureza, e o cliente de busca (GU-703) filtra
 * 23k entradas em memoria — o custo de materializar e o proprio proposito do formato.
 *
 * Rejeita com `SearchIndexDecodeError` (nomeado, com `code`) quando: o buffer e menor que
 * o header, `magic` nao bate, `schemaVersion` nao bate, `payloadBytes` nao bate com
 * `E * 57`, ou `byteLength` nao e exatamente `16 + E * 57`. O ultimo caso cobre download
 * truncado e arquivo com APPEND — sem essa checagem, um shard truncado decodificaria
 * logins/posicoes de bytes vizinhos sem aviso nenhum.
 */
export function decodeSearchShard(buffer: ArrayBuffer): DecodedSearchShard {
  if (buffer.byteLength < SEARCH_INDEX_HEADER_BYTES) {
    throw new SearchIndexDecodeError(
      'BUFFER_TOO_SHORT',
      `shard tem ${buffer.byteLength} bytes, menos que o header de ${SEARCH_INDEX_HEADER_BYTES}`,
    );
  }

  const view = new DataView(buffer);
  const magic = view.getUint32(HEADER_OFFSET.magic, LITTLE_ENDIAN);
  if (magic !== SEARCH_INDEX_MAGIC) {
    throw new SearchIndexDecodeError(
      'BAD_MAGIC',
      `magic 0x${magic.toString(16).padStart(8, '0')} != 0x${SEARCH_INDEX_MAGIC.toString(16)} — buffer nao e um shard do indice de busca`,
    );
  }
  const schemaVersion = view.getUint16(HEADER_OFFSET.schemaVersion, LITTLE_ENDIAN);
  if (schemaVersion !== SEARCH_INDEX_SCHEMA_VERSION) {
    throw new SearchIndexDecodeError(
      'SCHEMA_VERSION_MISMATCH',
      `schemaVersion ${schemaVersion} != ${SEARCH_INDEX_SCHEMA_VERSION} — shard de outra versao de layout, rebuild necessario`,
    );
  }

  const entryCount = view.getUint32(HEADER_OFFSET.entryCount, LITTLE_ENDIAN);
  const payloadBytes = view.getUint32(HEADER_OFFSET.payloadBytes, LITTLE_ENDIAN);
  const expectedPayload = entryCount * SEARCH_INDEX_BYTES_PER_ENTRY;
  if (payloadBytes !== expectedPayload) {
    throw new SearchIndexDecodeError(
      'BUFFER_LENGTH_MISMATCH',
      `payloadBytes do header ${payloadBytes} != ${expectedPayload} para entryCount ${entryCount} (${SEARCH_INDEX_BYTES_PER_ENTRY} B por entrada) — header inconsistente`,
    );
  }

  const expectedBytes = searchShardByteLength(entryCount);
  if (buffer.byteLength !== expectedBytes) {
    throw new SearchIndexDecodeError(
      'BUFFER_LENGTH_MISMATCH',
      `shard tem ${buffer.byteLength} bytes, esperado ${expectedBytes} para entryCount ${entryCount} (16 + ${SEARCH_INDEX_BYTES_PER_ENTRY}E) — provavel truncamento ou append`,
    );
  }

  const entries: SearchIndexEntry[] = new Array(entryCount);
  for (let i = 0; i < entryCount; i += 1) {
    const at = SEARCH_INDEX_HEADER_BYTES + i * SEARCH_INDEX_BYTES_PER_ENTRY;
    entries[i] = {
      login: decodeLogin(view, at + ENTRY_OFFSET.login),
      devId: view.getUint32(at + ENTRY_OFFSET.devId, LITTLE_ENDIAN),
      position: [
        view.getFloat32(at + ENTRY_OFFSET.position + 0, LITTLE_ENDIAN),
        view.getFloat32(at + ENTRY_OFFSET.position + 4, LITTLE_ENDIAN),
        view.getFloat32(at + ENTRY_OFFSET.position + 8, LITTLE_ENDIAN),
      ],
      galaxyId: view.getUint16(at + ENTRY_OFFSET.galaxyId, LITTLE_ENDIAN),
    };
  }

  return {
    schemaVersion,
    entryCount,
    payloadBytes,
    entries,
  };
}
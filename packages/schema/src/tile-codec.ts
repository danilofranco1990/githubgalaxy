/**
 * Codec binario do tile de estrelas (ADR-20260728-tiles-binarios-octree, corrigido por
 * ADR-20260729-errata-tamanho-do-tile).
 *
 * `encodeTile` e `decodeTile` moram no MESMO arquivo e leem as MESMAS constantes de offset
 * (`TILE_HEADER_BYTES`, `TILE_BYTES_PER_STAR`, `tileArrayOffsets`) — regra inviolavel #4 do
 * CLAUDE.md. Writer e reader com implementacoes separadas nao produzem excecao quando
 * divergem: produzem lixo silencioso que so aparece como estrela na posicao errada meses
 * depois (risco R-05).
 *
 * ## Layout (autoritativo)
 *
 * Header — 40 bytes:
 *
 * | offset | campo         | tipo   |
 * |--------|---------------|--------|
 * | 0      | magic         | u32 (= `TILE_MAGIC`) |
 * | 4      | schemaVersion | u16 (= `TILE_SCHEMA_VERSION`) |
 * | 6      | depth         | u16 |
 * | 8      | starCount (N) | u32 |
 * | 12     | bboxMin[3]    | f32 x3 |
 * | 24     | bboxMax[3]    | f32 x3 |
 * | 36     | reserved      | u32 |
 *
 * Corpo — Structure of Arrays, 36 bytes por estrela, nesta ordem exata:
 *
 * | array           | offset      | tipo     |
 * |-----------------|-------------|----------|
 * | position        | 40          | f32[N*3] |
 * | devId           | 40 + 12N    | u32[N]   |
 * | galaxyId        | 40 + 16N    | u16[N]   |
 * | colorClass      | 40 + 18N    | u8[N]    |
 * | brightnessClass | 40 + 19N    | u8[N]    |
 * | radius          | 40 + 20N    | f32[N]   |
 * | metricMass      | 40 + 24N    | u32[N]   |
 * | metricRecent    | 40 + 28N    | u32[N]   |
 * | metricImpact    | 40 + 32N    | u32[N]   |
 *
 * `byteLength === 40 + N * 36`, sem byte de padding em lugar nenhum. Todo array do corpo
 * cai num offset naturalmente alinhado ao seu elemento **para todo N** — e essa propriedade
 * que permite `decodeTile` devolver `TypedArray` como view sobre o `ArrayBuffer` original,
 * sem copia (`new Float32Array(buffer, offset, len)` lanca `RangeError` se `offset` nao for
 * multiplo de 4). Mudar a ordem ou a largura de um campo quebra o alinhamento em silencio
 * para alguns N e nao para outros — por isso a ordem acima e contrato, nao estilo.
 *
 * ## Endianness
 *
 * Todo acesso via `DataView` passa `littleEndian = true` EXPLICITAMENTE. Omitir o argumento
 * da big-endian por default (`DataView` e o unico lugar do JS onde big-endian e o padrao),
 * e o erro sobrevive a qualquer teste de round-trip porque encode e decode erram juntos —
 * armadilha registrada no CLAUDE.md. `setUint8`/`getUint8` nao recebem o flag: um unico byte
 * nao tem ordem.
 *
 * Consequencia assumida: `decodeTile` devolve `TypedArray`s, que sao SEMPRE lidos na ordem
 * de bytes da plataforma. Num host big-endian o corpo do tile seria lido invertido. Isso e
 * aceito de forma consciente — zero-copia e o requisito, e todo alvo do projeto (browsers
 * WebGL2 em x86/ARM, Node no build local) e little-endian. O header, que passa por
 * `DataView`, e imune a isso; o corpo nao pode ser sem abrir mao da zero-copia.
 */

import {
  BRIGHTNESS_CLASS,
  COLOR_CLASS,
  TILE_MAGIC,
  TILE_SCHEMA_VERSION,
  type BrightnessClass,
  type ColorClass,
} from './constants.js';
import type { Vec3 } from './entities.js';

/**
 * Passado em TODO acesso a `DataView`. Constante nomeada para que a omissao do argumento
 * (que daria big-endian) seja visivel numa revisao, e nao um espaco em branco.
 */
const LITTLE_ENDIAN = true;

/** Tamanho do header em bytes (ADR-20260729-errata-tamanho-do-tile: 40, nao 32). */
export const TILE_HEADER_BYTES = 40;

/** Custo de uma estrela no corpo do tile (ADR-20260729-errata-tamanho-do-tile: 36, nao 34). */
export const TILE_BYTES_PER_STAR = 36;

/**
 * Offsets dos campos do header. Unica declaracao — `encodeTile` e `decodeTile` leem daqui,
 * nunca de literais soltos, para que um deslocamento seja impossivel de introduzir so num
 * dos lados.
 */
const HEADER_OFFSET = {
  magic: 0,
  schemaVersion: 4,
  depth: 6,
  starCount: 8,
  bboxMin: 12,
  bboxMax: 24,
  reserved: 36,
} as const;

/** Tamanho total do tile, em bytes, para `starCount` estrelas: `40 + 36N`. */
export function tileByteLength(starCount: number): number {
  return TILE_HEADER_BYTES + starCount * TILE_BYTES_PER_STAR;
}

/** Offset inicial (em bytes, a partir do inicio do buffer) de cada array do corpo. */
export interface TileArrayOffsets {
  readonly position: number;
  readonly devId: number;
  readonly galaxyId: number;
  readonly colorClass: number;
  readonly brightnessClass: number;
  readonly radius: number;
  readonly metricMass: number;
  readonly metricRecent: number;
  readonly metricImpact: number;
  /** Primeiro byte APOS o corpo — igual a `tileByteLength(starCount)`. */
  readonly end: number;
}

/**
 * Offsets do corpo para um tile de `starCount` estrelas. E a tabela do ADR expressa uma
 * unica vez: `encodeTile`, `decodeTile` e qualquer inspetor de tile (GU-006) chamam esta
 * funcao em vez de recalcular `40 + 12N` na mao.
 */
export function tileArrayOffsets(starCount: number): TileArrayOffsets {
  const n = starCount;
  return {
    position: TILE_HEADER_BYTES,
    devId: TILE_HEADER_BYTES + 12 * n,
    galaxyId: TILE_HEADER_BYTES + 16 * n,
    colorClass: TILE_HEADER_BYTES + 18 * n,
    brightnessClass: TILE_HEADER_BYTES + 19 * n,
    radius: TILE_HEADER_BYTES + 20 * n,
    metricMass: TILE_HEADER_BYTES + 24 * n,
    metricRecent: TILE_HEADER_BYTES + 28 * n,
    metricImpact: TILE_HEADER_BYTES + 32 * n,
    end: TILE_HEADER_BYTES + 36 * n,
  };
}

/** Causa estruturada de uma falha de decode. Usada para distinguir os casos em teste. */
export type TileDecodeErrorCode =
  /** Buffer menor que o header — nem da para ler `magic` sem estourar o `DataView`. */
  | 'BUFFER_TOO_SHORT'
  /** `magic` != `TILE_MAGIC`: o buffer nao e um tile (ou esta com endianness invertida). */
  | 'BAD_MAGIC'
  /** `schemaVersion` != `TILE_SCHEMA_VERSION`: tile de outra versao de layout. */
  | 'SCHEMA_VERSION_MISMATCH'
  /** `byteLength` != `40 + 36N`: buffer truncado no download ou `starCount` corrompido. */
  | 'BUFFER_LENGTH_MISMATCH'
  /** Codigo `u8` fora do intervalo de `COLOR_CLASS`/`BRIGHTNESS_CLASS`. */
  | 'UNKNOWN_CLASS_CODE';

/**
 * Erro nomeado de decode. Tem `name` proprio (nao apenas `Error`) porque o cliente precisa
 * distinguir "tile de outra versao, recarrega o manifest" de "buffer corrompido, tenta de
 * novo" — e `instanceof Error` nao diz qual dos dois aconteceu.
 */
export class TileDecodeError extends Error {
  override readonly name = 'TileDecodeError';

  constructor(
    readonly code: TileDecodeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Causa estruturada de uma falha de encode. */
export type TileEncodeErrorCode =
  | 'UNKNOWN_COLOR_CLASS'
  | 'UNKNOWN_BRIGHTNESS_CLASS'
  | 'NOT_FINITE';

/**
 * Erro nomeado de encode. Existe por um motivo especifico: um nome de classe desconhecido
 * daria `indexOf() === -1`, e `-1` gravado como `u8` vira `255` — um tile sintaticamente
 * valido apontando para uma classe que nao existe. Falhar no build e barato; publicar
 * 255 no lugar de uma classe e o lixo silencioso que o ADR-tiles lista como risco principal.
 */
export class TileEncodeError extends Error {
  override readonly name = 'TileEncodeError';

  constructor(
    readonly code: TileEncodeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Lanca `TileEncodeError` para todo float nao finito. Nomear o campo na mensagem para que
 * o erro aponte a estrela e o eixo — um `NaN` silencioso vira uma estrela invisivel ou uma
 * bbox de culling corrompida sem rastro nenhum (regra inviolavel #6 do CLAUDE.md).
 */
function assertFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) {
    throw new TileEncodeError('NOT_FINITE', `${what} e ${value}, nao finito`);
  }
}

/**
 * Uma estrela como ela viaja no tile.
 *
 * **Por que este tipo diverge de `Star` (`entities.ts`):** `Star` e o modelo de dominio —
 * `galaxyId` e uma string (`"galaxy_js"`, a chave do manifest) e `colorClass` e um literal
 * de string. O tile e um formato binario de largura fixa: `galaxy_id` e `u16` e as classes
 * sao `u8`. Traduzir `"galaxy_js"` -> `41` exige a tabela de galaxias do manifest, que o
 * codec nao conhece e nao deve conhecer — quem faz esse mapeamento e o pipeline
 * (GU-005 em diante), no passo que ja tem o manifest em maos. `Star` tambem carrega
 * `login`, `name`, `avatarUrl` e `metrics.reposCount`/`followers`, que por decisao do
 * ADR-tiles NAO viajam no tile (vao para o shard de detalhe sob demanda).
 *
 * Aceitar `Star[]` aqui obrigaria o codec a inventar a resolucao de galaxia — exatamente a
 * "galaxia adivinhada" proibida pela regra inviolavel #7.
 *
 * As classes entram como o NOME (`'dwarf_blue'`), nao como indice: e `encodeTile` que
 * resolve o indice por `COLOR_CLASS.indexOf(...)` sobre a tupla compartilhada de
 * `constants.ts`. Nenhum enum proprio, nenhum mapa local — a tupla e a unica fonte do
 * encoding `u8` (follow-up sev=ALTO herdado do verify de GU-002).
 */
export interface TileStarInput {
  /** `actor_id` do GH Archive. Nunca `login` — logins sao renomeaveis (CLAUDE.md). */
  readonly devId: number;

  readonly position: Vec3;

  /**
   * Indice `u16` da galaxia no manifest, JA resolvido pelo pipeline. Nao e `Galaxy.id`.
   */
  readonly galaxyId: number;

  readonly colorClass: ColorClass;

  readonly brightnessClass: BrightnessClass;

  /** `starRadius(commitsTotal)` (`classification.ts`). O codec nao recalcula limiar nenhum. */
  readonly radius: number;

  /** `commitsTotal` — commits publicos desde 2011-02-12 (regra inviolavel #7). */
  readonly metricMass: number;

  /** `commits12m`. */
  readonly metricRecent: number;

  /** `starsReceived`. */
  readonly metricImpact: number;
}

/** Entrada de `encodeTile`: os campos de header que o chamador controla + as estrelas. */
export interface TileInput {
  /** Profundidade do no no octree. Gravado como `u16`. */
  readonly depth: number;

  readonly bboxMin: Vec3;

  readonly bboxMax: Vec3;

  /**
   * As estrelas deste tile. `starCount` do header e SEMPRE `stars.length` — nao existe
   * parametro separado, entao header e corpo nao tem como divergir.
   *
   * Um array materializado aqui nao viola a regra de streaming do projeto: o tile e limitado
   * por `octree.tile_capacity` (8192 estrelas, ADR-tiles), entao o pico de memoria e O(tile),
   * nunca O(universo). O laco que percorre 30M devs esta no octree (GU-601), nao aqui.
   */
  readonly stars: readonly TileStarInput[];
}

/** Header decodificado. `magic` nao aparece: se o decode retornou, ele batia com `TILE_MAGIC`. */
export interface TileHeader {
  readonly schemaVersion: number;
  readonly depth: number;
  readonly starCount: number;
  readonly bboxMin: Vec3;
  readonly bboxMax: Vec3;
  /**
   * Campo reservado do header. `encodeTile` grava sempre `0`; `decodeTile` devolve o que
   * estiver la, sem julgar. Um tile futuro que use `reserved` continua decodificavel por
   * este codec — o campo existe justamente para isso.
   */
  readonly reserved: number;
}

/**
 * Resultado de `decodeTile`. Todo array e uma **view sobre o `ArrayBuffer` de entrada**:
 * `tile.position.buffer === buffer` e verdadeiro (identidade, nao igualdade), e nenhum byte
 * foi copiado. E isso que permite passar `position` direto para um
 * `InstancedBufferAttribute` (GU-804) sem laco de conversao.
 *
 * Corolario: mutar qualquer uma destas views muta o buffer original. Elas sao `readonly`
 * como propriedades, mas `TypedArray` nao tem versao imutavel em JS — o contrato de "nao
 * escrever no tile decodificado" e por convencao.
 *
 * As classes ficam como codigo `u8` (nao como string) de proposito: converter 8192 numeros
 * em 8192 strings a cada tile carregado alocaria por estrela, que e exatamente o custo que o
 * formato binario existe para evitar. Use `colorClassFromCode`/`brightnessClassFromCode`
 * pontualmente, na UI, para a estrela selecionada.
 */
export interface DecodedTile {
  readonly header: TileHeader;
  /** `[x0,y0,z0, x1,y1,z1, ...]` — 3 elementos por estrela, `starCount * 3` no total. */
  readonly position: Float32Array;
  readonly devId: Uint32Array;
  readonly galaxyId: Uint16Array;
  /** Indice em `COLOR_CLASS`. Ver `colorClassFromCode`. */
  readonly colorClass: Uint8Array;
  /** Indice em `BRIGHTNESS_CLASS`. Ver `brightnessClassFromCode`. */
  readonly brightnessClass: Uint8Array;
  readonly radius: Float32Array;
  readonly metricMass: Uint32Array;
  readonly metricRecent: Uint32Array;
  readonly metricImpact: Uint32Array;
}

/**
 * Serializa um tile no layout binario acima. O buffer devolvido tem exatamente
 * `40 + 36 * stars.length` bytes.
 *
 * Nao valida faixa numerica: `devId`, `galaxyId`, `depth` e as metricas passam por
 * `DataView.setUintNN`, que trunca segundo `ToUintNN` do JS (um `galaxyId` de 65536 vira 0).
 * Isso e comportamento MEDIDO e testado, nao contrato — quem produz os valores (o pipeline)
 * e quem tem o contexto para decidir se um id fora de faixa e bug de agregacao ou dado
 * corrompido. O codec rejeita dois casos, porque ali a alternativa nao e truncamento, e sim
 * lixo silencioso:
 *
 * 1. Nome de classe desconhecido (`-1` -> `255` seria uma classe inexistente).
 * 2. **Float nao finito** (`NaN`/`Infinity`) em `position`, `radius` ou bbox (GU-602):
 *    `NaN` grava bytes validos que decodificam como `NaN` — uma estrela que some da tela ou
 *    uma bbox que corrompe o frustum culling, sem erro nenhum em lugar nenhum. O octree
 *    (GU-601) ja barra `NaN` na fronteira de dados; este e o segundo gate, no formato.
 */
export function encodeTile(input: TileInput): ArrayBuffer {
  const starCount = input.stars.length;
  const buffer = new ArrayBuffer(tileByteLength(starCount));
  const view = new DataView(buffer);

  // Validacao ANTES de escrever qualquer byte: um tile com estrela NaN nao devia nem existir.
  // Indices literais (0/1/2) e nao um laco: `Vec3` e uma tupla de 3, e indexar tupla com
  // variavel sob `noUncheckedIndexedAccess` devolveria `number | undefined`.
  assertFinite(input.bboxMin[0], 'bboxMin[0]');
  assertFinite(input.bboxMin[1], 'bboxMin[1]');
  assertFinite(input.bboxMin[2], 'bboxMin[2]');
  assertFinite(input.bboxMax[0], 'bboxMax[0]');
  assertFinite(input.bboxMax[1], 'bboxMax[1]');
  assertFinite(input.bboxMax[2], 'bboxMax[2]');
  for (const [i, star] of input.stars.entries()) {
    assertFinite(star.position[0], `estrela ${i} (devId ${star.devId}) position[0]`);
    assertFinite(star.position[1], `estrela ${i} (devId ${star.devId}) position[1]`);
    assertFinite(star.position[2], `estrela ${i} (devId ${star.devId}) position[2]`);
    assertFinite(star.radius, `estrela ${i} (devId ${star.devId}) radius`);
  }

  view.setUint32(HEADER_OFFSET.magic, TILE_MAGIC, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.schemaVersion, TILE_SCHEMA_VERSION, LITTLE_ENDIAN);
  view.setUint16(HEADER_OFFSET.depth, input.depth, LITTLE_ENDIAN);
  view.setUint32(HEADER_OFFSET.starCount, starCount, LITTLE_ENDIAN);

  // Indices literais (0/1/2) e nao um laco: `Vec3` e uma tupla de 3, e indexar tupla com
  // variavel sob `noUncheckedIndexedAccess` devolveria `number | undefined`.
  view.setFloat32(HEADER_OFFSET.bboxMin + 0, input.bboxMin[0], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.bboxMin + 4, input.bboxMin[1], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.bboxMin + 8, input.bboxMin[2], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.bboxMax + 0, input.bboxMax[0], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.bboxMax + 4, input.bboxMax[1], LITTLE_ENDIAN);
  view.setFloat32(HEADER_OFFSET.bboxMax + 8, input.bboxMax[2], LITTLE_ENDIAN);

  view.setUint32(HEADER_OFFSET.reserved, 0, LITTLE_ENDIAN);

  const at = tileArrayOffsets(starCount);

  // `.entries()` em vez de indexar por `i`: sob `noUncheckedIndexedAccess`, `stars[i]` seria
  // `TileStarInput | undefined` e exigiria um guard morto dentro do laco quente.
  for (const [i, star] of input.stars.entries()) {
    const colorCode = COLOR_CLASS.indexOf(star.colorClass);
    if (colorCode < 0) {
      throw new TileEncodeError(
        'UNKNOWN_COLOR_CLASS',
        `estrela ${i} (devId ${star.devId}): colorClass ${JSON.stringify(star.colorClass)} nao esta em COLOR_CLASS [${COLOR_CLASS.join(', ')}]`,
      );
    }

    const brightnessCode = BRIGHTNESS_CLASS.indexOf(star.brightnessClass);
    if (brightnessCode < 0) {
      throw new TileEncodeError(
        'UNKNOWN_BRIGHTNESS_CLASS',
        `estrela ${i} (devId ${star.devId}): brightnessClass ${JSON.stringify(star.brightnessClass)} nao esta em BRIGHTNESS_CLASS [${BRIGHTNESS_CLASS.join(', ')}]`,
      );
    }

    view.setFloat32(at.position + i * 12 + 0, star.position[0], LITTLE_ENDIAN);
    view.setFloat32(at.position + i * 12 + 4, star.position[1], LITTLE_ENDIAN);
    view.setFloat32(at.position + i * 12 + 8, star.position[2], LITTLE_ENDIAN);
    view.setUint32(at.devId + i * 4, star.devId, LITTLE_ENDIAN);
    view.setUint16(at.galaxyId + i * 2, star.galaxyId, LITTLE_ENDIAN);
    // u8 nao leva flag de endianness: um byte nao tem ordem de bytes.
    view.setUint8(at.colorClass + i, colorCode);
    view.setUint8(at.brightnessClass + i, brightnessCode);
    view.setFloat32(at.radius + i * 4, star.radius, LITTLE_ENDIAN);
    view.setUint32(at.metricMass + i * 4, star.metricMass, LITTLE_ENDIAN);
    view.setUint32(at.metricRecent + i * 4, star.metricRecent, LITTLE_ENDIAN);
    view.setUint32(at.metricImpact + i * 4, star.metricImpact, LITTLE_ENDIAN);
  }

  return buffer;
}

/**
 * Le um tile binario. Os `TypedArray`s devolvidos sao views sobre `buffer` — nenhuma copia,
 * nenhum parse.
 *
 * Rejeita com `TileDecodeError` (nomeado, com `code`) quando: o buffer e menor que o header,
 * `magic` nao bate, `schemaVersion` nao bate, ou `byteLength` nao e exatamente `40 + 36N`
 * para o `starCount` declarado. O ultimo caso cobre download truncado — sem essa checagem,
 * o construtor do `TypedArray` lancaria um `RangeError` cru no meio do decode, ou pior, um
 * tile com `starCount` grande demais seria aceito ate o array que estourasse.
 */
export function decodeTile(buffer: ArrayBuffer): DecodedTile {
  if (buffer.byteLength < TILE_HEADER_BYTES) {
    throw new TileDecodeError(
      'BUFFER_TOO_SHORT',
      `buffer tem ${buffer.byteLength} bytes, menor que o header de ${TILE_HEADER_BYTES}`,
    );
  }

  const view = new DataView(buffer);

  const magic = view.getUint32(HEADER_OFFSET.magic, LITTLE_ENDIAN);
  if (magic !== TILE_MAGIC) {
    throw new TileDecodeError(
      'BAD_MAGIC',
      `magic 0x${magic.toString(16).padStart(8, '0')} != 0x${TILE_MAGIC.toString(16)} — buffer nao e um tile`,
    );
  }

  const schemaVersion = view.getUint16(HEADER_OFFSET.schemaVersion, LITTLE_ENDIAN);
  if (schemaVersion !== TILE_SCHEMA_VERSION) {
    throw new TileDecodeError(
      'SCHEMA_VERSION_MISMATCH',
      `schemaVersion ${schemaVersion} != ${TILE_SCHEMA_VERSION} — tile de outra versao de layout, rebuild necessario`,
    );
  }

  const depth = view.getUint16(HEADER_OFFSET.depth, LITTLE_ENDIAN);
  const starCount = view.getUint32(HEADER_OFFSET.starCount, LITTLE_ENDIAN);

  const expectedBytes = tileByteLength(starCount);
  if (buffer.byteLength !== expectedBytes) {
    throw new TileDecodeError(
      'BUFFER_LENGTH_MISMATCH',
      `buffer tem ${buffer.byteLength} bytes, esperado ${expectedBytes} para starCount ${starCount} (40 + 36N) — provavel truncamento`,
    );
  }

  const header: TileHeader = {
    schemaVersion,
    depth,
    starCount,
    bboxMin: [
      view.getFloat32(HEADER_OFFSET.bboxMin + 0, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMin + 4, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMin + 8, LITTLE_ENDIAN),
    ],
    bboxMax: [
      view.getFloat32(HEADER_OFFSET.bboxMax + 0, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMax + 4, LITTLE_ENDIAN),
      view.getFloat32(HEADER_OFFSET.bboxMax + 8, LITTLE_ENDIAN),
    ],
    reserved: view.getUint32(HEADER_OFFSET.reserved, LITTLE_ENDIAN),
  };

  const at = tileArrayOffsets(starCount);

  return {
    header,
    position: new Float32Array(buffer, at.position, starCount * 3),
    devId: new Uint32Array(buffer, at.devId, starCount),
    galaxyId: new Uint16Array(buffer, at.galaxyId, starCount),
    colorClass: new Uint8Array(buffer, at.colorClass, starCount),
    brightnessClass: new Uint8Array(buffer, at.brightnessClass, starCount),
    radius: new Float32Array(buffer, at.radius, starCount),
    metricMass: new Uint32Array(buffer, at.metricMass, starCount),
    metricRecent: new Uint32Array(buffer, at.metricRecent, starCount),
    metricImpact: new Uint32Array(buffer, at.metricImpact, starCount),
  };
}

/**
 * Traduz o codigo `u8` de `DecodedTile.colorClass` para o nome da classe, indexando a MESMA
 * tupla `COLOR_CLASS` que `encodeTile` usou para produzir o codigo. Nao existe tabela
 * inversa neste arquivo: uma segunda tabela e uma segunda fonte de verdade que diverge em
 * silencio na primeira vez que alguem reordenar a tupla.
 *
 * Lanca `TileDecodeError('UNKNOWN_CLASS_CODE')` para codigo fora de faixa — um `u8` que nao
 * corresponde a classe nenhuma e dado corrompido, nao um caso a ser mascarado por um
 * fallback silencioso para `dwarf_blue`.
 */
export function colorClassFromCode(code: number): ColorClass {
  const name = COLOR_CLASS[code];
  if (name === undefined) {
    throw new TileDecodeError(
      'UNKNOWN_CLASS_CODE',
      `colorClass code ${code} fora do intervalo 0..${COLOR_CLASS.length - 1}`,
    );
  }
  return name;
}

/** Contraparte de `colorClassFromCode` para `BRIGHTNESS_CLASS`. Mesma regra: tupla unica. */
export function brightnessClassFromCode(code: number): BrightnessClass {
  const name = BRIGHTNESS_CLASS[code];
  if (name === undefined) {
    throw new TileDecodeError(
      'UNKNOWN_CLASS_CODE',
      `brightnessClass code ${code} fora do intervalo 0..${BRIGHTNESS_CLASS.length - 1}`,
    );
  }
  return name;
}

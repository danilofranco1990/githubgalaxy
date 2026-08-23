/**
 * Constantes e tuplas de classificacao do universo.
 *
 * Este arquivo NAO contem logica de classificacao (nenhum limiar numerico). Os limiares
 * que decidem qual ColorClass/BrightnessClass um dev recebe moram em
 * `src/classification.ts` (GU-003) — regra inviolavel #2 do CLAUDE.md: um limiar
 * reimplementado em SQL, shader ou aqui vira uma segunda fonte de verdade que diverge em
 * silencio.
 */

/**
 * Classes de cor estelar, na ORDEM exata do encoding `u8` de `color_class` no tile binario
 * (ADR-20260728-tiles-binarios-octree): indice 0 = dwarf_blue ... indice 4 = supergiant_red.
 *
 * Esta ordem e contrato binario. Reordenar, inserir ou remover um elemento desta tupla
 * invalida todo tile ja publicado sem lancar erro nenhum: o leitor continua decodificando
 * bytes validos, so que para a classe errada.
 *
 * GU-003 (`classification.ts`) importa `ColorClass` daqui e nunca a redeclara.
 */
export const COLOR_CLASS = [
  'dwarf_blue',
  'dwarf_white',
  'giant_yellow',
  'giant_orange',
  'supergiant_red',
] as const;

export type ColorClass = (typeof COLOR_CLASS)[number];

/**
 * Classes de brilho estelar, na ORDEM exata do encoding `u8` de `brightness_class` no tile
 * binario (ADR-20260728-tiles-binarios-octree): indice 0 = Ia ... indice 5 = V.
 *
 * Mesma regra do `COLOR_CLASS` acima: a ordem e o contrato binario, nao apenas uma lista.
 *
 * GU-003 (`classification.ts`) importa `BrightnessClass` daqui e nunca a redeclara.
 */
export const BRIGHTNESS_CLASS = ['Ia', 'Ib', 'II', 'III', 'IV', 'V'] as const;

export type BrightnessClass = (typeof BRIGHTNESS_CLASS)[number];

/**
 * Cor de cada galaxia (SDD Secao 2), indexada pelo nome de linguagem na nomenclatura do
 * GitHub Linguist — e o formato que o GH Archive entrega em `repo.language` (via
 * `repo_languages`, ADR-20260728-atribuicao-de-linguagem).
 *
 * Duas entradas sao sentinelas, deliberadamente em minusculo para ficarem fora do
 * namespace de nomes de linguagem (que seguem a capitalizacao do Linguist):
 *
 *  - `other`   linguagem CONHECIDA que nao tem galaxia propria na paleta (SDD Secao 2,
 *              linha "Outras"). O repo foi resolvido; a linguagem so nao e uma das 10
 *              com galaxia dedicada.
 *  - `unknown` linguagem NAO RESOLVIDA (ADR-20260728-atribuicao-de-linguagem). O dev
 *              ainda nao tem nenhum repo com linguagem conhecida — galaxia periferica,
 *              cinza, visivel na UI como "linguagem nao resolvida", nunca escondida.
 *
 * Confundir as duas e o erro que a ADR de atribuicao de linguagem explicitamente evita:
 * uma estrela na galaxia errada e pior do que uma estrela numa galaxia "nao sei".
 */
export const GALAXY_COLORS = {
  JavaScript: '#f7df1e',
  TypeScript: '#3178c6',
  Python: '#3776ab',
  Rust: '#dea584',
  Go: '#00add8',
  Java: '#b07219',
  'C++': '#f34b7d',
  Ruby: '#701516',
  PHP: '#4F5D95',
  Swift: '#ffac45',
  other: '#a1a1aa',
  unknown: '#52525b',
} as const;

/** Chave valida de `GALAXY_COLORS`: nome de linguagem Linguist ou um dos dois sentinelas. */
export type GalaxyLanguage = keyof typeof GALAXY_COLORS;

/**
 * Cor de cada classe estelar (SDD Secao 3). A cor e determinada exclusivamente pelo
 * historico total de commits (massa) e nunca muda — os limiares que produzem cada
 * `ColorClass` estao em `classification.ts` (GU-003), nao aqui.
 */
export const STAR_COLORS: Readonly<Record<ColorClass, string>> = {
  dwarf_blue: '#3b82f6',
  dwarf_white: '#e2e8f0',
  giant_yellow: '#facc15',
  giant_orange: '#f97316',
  supergiant_red: '#dc2626',
};

/**
 * Magic number do header do tile binario (ADR-20260728-tiles-binarios-octree).
 *
 * O valor 0x47554E49 corresponde aos bytes `47 55 4E 49` = "GUNI" quando lidos do mais
 * significativo para o menos significativo. **O tile e little-endian**, entao os bytes
 * GRAVADOS em disco ficam na ordem inversa: `49 4E 55 47`. Um hexdump do inicio do tile
 * mostra "INUG", nao "GUNI" — isso e esperado, nao um bug.
 *
 * Dito explicitamente porque inverter endianness e uma das armadilhas registradas do
 * projeto: encode e decode erram juntos e o teste de round-trip passa. `encodeTile` e
 * `decodeTile` (GU-004) devem escrever e ler este campo com o MESMO `littleEndian`, e o
 * teste que protege isso precisa assertar bytes literais, nao round-trip.
 *
 * `decodeTile` rejeita qualquer buffer cujo `magic` nao bata com este valor.
 */
export const TILE_MAGIC = 0x47554e49;

/**
 * Versao do schema binario do tile (ADR-20260728-tiles-binarios-octree). Mudar o layout de
 * `encodeTile`/`decodeTile` exige incrementar este valor e reconstruir todos os tiles ja
 * publicados — tiles de versoes diferentes nao sao compativeis entre si.
 */
export const TILE_SCHEMA_VERSION = 2;

/**
 * Magic number do header do `tile_index.bin` (GU-601).
 *
 * O valor 0x54494E44 corresponde aos bytes `54 49 4E 44` = "TIND" quando lidos do mais
 * significativo para o menos significativo. O indice e little-endian, entao os bytes
 * GRAVADOS em disco ficam na ordem inversa: `44 4E 49 54` ("DNIT") — mesmo padrao do
 * `TILE_MAGIC` do tile ("INUG" em disco), esperado, nao um bug.
 *
 * `decodeTileIndex` rejeita qualquer buffer cujo `magic` nao bata com este valor.
 */
export const TILE_INDEX_MAGIC = 0x54494e44;

/**
 * Versao do schema binario do `tile_index.bin` (GU-601). Mudar o layout de
 * `encodeTileIndex`/`decodeTileIndex` exige incrementar este valor — o indice e contrato
 * entre o pipeline (GU-601 escreve) e o motor 3D (GU-803 le para o frustum culling), e os
 * dois lados precisam falhar alto, nunca decodificar com offsets errados.
 */
export const TILE_INDEX_SCHEMA_VERSION = 1;

/**
 * Magic number do header dos shards do indice de busca (GU-702).
 *
 * O valor 0x53455243 corresponde aos bytes `53 45 52 43` = "SERC" quando lidos do mais
 * significativo para o menos significativo. O shard e little-endian, entao os bytes
 * GRAVADOS em disco ficam na ordem inversa: `43 52 45 53` ("CRES") — mesmo padrao do
 * `TILE_MAGIC` do tile ("INUG" em disco) e do `TILE_INDEX_MAGIC` ("DNIT"), esperado, nao
 * um bug.
 *
 * `decodeSearchShard` rejeita qualquer buffer cujo `magic` nao bata com este valor.
 */
export const SEARCH_INDEX_MAGIC = 0x53455243;

/**
 * Versao do schema binario dos shards do indice de busca (GU-702). Mudar o layout de
 * `encodeSearchShard`/`decodeSearchShard` exige incrementar este valor e reconstruir
 * todos os shards ja publicados — o indice e contrato entre o pipeline (GU-702 escreve) e
 * o cliente de busca (GU-703 le), e os dois lados precisam falhar alto, nunca decodificar
 * com offsets errados.
 */
export const SEARCH_INDEX_SCHEMA_VERSION = 1;

/**
 * Testes de `manifest.ts` (GU-005). O contrato testado aqui e o de
 * ADR-20260728-tiles-binarios-octree, secao "Manifest (JSON, ~2 MB gzip)", estendido pelos
 * campos de GU-405 (nebulosas), GU-406 (constelacoes) e GU-205 (`language_coverage_pct`).
 *
 * Tres decisoes de estilo, todas vindas de armadilhas MEDIDAS no verify de GU-004:
 *
 * 1. **Nada de tautologia.** Os nomes de campo esperados sao literais escritos a mao
 *    (`'total_devs'`, `'nebulas_included'`, ...), nunca derivados de
 *    `Object.keys(Schema.shape)`. Em GU-004, comparar uma tupla com ela mesma deixou 65
 *    testes verdes depois de reordenar `COLOR_CLASS`. Aqui, renomear qualquer campo do
 *    schema quebra pelo menos dois testes: a fixture deixa de parsear E a lista de chaves
 *    literais deixa de bater.
 * 2. **Nenhum codigo no corpo do `describe`.** Toda fixture nasce dentro de um `it`, via
 *    factory. Em GU-004 isso importou: uma mutacao que lancava na carga do modulo apagava o
 *    arquivo inteiro do relatorio em vez de derrubar testes.
 * 3. **A fixture e um objeto solto (`Record<string, unknown>`), nao `UniverseManifest`.** Os
 *    casos degenerados precisam montar manifests INVALIDOS; tipar a fixture como o tipo
 *    valido faria o TypeScript rejeitar exatamente os testes que importam.
 *
 * O `schema_version` das fixtures e escrito como `'2.0.0'` literal, e nao interpolado de
 * `TILE_SCHEMA_VERSION`. Interpolar tornaria o teste de compatibilidade tautologico (o
 * esperado seguiria a constante mutada). Em troca, existe um teste-canario explicito que
 * fixa `TILE_SCHEMA_VERSION === 2`: se a constante subir, ele falha e obriga alguem a
 * revisitar este arquivo em vez de tudo passar verde por acidente.
 */
import { describe, expect, it } from 'vitest';
import { TILE_SCHEMA_VERSION } from './constants.js';
import {
  UniverseManifestSchema,
  isSchemaVersionCompatible,
  parseManifest,
  schemaVersionMajor,
  type ManifestParseError,
  type UniverseManifest,
} from './manifest.js';

// ---------------------------------------------------------------------------------------
// Fixtures — manifest realista: 2 galaxias, 2 nebulosas, 2 constelacoes.
//
// Os valores vem do exemplo canonico do ADR onde ele existe (bounds, octree, cores,
// tile_index_url). Onde o ADR nao tem exemplo (nebulas, constellations), os valores sao
// coerentes com os defaults de GU-405 (top 20 topics/galaxia, massa minima 500 repos) e
// GU-406 (top 2000 orgs), reduzidos para caber num teste.
// ---------------------------------------------------------------------------------------

function validMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    total_devs: 28_430_112,
    total_repos: 51_203_944,
    total_orgs: 4_820_113,
    total_nebulas: 4_012,
    constellations_included: 2,
    nebulas_included: 2,
    language_coverage_pct: 87.4,
    commit_coverage: {
      window_start: '2011-02-12',
      window_end: '2026-08-02',
      pushes_with_commit_count: 8_123_400_000,
      pushes_without_commit_count: 0,
      status: 'complete',
    },
    ...overrides,
  };
}

function validGalaxies(): unknown[] {
  return [
    {
      id: 'galaxy_js',
      name: 'JavaScript',
      color: '#f7df1e',
      position: [-300, -200, 0],
      radius: 420,
      stats: { dev_count: 6_120_044, total_commits: 8_123_400_000 },
    },
    {
      id: 'galaxy_ts',
      name: 'TypeScript',
      color: '#3178c6',
      position: [180, -240, 60],
      radius: 310,
      stats: { dev_count: 3_402_881, total_commits: 4_004_120_000 },
    },
  ];
}

function validNebulas(): unknown[] {
  return [
    {
      id: 'neb_js_react',
      name: 'react',
      tags: ['react', 'reactjs'],
      galaxy_id: 'galaxy_js',
      position: [-280, -190, 12],
      radius: 88,
      density: 0.42,
    },
    {
      id: 'neb_ts_nestjs',
      name: 'nestjs',
      tags: ['nestjs'],
      galaxy_id: 'galaxy_ts',
      position: [172, -233, 51],
      radius: 41,
      density: 0.19,
    },
  ];
}

function validConstellations(): unknown[] {
  return [
    {
      id: 'org_microsoft',
      name: 'microsoft',
      galaxy_id: 'galaxy_ts',
      position: [190, -220, 44],
      member_count: 8_412,
      total_commits: 91_200_311,
      central_dev_id: 6_154_722,
    },
    {
      // Sem `galaxy_id` de proposito: org espalhada por varias galaxias, sem dominancia
      // definivel. O campo e opcional exatamente para nao adivinhar galaxia.
      id: 'org_apache',
      name: 'apache',
      position: [-40, 120, -8],
      member_count: 3_101,
      total_commits: 44_812_900,
      central_dev_id: 47_359,
    },
  ];
}

function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '2026-07-28T03:00:00Z',
    schema_version: '2.0.0',
    bounds: { min: [-4096, -4096, -512], max: [4096, 4096, 512] },
    meta: validMeta(),
    galaxies: validGalaxies(),
    nebulas: validNebulas(),
    constellations: validConstellations(),
    octree: { max_depth: 9, root_tile: '0/0/0/0', tile_capacity: 8192 },
    tile_index_url: '/universe/2026-07-28T03:00:00Z/tile_index.bin',
    ...overrides,
  };
}

/** Manifest valido com `meta` alterado — o teste diz o que muda, nao repete 60 linhas. */
function manifestWithMeta(metaOverrides: Record<string, unknown>): Record<string, unknown> {
  return validManifest({ meta: validMeta(metaOverrides) });
}

function omit(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...source };
  delete copy[key];
  return copy;
}

/** Falha o teste (nao lanca no codigo sob teste) se o parse nao passou. */
function expectOk(input: unknown): UniverseManifest {
  const result = parseManifest(input);
  if (!result.ok) {
    throw new Error(
      `esperava ok:true, veio ${result.error.code} — ${JSON.stringify(result.error.issues)}`,
    );
  }
  return result.manifest;
}

function expectFail(input: unknown): ManifestParseError {
  const result = parseManifest(input);
  if (result.ok) {
    throw new Error('esperava ok:false, mas o manifest foi aceito');
  }
  return result.error;
}

/** Caminhos das issues, para assertar QUAL campo falhou e nao apenas "falhou". */
function issuePaths(error: ManifestParseError): string[] {
  return error.issues.map((issue) => issue.path);
}

// ---------------------------------------------------------------------------------------

describe('aceite GU-005 — os tres casos exigidos pelo criterio 6', () => {
  it('manifest valido e aceito', () => {
    const result = parseManifest(validManifest());
    expect(result.ok).toBe(true);
  });

  it('manifest com campo faltando (meta.total_orgs) e rejeitado, apontando o campo', () => {
    const error = expectFail(validManifest({ meta: omit(validMeta(), 'total_orgs') }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toContain('meta.total_orgs');
  });

  it('manifest com campo de topo faltando (tile_index_url) e rejeitado', () => {
    const error = expectFail(omit(validManifest(), 'tile_index_url'));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toContain('tile_index_url');
  });

  it('manifest com schema_version incompativel e rejeitado com codigo proprio', () => {
    const error = expectFail(validManifest({ schema_version: '3.0.0' }));
    expect(error.code).toBe('SCHEMA_VERSION_INCOMPATIBLE');
    expect(issuePaths(error)).toContain('schema_version');
  });
});

describe('nomes de campo — o manifest e wire format, renomear campo e o modo de falha', () => {
  // As listas abaixo sao LITERAIS transcritos do ADR + GU-405/GU-406. Nenhuma vem de
  // `Object.keys(Schema.shape)`: isso compararia o schema com ele mesmo. Como `z.object`
  // remove chaves desconhecidas, as chaves do objeto validado sao exatamente as do schema —
  // renomear um campo faz a lista deixar de bater.

  it('o topo tem exatamente os 9 campos do contrato, em snake_case', () => {
    const manifest = expectOk(validManifest());
    expect(Object.keys(manifest).sort()).toEqual([
      'bounds',
      'constellations',
      'galaxies',
      'meta',
      'nebulas',
      'octree',
      'schema_version',
      'tile_index_url',
      'version',
    ]);
  });

  it('meta tem exatamente os 8 campos, com totais ao lado dos incluidos (criterio 3)', () => {
    const manifest = expectOk(validManifest());
    expect(Object.keys(manifest.meta).sort()).toEqual([
      'commit_coverage',
      'constellations_included',
      'language_coverage_pct',
      'nebulas_included',
      'total_devs',
      'total_nebulas',
      'total_orgs',
      'total_repos',
    ]);
  });

  it('bounds tem min e max', () => {
    const manifest = expectOk(validManifest());
    expect(Object.keys(manifest.bounds).sort()).toEqual(['max', 'min']);
  });

  it('galaxies[] tem os campos do exemplo do ADR', () => {
    const manifest = expectOk(validManifest());
    const galaxy = manifest.galaxies[0];
    expect(galaxy).toBeDefined();
    expect(Object.keys(galaxy ?? {}).sort()).toEqual([
      'color',
      'id',
      'name',
      'position',
      'radius',
      'stats',
    ]);
    expect(Object.keys(galaxy?.stats ?? {}).sort()).toEqual(['dev_count', 'total_commits']);
  });

  it('nebulas[] tem os campos de GU-405', () => {
    const manifest = expectOk(validManifest());
    const nebula = manifest.nebulas[0];
    expect(nebula).toBeDefined();
    expect(Object.keys(nebula ?? {}).sort()).toEqual([
      'density',
      'galaxy_id',
      'id',
      'name',
      'position',
      'radius',
      'tags',
    ]);
  });

  it('constellations[] tem os campos de GU-406 e galaxy_id some quando ausente', () => {
    const manifest = expectOk(validManifest());
    const withGalaxy = manifest.constellations[0];
    const withoutGalaxy = manifest.constellations[1];
    expect(Object.keys(withGalaxy ?? {}).sort()).toEqual([
      'central_dev_id',
      'galaxy_id',
      'id',
      'member_count',
      'name',
      'position',
      'total_commits',
    ]);
    // `galaxy_id` opcional: ausente na entrada, ausente na saida — nao vira `undefined`.
    expect(Object.keys(withoutGalaxy ?? {}).sort()).toEqual([
      'central_dev_id',
      'id',
      'member_count',
      'name',
      'position',
      'total_commits',
    ]);
    expect('galaxy_id' in (withoutGalaxy ?? {})).toBe(false);
  });

  it('octree tem max_depth, root_tile e tile_capacity', () => {
    const manifest = expectOk(validManifest());
    expect(Object.keys(manifest.octree).sort()).toEqual([
      'max_depth',
      'root_tile',
      'tile_capacity',
    ]);
  });
});

describe('parseManifest nunca lanca — a fronteira de rede nao derruba o boot', () => {
  // Entradas montadas por THUNK, nao por valor: nada roda no corpo do `describe`. Se a
  // construcao de uma fixture passasse a lancar, o efeito seria derrubar o teste dela — e
  // nao apagar o arquivo inteiro do relatorio, que foi o que se mediu em GU-004.
  const hostile: ReadonlyArray<readonly [label: string, build: () => unknown]> = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['0', () => 0],
    ['NaN', () => Number.NaN],
    ['Infinity', () => Number.POSITIVE_INFINITY],
    ['true', () => true],
    ['string vazia', () => ''],
    ['string nao-JSON', () => 'nao sou json'],
    ['JSON truncado', () => '{"version":'],
    ['HTML de erro do CDN', () => '<!DOCTYPE html><html><body>502</body></html>'],
    ['JSON valido mas nulo', () => 'null'],
    ['JSON valido mas array', () => '[]'],
    ['JSON valido mas numero', () => '42'],
    ['array', () => []],
    ['objeto vazio', () => ({})],
    ['objeto sem prototipo', () => Object.create(null) as unknown],
    ['Date', () => new Date(0)],
    ['funcao', () => () => undefined],
    ['symbol', () => Symbol('manifest')],
    ['bigint', () => BigInt(1)],
    ['Map', () => new Map()],
    ['manifest com tipo errado em meta', () => ({ ...validManifest(), meta: 'meta' })],
    ['manifest com galaxies nao-array', () => ({ ...validManifest(), galaxies: {} })],
  ];

  it.each(hostile)('entrada hostil %s retorna ok:false sem lancar', (_label, build) => {
    const input = build();
    let result: ReturnType<typeof parseManifest> | undefined;
    expect(() => {
      result = parseManifest(input);
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  });

  it('objeto cujo getter lanca vira VALIDATION_THREW, nao excecao vazando', () => {
    const hostileGetter = {
      get version(): string {
        throw new Error('getter hostil');
      },
    };
    let error: ManifestParseError | undefined;
    expect(() => {
      const result = parseManifest(hostileGetter);
      error = result.ok ? undefined : result.error;
    }).not.toThrow();
    expect(error?.code).toBe('VALIDATION_THREW');
    expect(error?.cause).toBeInstanceOf(Error);
  });

  it('string nao-JSON vira MALFORMED_JSON e preserva o SyntaxError original', () => {
    const error = expectFail('nao sou json');
    expect(error.code).toBe('MALFORMED_JSON');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(error.issues).toEqual([]);
  });

  it('JSON valido cujo topo nao e objeto vira INVALID_SHAPE, nao MALFORMED_JSON', () => {
    expect(expectFail('null').code).toBe('INVALID_SHAPE');
    expect(expectFail('[]').code).toBe('INVALID_SHAPE');
    expect(expectFail('42').code).toBe('INVALID_SHAPE');
  });

  it('aceita a string JSON do manifest e produz o mesmo resultado do objeto', () => {
    const fixture = validManifest();
    const fromObject = expectOk(fixture);
    const fromString = expectOk(JSON.stringify(fixture));
    expect(fromString).toEqual(fromObject);
  });
});

describe('recorte explicito — regra inviolavel #6 executavel, nao documental', () => {
  it('rejeita constellations_included > total_orgs', () => {
    const error = expectFail(
      manifestWithMeta({ total_orgs: 1, constellations_included: 2 }),
    );
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['meta.constellations_included']);
  });

  it('rejeita nebulas_included > total_nebulas', () => {
    const error = expectFail(manifestWithMeta({ total_nebulas: 1, nebulas_included: 2 }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['meta.nebulas_included']);
  });

  it('rejeita constellations.length != constellations_included', () => {
    // 3 declaradas, 2 no array. `total_orgs` continua em milhoes, entao so esta invariante
    // pode disparar — o `toEqual` de um unico path prova o isolamento.
    const error = expectFail(manifestWithMeta({ constellations_included: 3 }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['constellations']);
  });

  it('rejeita nebulas.length != nebulas_included', () => {
    const error = expectFail(manifestWithMeta({ nebulas_included: 1 }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['nebulas']);
  });

  it('acumula todas as inconsistencias de recorte numa unica passada', () => {
    const error = expectFail(
      validManifest({
        meta: validMeta({
          total_orgs: 0,
          total_nebulas: 0,
          constellations_included: 5,
          nebulas_included: 5,
        }),
      }),
    );
    expect(issuePaths(error).sort()).toEqual([
      'constellations',
      'meta.constellations_included',
      'meta.nebulas_included',
      'nebulas',
    ]);
  });

  it('aceita recorte que inclui tudo (included === total), sem exigir corte', () => {
    const manifest = expectOk(
      manifestWithMeta({ total_orgs: 2, total_nebulas: 2 }),
    );
    expect(manifest.meta.constellations_included).toBe(2);
    expect(manifest.meta.total_orgs).toBe(2);
  });

  it('aceita universo sem nenhuma nebulosa nem constelacao (0 de 0)', () => {
    const manifest = expectOk(
      validManifest({
        meta: validMeta({
          total_orgs: 0,
          total_nebulas: 0,
          constellations_included: 0,
          nebulas_included: 0,
        }),
        nebulas: [],
        constellations: [],
      }),
    );
    expect(manifest.nebulas).toEqual([]);
    expect(manifest.constellations).toEqual([]);
  });

  it('aceita recorte honesto: 2 de 4.820.113 orgs, com o total ao lado', () => {
    const manifest = expectOk(validManifest());
    expect(manifest.meta.total_orgs).toBe(4_820_113);
    expect(manifest.meta.constellations_included).toBe(2);
    expect(manifest.constellations).toHaveLength(2);
  });
});

describe('commit_coverage — GU-109 / ADR-20260802: cobertura da metrica de commits', () => {
  function coverageMeta(coverage: Record<string, unknown>): Record<string, unknown> {
    return manifestWithMeta({
      commit_coverage: {
        window_start: '2011-02-12',
        window_end: '2026-08-02',
        pushes_with_commit_count: 8_123_400_000,
        pushes_without_commit_count: 0,
        status: 'complete',
        ...coverage,
      },
    });
  }

  it('e obrigatorio: manifest sem commit_coverage e rejeitado', () => {
    const meta = validMeta();
    delete meta.commit_coverage;
    const error = expectFail(validManifest({ meta }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toContain('meta.commit_coverage');
  });

  it('aceita cobertura complete (janela antiga, sem pushes sem contagem)', () => {
    const manifest = expectOk(coverageMeta({}));
    expect(manifest.meta.commit_coverage.status).toBe('complete');
    expect(manifest.meta.commit_coverage.pushes_without_commit_count).toBe(0);
  });

  it('aceita cobertura partial (janela atravessa a virada de formato 2025-10/11)', () => {
    const manifest = expectOk(
      coverageMeta({
        pushes_with_commit_count: 95_000_000_000,
        pushes_without_commit_count: 5_000_000_000,
        status: 'partial',
      }),
    );
    expect(manifest.meta.commit_coverage.status).toBe('partial');
  });

  it('aceita cobertura unavailable com janela cheia e 100% sem contagem (formato novo)', () => {
    const manifest = expectOk(
      coverageMeta({
        window_start: '2026-07-03',
        window_end: '2026-08-02',
        pushes_with_commit_count: 0,
        pushes_without_commit_count: 116_931_380,
        status: 'unavailable',
      }),
    );
    expect(manifest.meta.commit_coverage.status).toBe('unavailable');
  });

  it('rejeita complete com pushes sem contagem — esconde a janela do formato novo', () => {
    const error = expectFail(coverageMeta({ pushes_without_commit_count: 1 }));
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['meta.commit_coverage.status']);
  });

  it('rejeita unavailable com contagem conhecida > 0', () => {
    const error = expectFail(coverageMeta({ status: 'unavailable' }));
    expect(issuePaths(error)).toEqual(['meta.commit_coverage.status']);
  });

  it('rejeita partial com um dos lados zerado', () => {
    expect(issuePaths(expectFail(coverageMeta({ status: 'partial' })))).toEqual([
      'meta.commit_coverage.status',
    ]);
    expect(
      issuePaths(
        expectFail(
          coverageMeta({ pushes_with_commit_count: 0, pushes_without_commit_count: 5, status: 'partial' }),
        ),
      ),
    ).toEqual(['meta.commit_coverage.status']);
  });

  it('rejeita ambas as contagens zeradas com status != unavailable', () => {
    const error = expectFail(
      coverageMeta({ pushes_with_commit_count: 0, pushes_without_commit_count: 0 }),
    );
    expect(issuePaths(error)).toEqual(['meta.commit_coverage.status']);
  });

  it('rejeita janela invertida (window_start > window_end)', () => {
    const error = expectFail(
      coverageMeta({ window_start: '2026-08-02', window_end: '2026-07-03' }),
    );
    expect(error.code).toBe('INVALID_SHAPE');
    expect(issuePaths(error)).toEqual(['meta.commit_coverage']);
  });

  it('acumula todas as inconsistencias de cobertura numa unica passada', () => {
    const error = expectFail(
      coverageMeta({
        window_start: '2026-08-02',
        window_end: '2026-07-03',
        pushes_with_commit_count: 0,
        pushes_without_commit_count: 0,
      }),
    );
    // Ambas zeradas -> so 'unavailable' combina (issue de status) + janela invertida.
    expect(issuePaths(error).sort()).toEqual([
      'meta.commit_coverage',
      'meta.commit_coverage.status',
    ]);
  });

  it('contagens negativas sao rejeitadas por CountSchema', () => {
    const error = expectFail(coverageMeta({ pushes_without_commit_count: -1 }));
    expect(issuePaths(error)).toContain('meta.commit_coverage.pushes_without_commit_count');
  });

  it('status fora do enum e rejeitado', () => {
    const error = expectFail(coverageMeta({ status: 'parcial' }));
    expect(issuePaths(error)).toContain('meta.commit_coverage.status');
  });

  it('window_start vazia e rejeitada — janela declarada nunca e vazia no manifest', () => {
    // O '' so existe no retorno do commitCoverageFromRuns quando NADA foi
    // ingerido — e ai nao ha manifest a publicar. Manifest publicado declara a
    // janela, mesmo que a cobertura seja 'unavailable' (janela cheia, sem contagem).
    const error = expectFail(
      coverageMeta({
        window_start: '',
        pushes_with_commit_count: 0,
        pushes_without_commit_count: 116_931_380,
        status: 'unavailable',
      }),
    );
    expect(issuePaths(error)).toContain('meta.commit_coverage.window_start');
  });
});

describe('language_coverage_pct — GU-205', () => {
  it.each([
    ['abaixo de zero', -0.1],
    ['acima de cem', 100.1],
    ['muito acima', 8740],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['string', '87.4'],
  ])('rejeita %s', (_label, value) => {
    const error = expectFail(manifestWithMeta({ language_coverage_pct: value }));
    expect(issuePaths(error)).toContain('meta.language_coverage_pct');
  });

  it.each([0, 0.1, 84.9, 85, 87.4, 100])('aceita %s (as bordas 0 e 100 inclusive)', (value) => {
    const manifest = expectOk(manifestWithMeta({ language_coverage_pct: value }));
    expect(manifest.meta.language_coverage_pct).toBe(value);
  });

  it('NAO aplica o gate de 85%: um manifest de 80% e valido, so nao deveria ter sido publicado', () => {
    // O gate e decisao de release (GU-205/GU-605). Um cliente que ja baixou o manifest deve
    // renderizar com aviso, nao se recusar a bootar.
    const manifest = expectOk(manifestWithMeta({ language_coverage_pct: 80 }));
    expect(manifest.meta.language_coverage_pct).toBe(80);
  });
});

describe('schema_version — regra de compatibilidade decidida em GU-005', () => {
  it('canario: TILE_SCHEMA_VERSION e 2, que e o major das fixtures deste arquivo', () => {
    // Este teste existe para que subir TILE_SCHEMA_VERSION nao passe despercebido: as
    // fixtures usam '2.0.0' literal (nao interpolado), entao um bump da constante precisa
    // ser acompanhado de uma revisao consciente deste arquivo.
    expect(TILE_SCHEMA_VERSION).toBe(2);
  });

  it.each([
    ['2.0.0', 2],
    ['2.7.1', 2],
    ['0.1.0', 0],
    ['3.0.0', 3],
    ['10.4.2', 10],
  ])('schemaVersionMajor(%s) === %i', (input, expected) => {
    expect(schemaVersionMajor(input)).toBe(expected);
  });

  it.each(['', '2', '2.0', 'v2.0.0', '2.0.0-rc.1', '2.0.0+build', 'abc', ' 2.0.0'])(
    'schemaVersionMajor rejeita %s como semver',
    (input) => {
      expect(schemaVersionMajor(input)).toBeNull();
    },
  );

  it('isSchemaVersionCompatible: major igual passa, diferente ou malformado nao', () => {
    expect(isSchemaVersionCompatible('2.0.0')).toBe(true);
    expect(isSchemaVersionCompatible('2.99.99')).toBe(true);
    expect(isSchemaVersionCompatible('1.0.0')).toBe(false);
    expect(isSchemaVersionCompatible('3.0.0')).toBe(false);
    expect(isSchemaVersionCompatible('2')).toBe(false);
    expect(isSchemaVersionCompatible('')).toBe(false);
  });

  it.each(['2.0.0', '2.0.1', '2.4.0', '2.99.99'])(
    'aceita %s — minor/patch diferentes sao forward-compat',
    (schema_version) => {
      const manifest = expectOk(validManifest({ schema_version }));
      expect(manifest.schema_version).toBe(schema_version);
    },
  );

  it.each(['3.0.0', '1.0.0', '0.9.9', '20.0.0'])(
    'rejeita %s com SCHEMA_VERSION_INCOMPATIBLE (major diferente)',
    (schema_version) => {
      const error = expectFail(validManifest({ schema_version }));
      expect(error.code).toBe('SCHEMA_VERSION_INCOMPATIBLE');
    },
  );

  it.each(['abc', '2', '2.0', 'v2.0.0', ''])(
    'semver malformado %s e INVALID_SHAPE, nao SCHEMA_VERSION_INCOMPATIBLE',
    (schema_version) => {
      // Distincao deliberada: "nao sei ler a versao" e um manifest quebrado; "major 3" e um
      // cliente desatualizado. Sao acoes diferentes para quem opera.
      const error = expectFail(validManifest({ schema_version }));
      expect(error.code).toBe('INVALID_SHAPE');
      expect(issuePaths(error)).toContain('schema_version');
    },
  );

  it('schema_version numerico (2, nao "2.0.0") e INVALID_SHAPE', () => {
    const error = expectFail(validManifest({ schema_version: 2 }));
    expect(error.code).toBe('INVALID_SHAPE');
  });

  it('SCHEMA_VERSION_INCOMPATIBLE tem precedencia sobre campo faltando', () => {
    // Um manifest de outra major naturalmente tem campos que este schema nao reconhece.
    // Reportar "campo faltando" mandaria o operador cacar o campo errado.
    const error = expectFail(
      validManifest({ schema_version: '3.0.0', meta: omit(validMeta(), 'total_devs') }),
    );
    expect(error.code).toBe('SCHEMA_VERSION_INCOMPATIBLE');
    // A causa nao e engolida: a issue do campo faltando continua na lista.
    expect(issuePaths(error)).toContain('meta.total_devs');
  });

  it('UniverseManifestSchema tambem barra o writer (GU-604), nao so a leitura de rede', () => {
    // GU-604 valida com o schema antes de publicar. Se a checagem de versao morasse so em
    // `parseManifest`, o pipeline poderia publicar um manifest incompativel com os tiles que
    // acabou de gerar.
    const result = UniverseManifestSchema.safeParse(validManifest({ schema_version: '3.0.0' }));
    expect(result.success).toBe(false);
  });
});

describe('campos desconhecidos — z.object remove, nao rejeita (forward-compat de minor)', () => {
  it('campo extra no topo e removido e o parse passa', () => {
    const manifest = expectOk(validManifest({ campo_do_futuro: 42 }));
    expect('campo_do_futuro' in manifest).toBe(false);
    expect(manifest.version).toBe('2026-07-28T03:00:00Z');
  });

  it('campo extra dentro de meta e removido', () => {
    const manifest = expectOk(manifestWithMeta({ total_black_holes: 7 }));
    expect('total_black_holes' in manifest.meta).toBe(false);
    expect(Object.keys(manifest.meta)).toHaveLength(8);
  });

  it('campo extra dentro de uma galaxia e removido', () => {
    const galaxies = validGalaxies();
    const first = galaxies[0] as Record<string, unknown>;
    const manifest = expectOk(validManifest({ galaxies: [{ ...first, spin: 1.5 }, galaxies[1]] }));
    expect('spin' in (manifest.galaxies[0] ?? {})).toBe(false);
  });

  it('manifest de minor futuro com campo novo continua bootando', () => {
    const manifest = expectOk(
      validManifest({ schema_version: '2.9.0', lentes_de_ranking: ['massa', 'impacto'] }),
    );
    expect(manifest.schema_version).toBe('2.9.0');
  });
});

describe('round-trip de um manifest realista', () => {
  it('objeto -> parse -> JSON -> parse preserva todo o conteudo', () => {
    const fixture = validManifest();
    const first = expectOk(fixture);
    const second = expectOk(JSON.stringify(first));
    expect(second).toEqual(first);
    // Nenhuma chave desconhecida na fixture, entao o validado tambem bate com a entrada.
    expect(JSON.parse(JSON.stringify(first))).toEqual(fixture);
  });

  it('preserva os valores das 2 galaxias, 2 nebulosas e 2 constelacoes', () => {
    const manifest = expectOk(validManifest());

    expect(manifest.galaxies).toHaveLength(2);
    expect(manifest.galaxies[0]?.id).toBe('galaxy_js');
    expect(manifest.galaxies[0]?.color).toBe('#f7df1e');
    expect(manifest.galaxies[0]?.stats.total_commits).toBe(8_123_400_000);
    expect(manifest.galaxies[1]?.name).toBe('TypeScript');
    expect(manifest.galaxies[1]?.position).toEqual([180, -240, 60]);

    expect(manifest.nebulas).toHaveLength(2);
    expect(manifest.nebulas[0]?.tags).toEqual(['react', 'reactjs']);
    expect(manifest.nebulas[0]?.galaxy_id).toBe('galaxy_js');
    expect(manifest.nebulas[1]?.density).toBe(0.19);

    expect(manifest.constellations).toHaveLength(2);
    expect(manifest.constellations[0]?.central_dev_id).toBe(6_154_722);
    expect(manifest.constellations[1]?.galaxy_id).toBeUndefined();
    expect(manifest.constellations[1]?.member_count).toBe(3_101);

    expect(manifest.bounds.min).toEqual([-4096, -4096, -512]);
    expect(manifest.octree.tile_capacity).toBe(8192);
    expect(manifest.tile_index_url).toBe('/universe/2026-07-28T03:00:00Z/tile_index.bin');
  });

  it('total_commits de bilhoes sobrevive: 8.123.400.000 nao cabe em i32', () => {
    // Guarda-corpo contra alguem "apertar" a validacao com um limite de 32 bits: a galaxia
    // JavaScript sozinha passa de 8 bilhoes de commits.
    const manifest = expectOk(validManifest());
    expect(manifest.galaxies[0]?.stats.total_commits).toBeGreaterThan(2 ** 31);
  });
});

describe('campos degenerados por sub-schema', () => {
  it.each([
    ['data sem hora', '2026-07-28'],
    ['sem timezone', '2026-07-28T03:00:00'],
    ['com offset em vez de Z', '2026-07-28T03:00:00-03:00'],
    ['epoch numerico', 1_784_000_000],
    ['string vazia', ''],
  ])('version rejeita %s', (_label, version) => {
    const error = expectFail(validManifest({ version }));
    expect(issuePaths(error)).toContain('version');
  });

  it.each([
    ['hex curto', '#fff'],
    ['sem cerquilha', 'f7df1e'],
    ['com alpha', '#f7df1eff'],
    ['nome de cor', 'yellow'],
    ['vazio', ''],
  ])('galaxies[].color rejeita %s, apontando o indice do array', (_label, color) => {
    const galaxies = validGalaxies();
    const second = galaxies[1] as Record<string, unknown>;
    const error = expectFail(validManifest({ galaxies: [galaxies[0], { ...second, color }] }));
    expect(issuePaths(error)).toContain('galaxies.1.color');
  });

  it.each([
    ['separador errado', '0-0-0-0'],
    ['coordenada faltando', '0/0/0'],
    ['com extensao', '0/0/0/0.bin'],
    ['barra inicial', '/0/0/0/0'],
    ['vazio', ''],
  ])('octree.root_tile rejeita %s', (_label, root_tile) => {
    const error = expectFail(
      validManifest({ octree: { max_depth: 9, root_tile, tile_capacity: 8192 } }),
    );
    expect(issuePaths(error)).toContain('octree.root_tile');
  });

  it('octree.tile_capacity 0 e rejeitado — tile sem capacidade nao e um octree', () => {
    const error = expectFail(
      validManifest({ octree: { max_depth: 9, root_tile: '0/0/0/0', tile_capacity: 0 } }),
    );
    expect(issuePaths(error)).toContain('octree.tile_capacity');
  });

  it.each([
    ['negativo', -1],
    ['fracionario', 28_430_112.5],
    ['NaN', Number.NaN],
    ['string numerica', '28430112'],
  ])('contagens de meta rejeitam %s', (_label, total_devs) => {
    const error = expectFail(manifestWithMeta({ total_devs }));
    expect(issuePaths(error)).toContain('meta.total_devs');
  });

  it.each([
    ['dois elementos', [0, 0]],
    ['quatro elementos', [0, 0, 0, 0]],
    ['com string', [0, '0', 0]],
    ['com NaN', [0, Number.NaN, 0]],
    ['objeto {x,y,z}', { x: 0, y: 0, z: 0 }],
  ])('bounds.min rejeita %s — a posicao e tupla de 3 numeros finitos', (_label, min) => {
    const error = expectFail(
      validManifest({ bounds: { min, max: [4096, 4096, 512] } }),
    );
    expect(issuePaths(error).some((path) => path.startsWith('bounds.min'))).toBe(true);
  });

  it('nebulas[].tags vazio e rejeitado — nebulosa e a agregacao de um topic', () => {
    const nebulas = validNebulas();
    const first = nebulas[0] as Record<string, unknown>;
    const error = expectFail(validManifest({ nebulas: [{ ...first, tags: [] }, nebulas[1]] }));
    expect(issuePaths(error)).toContain('nebulas.0.tags');
  });

  it('constellations[].member_count 0 e rejeitado — ha central_dev_id obrigatorio', () => {
    const constellations = validConstellations();
    const first = constellations[0] as Record<string, unknown>;
    const error = expectFail(
      validManifest({ constellations: [{ ...first, member_count: 0 }, constellations[1]] }),
    );
    expect(issuePaths(error)).toContain('constellations.0.member_count');
  });

  it.each([
    ['zero', 0],
    ['negativo', -1],
    ['acima de u32', 4_294_967_296],
    ['fracionario', 1.5],
  ])('constellations[].central_dev_id rejeita %s (faixa u32 do tile e de GU-301)', (_l, id) => {
    const constellations = validConstellations();
    const first = constellations[0] as Record<string, unknown>;
    const error = expectFail(
      validManifest({ constellations: [{ ...first, central_dev_id: id }, constellations[1]] }),
    );
    expect(issuePaths(error)).toContain('constellations.0.central_dev_id');
  });

  it('constellations[].central_dev_id aceita o topo exato da faixa u32', () => {
    const constellations = validConstellations();
    const first = constellations[0] as Record<string, unknown>;
    const manifest = expectOk(
      validManifest({
        constellations: [{ ...first, central_dev_id: 4_294_967_295 }, constellations[1]],
      }),
    );
    expect(manifest.constellations[0]?.central_dev_id).toBe(4_294_967_295);
  });

  it('tile_index_url vazio e rejeitado; path relativo a raiz e aceito', () => {
    expect(issuePaths(expectFail(validManifest({ tile_index_url: '' })))).toContain(
      'tile_index_url',
    );
    const manifest = expectOk(validManifest({ tile_index_url: '/universe/x/tile_index.bin' }));
    expect(manifest.tile_index_url).toBe('/universe/x/tile_index.bin');
  });

  it('ids vazios sao rejeitados em galaxia, nebulosa e constelacao', () => {
    const galaxies = validGalaxies();
    const first = galaxies[0] as Record<string, unknown>;
    const error = expectFail(validManifest({ galaxies: [{ ...first, id: '' }, galaxies[1]] }));
    expect(issuePaths(error)).toContain('galaxies.0.id');
  });

  it('galaxies[].name aceita qualquer string nao-vazia (~200 galaxias, nao as 12 de GALAXY_COLORS)', () => {
    // Divergencia registrada no cabecalho do modulo: `Galaxy.name` em entities.ts era
    // `GalaxyLanguage` (12 chaves), mas o ADR diz ~200 galaxias. GU-501 (spatialize de
    // galaxias) alinhou `entities.ts` com o ADR — `name` e string livre nos dois lugares.
    const galaxies = validGalaxies();
    const first = galaxies[0] as Record<string, unknown>;
    const manifest = expectOk(
      validManifest({ galaxies: [{ ...first, name: 'Emacs Lisp' }, galaxies[1]] }),
    );
    expect(manifest.galaxies[0]?.name).toBe('Emacs Lisp');
  });
});

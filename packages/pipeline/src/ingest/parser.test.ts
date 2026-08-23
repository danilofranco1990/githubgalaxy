// Testes unitarios do parser de linha do GH Archive (GU-103). Sem rede:
// apenas fixture de string -> ParseEventResult.

import { describe, expect, it } from 'vitest';
import {
  parseEventLine,
  UINT16_MAX,
  type EventRow,
} from './parser.js';

/** Linha do GH Archive com shape realista (campos que o parser nao usa tambem). */
function eventLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: '25247103106',
    type: 'PushEvent',
    actor: {
      id: 35969417,
      login: 'torvalds',
      display_login: 'torvalds',
      gravatar_id: '',
      url: 'https://api.github.com/users/torvalds',
      avatar_url: 'https://avatars.githubusercontent.com/u/35969417?',
    },
    repo: {
      id: 2325298,
      name: 'torvalds/linux',
      url: 'https://api.github.com/repos/torvalds/linux',
    },
    payload: {
      push_id: 20399440158,
      size: 3,
      distinct_size: 2,
      ref: 'refs/heads/master',
      head: 'a',
      before: 'b',
      commits: [
        { sha: 'a', author: { email: 'x@y.z', name: 'a' }, message: 'm', distinct: true, url: 'u' },
        { sha: 'b', author: { email: 'x@y.z', name: 'a' }, message: 'm', distinct: true, url: 'u' },
        { sha: 'c', author: { email: 'x@y.z', name: 'a' }, message: 'm', distinct: false, url: 'u' },
      ],
    },
    public: true,
    created_at: '2024-01-15T10:30:45Z',
    org: { id: 1064, login: 'torvalds', url: 'https://api.github.com/orgs/torvalds' },
    ...overrides,
  });
}

/** Parseia uma linha e falha o teste se nao for um evento valido. */
function expectEvent(line: string): { row: EventRow; clampedDistinctSize: boolean } {
  const result = parseEventLine(line);
  expect(result.kind).toBe('event');
  if (result.kind !== 'event') throw new Error('linha deveria ser evento valido');
  return { row: result.row, clampedDistinctSize: result.clampedDistinctSize };
}

describe('parseEventLine — tipos relevantes', () => {
  it.each([
    'PushEvent',
    'CreateEvent',
    'WatchEvent',
    'ForkEvent',
    'IssuesEvent',
    'PullRequestEvent',
    'MemberEvent',
  ])('aceita %s (os 7 nomes enumerados no ADR/acceptance sao a fonte de verdade)', (type) => {
    const { row } = expectEvent(eventLine({ type }));
    expect(row.event_type).toBe(type);
  });

  it.each(['PullRequestReviewEvent', 'DeleteEvent', 'GollumEvent', 'ReleaseEvent', 'PublicEvent'])(
    'descarta %s como filtered (nao alimenta o universo)',
    (type) => {
      expect(parseEventLine(eventLine({ type }))).toEqual({ kind: 'filtered' });
    },
  );
});

describe('parseEventLine — linhas malformadas', () => {
  it('linha quebrada de JSON -> malformed', () => {
    const result = parseEventLine('{"id": "12", "type": "PushEvent", actor: ');
    expect(result).toEqual({ kind: 'malformed', reason: 'JSON invalido' });
  });

  it('linha vazia -> malformed com reason proprio', () => {
    const result = parseEventLine('   \n');
    expect(result).toEqual({ kind: 'malformed', reason: 'linha vazia' });
  });

  it('JSON valido mas nao objeto -> malformed', () => {
    expect(parseEventLine('"apenas uma string"')).toEqual({
      kind: 'malformed',
      reason: 'linha nao e um objeto JSON',
    });
  });

  it('id nao numerico -> malformed', () => {
    const result = parseEventLine(eventLine({ id: 'abc' }));
    expect(result.kind).toBe('malformed');
    expect(result.kind === 'malformed' && result.reason).toContain('id');
  });

  it('actor ausente -> malformed', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    delete line.actor;
    expect(parseEventLine(JSON.stringify(line)).kind).toBe('malformed');
  });

  it('actor.id nao numerico -> malformed', () => {
    expect(parseEventLine(eventLine({ actor: { id: 'x', login: 'a' } })).kind).toBe('malformed');
  });

  it('repo ausente -> malformed', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    delete line.repo;
    expect(parseEventLine(JSON.stringify(line)).kind).toBe('malformed');
  });

  it('repo.id nao numerico -> malformed', () => {
    expect(parseEventLine(eventLine({ repo: { id: 'x', name: 'a/b' } })).kind).toBe('malformed');
  });

  it('created_at invalido -> malformed', () => {
    expect(parseEventLine(eventLine({ created_at: 'ontem' })).kind).toBe('malformed');
  });

  it('org presente mas com id nao numerico -> malformed', () => {
    expect(parseEventLine(eventLine({ org: { id: 'x', login: 'o' } })).kind).toBe('malformed');
  });
});

describe('parseEventLine — shape e conversoes', () => {
  it('mapeia todos os campos de um PushEvent com org', () => {
    const { row } = expectEvent(eventLine());
    expect(row).toEqual({
      event_id: 25247103106,
      event_type: 'PushEvent',
      actor_id: 35969417,
      actor_login: 'torvalds',
      repo_id: 2325298,
      repo_name: 'torvalds/linux',
      org_id: 1064,
      created_at: '2024-01-15 10:30:45',
      push_distinct_size: 2,
      push_size: 3,
      ref: 'refs/heads/master',
      action: '',
    });
  });

  it('org ausente (evento antigo 2011-2012) -> org_id null, valido', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    delete line.org;
    const { row } = expectEvent(JSON.stringify(line));
    expect(row.org_id).toBeNull();
  });

  it('PushEvent usa payload.distinct_size (nao size, nao commits.length — ADR-gharchive-clickhouse)', () => {
    // Fixture: distinct_size=2, size=3, commits.length=3 — tres valores distintos.
    const { row } = expectEvent(eventLine());
    expect(row.push_distinct_size).toBe(2);
    expect(row.push_size).toBe(3);
    // commits[] trunca em 20: se o parser usasse commits.length, daria 3.
  });

  it('nao-PushEvent tem push_distinct_size e push_size 0', () => {
    const { row } = expectEvent(eventLine({ type: 'WatchEvent', payload: { action: 'started' } }));
    expect(row.push_distinct_size).toBe(0);
    expect(row.push_size).toBe(0);
  });

  it('created_at com Z e com offset +00:00 viram a mesma string UTC', () => {
    expect(expectEvent(eventLine({ created_at: '2024-01-15T10:30:45Z' })).row.created_at).toBe(
      '2024-01-15 10:30:45',
    );
    expect(expectEvent(eventLine({ created_at: '2024-01-15T10:30:45+00:00' })).row.created_at).toBe(
      '2024-01-15 10:30:45',
    );
  });

  it('created_at com offset nao-zero e convertido para UTC', () => {
    expect(expectEvent(eventLine({ created_at: '2024-01-15T12:30:45+02:00' })).row.created_at).toBe(
      '2024-01-15 10:30:45',
    );
  });

  it('ref ausente -> string vazia', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    const payload = line.payload as Record<string, unknown>;
    delete payload.ref;
    const { row } = expectEvent(JSON.stringify(line));
    expect(row.ref).toBe('');
  });

  it('payload ausente (evento antigo) -> push_distinct_size 0 e ref vazia, sem malformed', () => {
    const { row } = expectEvent(eventLine({ payload: null }));
    expect(row.push_distinct_size).toBe(0);
    expect(row.push_size).toBe(0);
    expect(row.ref).toBe('');
  });

  it('id numerico em JSON (nao string) tambem e aceito', () => {
    const { row } = expectEvent(eventLine({ id: 12345 }));
    expect(row.event_id).toBe(12345);
  });
});

describe('parseEventLine — action (GU-701)', () => {
  it('IssuesEvent opened/closed carregam action', () => {
    const opened = expectEvent(
      eventLine({ type: 'IssuesEvent', payload: { action: 'opened', ref: '' } }),
    );
    expect(opened.row.action).toBe('opened');
    const closed = expectEvent(
      eventLine({ type: 'IssuesEvent', payload: { action: 'closed' } }),
    );
    expect(closed.row.action).toBe('closed');
  });

  it('PullRequestEvent merged/reopened carregam action', () => {
    const merged = expectEvent(
      eventLine({ type: 'PullRequestEvent', payload: { action: 'merged' } }),
    );
    expect(merged.row.action).toBe('merged');
    const reopened = expectEvent(
      eventLine({ type: 'PullRequestEvent', payload: { action: 'reopened' } }),
    );
    expect(reopened.row.action).toBe('reopened');
  });

  it('PushEvent com payload.action presente fica com action vazia (so issues/PR carregam)', () => {
    // O payload de PushEvent nao tem action; se um dia tiver, nao pode contar
    // na MV de luas — o filtro da MV e por event_type, mas o parser ja isola.
    const { row } = expectEvent(
      eventLine({ payload: { action: 'started', ref: 'refs/heads/main' } }),
    );
    expect(row.action).toBe('');
  });

  it('IssuesEvent sem payload.action (evento antigo) -> action vazia, sem malformed', () => {
    const { row } = expectEvent(
      eventLine({ type: 'IssuesEvent', payload: { ref: '' } }),
    );
    expect(row.action).toBe('');
  });

  it('payload null -> action vazia', () => {
    const { row } = expectEvent(eventLine({ type: 'IssuesEvent', payload: null }));
    expect(row.action).toBe('');
  });
});

describe('parseEventLine — pushCommitCountKnown (GU-109, ADR-20260802)', () => {
  // Formato novo do GH Archive (>= 2025-11) removeu size/distinct_size/commits[].
  // A metrica de commits fica oficialmente INDISPONIVEL para esses eventos — a
  // flag so marca o parse; o loader conta e o checkpoint/manifest registram.

  it('PushEvent novo sem distinct_size -> false (metrica indisponivel)', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    const payload = line.payload as Record<string, unknown>;
    delete payload.distinct_size;
    delete payload.size;
    delete payload.commits;
    const result = parseEventLine(JSON.stringify(line));
    expect(result.kind).toBe('event');
    if (result.kind !== 'event') throw new Error('deveria ser evento');
    expect(result.pushCommitCountKnown).toBe(false);
    expect(result.row.push_distinct_size).toBe(0);
  });

  it('PushEvent com distinct_size numero -> true (inclui 0 real)', () => {
    const line = JSON.parse(eventLine()) as Record<string, unknown>;
    const payload = line.payload as Record<string, unknown>;
    payload.distinct_size = 0;
    const zero = parseEventLine(JSON.stringify(line));
    expect(zero.kind).toBe('event');
    if (zero.kind !== 'event') throw new Error('deveria ser evento');
    expect(zero.pushCommitCountKnown).toBe(true);
    expect(zero.row.push_distinct_size).toBe(0);
  });

  it('PushEvent com distinct_size positivo -> true', () => {
    const result = parseEventLine(eventLine());
    expect(result.kind).toBe('event');
    if (result.kind !== 'event') throw new Error('deveria ser evento');
    expect(result.pushCommitCountKnown).toBe(true);
    expect(result.row.push_distinct_size).toBe(2);
  });

  it('PushEvent com distinct_size NaN ou string -> false (garbage = desconhecido)', () => {
    const nan = JSON.parse(eventLine()) as Record<string, unknown>;
    ((nan.payload as Record<string, unknown>).distinct_size = Number.NaN);
    const nanResult = parseEventLine(JSON.stringify(nan));
    expect(nanResult.kind).toBe('event');
    if (nanResult.kind !== 'event') throw new Error('deveria ser evento');
    expect(nanResult.pushCommitCountKnown).toBe(false);

    const str = JSON.parse(eventLine()) as Record<string, unknown>;
    ((str.payload as Record<string, unknown>).distinct_size = '5');
    const strResult = parseEventLine(JSON.stringify(str));
    expect(strResult.kind).toBe('event');
    if (strResult.kind !== 'event') throw new Error('deveria ser evento');
    expect(strResult.pushCommitCountKnown).toBe(false);
    expect(strResult.row.push_distinct_size).toBe(0);
  });

  it('nao-PushEvent -> null (nao se aplica)', () => {
    for (const type of ['CreateEvent', 'WatchEvent', 'ForkEvent', 'IssuesEvent', 'PullRequestEvent', 'MemberEvent']) {
      const result = parseEventLine(eventLine({ type }));
      expect(result.kind).toBe('event');
      if (result.kind !== 'event') throw new Error('deveria ser evento');
      expect(result.pushCommitCountKnown).toBeNull();
    }
  });

  it('payload ausente (evento antigo) -> false para PushEvent (metrica desconhecida)', () => {
    const result = parseEventLine(eventLine({ payload: null }));
    expect(result.kind).toBe('event');
    if (result.kind !== 'event') throw new Error('deveria ser evento');
    expect(result.pushCommitCountKnown).toBe(false);
  });
});

describe('parseEventLine — clamp de UInt16', () => {
  it('distinct_size 65536 -> clamp para 65535 e sinaliza clampedDistinctSize', () => {
    const { row, clampedDistinctSize } = expectEvent(
      eventLine({ payload: { size: 70000, distinct_size: 70000, ref: 'refs/heads/main' } }),
    );
    expect(clampedDistinctSize).toBe(true);
    expect(row.push_distinct_size).toBe(UINT16_MAX);
    expect(row.push_size).toBe(UINT16_MAX);
  });

  it('distinct_size exatamente 65535 -> sem clamp, sem sinalizacao', () => {
    const { row, clampedDistinctSize } = expectEvent(
      eventLine({ payload: { size: 65535, distinct_size: 65535, ref: 'refs/heads/main' } }),
    );
    expect(clampedDistinctSize).toBe(false);
    expect(row.push_distinct_size).toBe(UINT16_MAX);
    expect(row.push_size).toBe(UINT16_MAX);
  });

  it('distinct_size ausente -> 0 sem sinalizacao', () => {
    const { row, clampedDistinctSize } = expectEvent(eventLine({ payload: { size: 2 } }));
    expect(clampedDistinctSize).toBe(false);
    expect(row.push_distinct_size).toBe(0);
    expect(row.push_size).toBe(2);
  });
});

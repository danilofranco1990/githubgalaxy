// Parser de uma linha do GH Archive (.json.gz horario).
//
// Cada linha e um evento JSON da API de eventos do GitHub. O universo consome
// apenas os tipos abaixo. Nota: o ADR-gharchive-clickhouse diz "6 tipos" mas a
// tabela dele enumera 7 nomes; os nomes enumerados sao a fonte de verdade (o
// acceptance de GU-103 repete o mesmo: diz "6 tipos" e lista 7 nomes).
//
// Politica de erro:
//  * JSON malformado ou shape invalido (id/actor/repo/created_at) -> 'malformed'
//    com reason. Nunca aborta o arquivo — o loader conta e segue (GU-103).
//  * Evento valido mas de tipo irrelevante -> 'filtered' (contado como corte
//    proposital e registrado no resultado do loader; nada de corte silencioso).
//  * Eventos antigos (2011-2012) podem nao ter org — org_id null e valido.

/** Valor maximo de UInt16 (coluna push_distinct_size / push_size do events_raw). */
export const UINT16_MAX = 65535;

/** Tipos de evento que alimentam o universo (ADR-gharchive-clickhouse). */
export const RELEVANT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'PushEvent',
  'CreateEvent',
  'WatchEvent',
  'ForkEvent',
  'IssuesEvent',
  'PullRequestEvent',
  'MemberEvent',
]);

/** Linha parseada, pronta para INSERT no events_raw (schema de GU-101). */
export interface EventRow {
  event_id: number;
  event_type: string;
  actor_id: number;
  actor_login: string;
  repo_id: number;
  repo_name: string;
  org_id: number | null;
  /** Sempre 'YYYY-MM-DD HH:MM:SS' em UTC (formato DateTime do ClickHouse). */
  created_at: string;
  push_distinct_size: number;
  push_size: number;
  ref: string;
  /**
   * payload.action dos eventos de issues/PR (GU-701): alimenta a MV
   * mv_repo_moons (delta de issues/PRs abertos). So IssuesEvent e
   * PullRequestEvent carregam action; todos os demais tipos ficam com ''.
   * Formato novo do GH Archive (>= 2025-11) carrega o campo; eventos antigos
   * podem nao ter — ausente/garbage vira '' (a MV filtra por action relevante,
   * entao '' nunca conta como aberto/fechado).
   */
  action: string;
}

export type ParseEventResult =
  | {
      kind: 'event';
      row: EventRow;
      clampedDistinctSize: boolean;
      /**
       * A metrica de commits deste evento e conhecida? (GU-109, ADR-20260802)
       *
       * `true` quando PushEvent e `payload.distinct_size` existe e e numero finito
       * (inclui 0 real — um push pode legitimamente ter 0 commits distintos, ex.
       * merge de branch duplicada). `false` quando PushEvent e o campo esta ausente ou
       * nao-numerico — formato novo do GH Archive (>= 2025-11) removeu
       * `size`/`distinct_size`/`commits[]`; a metrica fica oficialmente INDISPONIVEL
       * (nunca inventada — regras 6/7). `null` para nao-PushEvent (nao se aplica).
       *
       * NAO vai para o ClickHouse (EventRow/colunas inalteradas): a flag e so do
       * parse; o loader conta e o checkpoint/manifest registram a cobertura.
       */
      pushCommitCountKnown: boolean | null;
    }
  | { kind: 'malformed'; reason: string }
  | { kind: 'filtered' };

/**
 * Converte uma linha do GH Archive em EventRow.
 *
 * `clampedDistinctSize` sinaliza quando payload.distinct_size excedeu UInt16 e
 * foi cortado em 65535 — o loader acumula essas sinalizacoes no resultado e no
 * log (corte nunca e silencioso). O push_size tambem e cortado em 65535, mas
 * nao sinaliza individualmente: ele e registro auxiliar — o ADR manda usar
 * distinct_size para a metrica de commits, entao o corte de size nao distorce
 * nenhuma metrica downstream.
 */
export function parseEventLine(line: string): ParseEventResult {
  if (line.trim() === '') {
    return { kind: 'malformed', reason: 'linha vazia' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: 'malformed', reason: 'JSON invalido' };
  }
  if (typeof raw !== 'object' || raw === null) {
    return { kind: 'malformed', reason: 'linha nao e um objeto JSON' };
  }
  const event = raw as Record<string, unknown>;

  const eventId = parseNumericId(event.id);
  if (eventId === null) {
    return { kind: 'malformed', reason: 'id ausente ou nao numerico' };
  }

  const eventType = event.type;
  if (typeof eventType !== 'string' || eventType === '') {
    return { kind: 'malformed', reason: 'type ausente ou nao string' };
  }
  if (!RELEVANT_EVENT_TYPES.has(eventType)) {
    return { kind: 'filtered' };
  }

  const actor = event.actor;
  if (typeof actor !== 'object' || actor === null) {
    return { kind: 'malformed', reason: 'actor ausente' };
  }
  const actorId = parseNumericId((actor as Record<string, unknown>).id);
  if (actorId === null) {
    return { kind: 'malformed', reason: 'actor.id ausente ou nao numerico' };
  }
  const actorLogin = (actor as Record<string, unknown>).login;
  if (typeof actorLogin !== 'string') {
    return { kind: 'malformed', reason: 'actor.login ausente ou nao string' };
  }

  const repo = event.repo;
  if (typeof repo !== 'object' || repo === null) {
    return { kind: 'malformed', reason: 'repo ausente' };
  }
  const repoId = parseNumericId((repo as Record<string, unknown>).id);
  if (repoId === null) {
    return { kind: 'malformed', reason: 'repo.id ausente ou nao numerico' };
  }
  const repoName = (repo as Record<string, unknown>).name;
  if (typeof repoName !== 'string' || repoName === '') {
    return { kind: 'malformed', reason: 'repo.name ausente ou vazio' };
  }

  // org e opcional: eventos de 2011-2012 frequentemente nao o trazem.
  // Se presente, o id precisa ser numerico (shape invalido -> malformed).
  let orgId: number | null = null;
  const org = event.org;
  if (org !== undefined && org !== null) {
    if (typeof org !== 'object') {
      return { kind: 'malformed', reason: 'org com shape invalido' };
    }
    const parsedOrgId = parseNumericId((org as Record<string, unknown>).id);
    if (parsedOrgId === null) {
      return { kind: 'malformed', reason: 'org.id ausente ou nao numerico' };
    }
    orgId = parsedOrgId;
  }

  const createdAtRaw = event.created_at;
  if (typeof createdAtRaw !== 'string') {
    return { kind: 'malformed', reason: 'created_at ausente ou nao string' };
  }
  const createdAt = new Date(createdAtRaw);
  if (Number.isNaN(createdAt.getTime())) {
    return { kind: 'malformed', reason: `created_at invalido: ${createdAtRaw}` };
  }

  // Payload pode ser null em eventos antigos; campos ausentes viram 0/''.
  let pushDistinctSize = 0;
  let pushSize = 0;
  let ref = '';
  let action = '';
  let clampedDistinctSize = false;
  // GU-109: conhecida apenas quando PushEvent carrega distinct_size finito.
  // Ausente/garbage = metrica indisponivel (formato novo, ADR-20260802); o
  // loader conta essas ocorrencias para a cobertura no checkpoint/manifest.
  // null = nao-PushEvent (nao se aplica); false = PushEvent sem contagem.
  let pushCommitCountKnown: boolean | null = null;
  const payload = event.payload;
  if (typeof payload === 'object' && payload !== null) {
    const payloadObj = payload as Record<string, unknown>;
    if (typeof payloadObj.ref === 'string') {
      ref = payloadObj.ref;
    }
    // GU-701: apenas IssuesEvent/PullRequestEvent carregam action (o delta de
    // abertos da MV mv_repo_moons depende dela). Demais tipos: '' sempre —
    // um action de outro tipo de evento nunca deve contar na MV.
    if (eventType === 'IssuesEvent' || eventType === 'PullRequestEvent') {
      if (typeof payloadObj.action === 'string') {
        action = payloadObj.action;
      }
    }
    if (eventType === 'PushEvent') {
      // ADR-gharchive-clickhouse: distinct_size e a fonte de commits (size
      // infla merges/branches duplicadas; commits[] trunca em 20).
      const rawDistinctSize = payloadObj.distinct_size;
      pushCommitCountKnown =
        typeof rawDistinctSize === 'number' && Number.isFinite(rawDistinctSize);
      if (typeof rawDistinctSize === 'number' && rawDistinctSize > UINT16_MAX) {
        clampedDistinctSize = true;
      }
      pushDistinctSize = clampUInt16(rawDistinctSize);
      pushSize = clampUInt16(payloadObj.size);
    }
  }
  // PushEvent com payload ausente/null (eventos antigos): distinct_size nao
  // existe -> metrica desconhecida, nunca inventada (regra 7).
  if (eventType === 'PushEvent' && pushCommitCountKnown === null) {
    pushCommitCountKnown = false;
  }

  return {
    kind: 'event',
    row: {
      event_id: eventId,
      event_type: eventType,
      actor_id: actorId,
      actor_login: actorLogin,
      repo_id: repoId,
      repo_name: repoName,
      org_id: orgId,
      created_at: formatUtcDateTime(createdAt),
      push_distinct_size: pushDistinctSize,
      push_size: pushSize,
      ref,
      action,
    },
    clampedDistinctSize,
    pushCommitCountKnown,
  };
}

/** Formata um Date como 'YYYY-MM-DD HH:MM:SS' em UTC (DateTime do ClickHouse). */
export function formatUtcDateTime(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`;
}

/**
 * Interpreta um id do GitHub como number seguro. O GH Archive serializa ids
 * como string numerica ("25247103106"); numeros JSON tambem sao aceitos.
 * Ids atuais (~10-11 digitos) estao muito abaixo de 2^53 — number e seguro.
 */
function parseNumericId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Corta um valor nao-negativo em UInt16. Valores ausentes ou nao numericos
 * viram 0 (shape tolerante: payloads antigos omitem campos); nao-inteiros sao
 * truncados. O retorno do parse sinaliza quando distinct_size foi cortado.
 */
function clampUInt16(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.min(Math.trunc(value), UINT16_MAX);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

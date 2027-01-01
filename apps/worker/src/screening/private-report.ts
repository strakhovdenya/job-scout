import {
  hashIngestionJson,
  prepareRankingDecisionsInputV1,
  rankingDecisionsPins,
  rankingDecisionsResultSchema,
  readRankingDecisionsProjection,
  sourceRankingCampaign,
  sourceRankingCompatibility,
  sourceRankingLimit,
  sourceRankingObservation,
  vacancyContentSchema,
  vacancyObservationSchema,
  type CandidateProfileV1,
  type IngestedVacancy,
  type RankingDecisionsMeterBinding,
  type RankingDecisionsResult,
  type SourceKey,
} from '@job-scout/core';
import { deduplicateByVacancy } from './deduplication.ts';
import type {
  PrivateReportSourceReader,
  PrivateReportSourceView,
  SourceRankingAccess,
  SourceRankingRepository,
} from '@job-scout/firestore';

type Verdict = 'APPLY' | 'MAYBE' | 'SKIP';

interface VacancyVerdict {
  readonly verdict: Verdict;
  readonly reason: string;
}

function modelVerdict(rank: ReportEntry['rank']): VacancyVerdict | undefined {
  if (rank.kind === 'unranked') {
    return undefined;
  }
  const { accepted } = rank;
  if (
    accepted.eligibility === 'conflict' ||
    accepted.technical === 'unrelated' ||
    accepted.reason === 'hard_conflict' ||
    accepted.reason === 'outside_scope'
  ) {
    return {
      verdict: 'SKIP',
      reason: reasonLabels[accepted.reason] ?? accepted.reason,
    };
  }
  if (
    accepted.technical === 'direct' &&
    accepted.eligibility === 'no_conflict' &&
    accepted.reason !== 'experience_gap'
  ) {
    return {
      verdict: 'APPLY',
      reason: reasonLabels[accepted.reason] ?? accepted.reason,
    };
  }
  return {
    verdict: 'MAYBE',
    reason: reasonLabels[accepted.reason] ?? accepted.reason,
  };
}

export interface ReportEntry {
  readonly vacancy: IngestedVacancy;
  readonly display: 'permitted' | 'held' | 'unavailable';
  readonly rank:
    | {
        readonly kind: 'new' | 'reused';
        readonly accepted: RankingDecisionsResult;
        readonly selectedExcerpt: string | null;
      }
    | {
        readonly kind: 'unranked';
        readonly reason: 'not_ranked' | 'stale_rank' | 'invalidated_rank';
      };
  readonly confirmedProfileFacts: readonly string[];
}

export type ReportView =
  | {
      readonly kind: 'complete';
      readonly generation: string;
      readonly entries: readonly ReportEntry[];
      readonly scope: string;
      readonly omitted: number;
    }
  | { readonly kind: 'unverified' | 'incomplete' };

export type ReportProjection =
  | {
      readonly kind: 'complete';
      readonly generation: string;
      readonly markdown: string;
      readonly byteLength: number;
    }
  | { readonly kind: 'unverified' | 'incomplete' };

function formatSourceScopeLabel(
  entries: readonly { readonly vacancy: IngestedVacancy }[],
): string {
  const sources = new Set(entries.map((e) => e.vacancy.identity.source));
  if (sources.has('himalayas') && sources.has('jobicy')) {
    return 'Jobicy + Himalayas';
  }
  if (sources.has('himalayas')) {
    return 'Himalayas';
  }
  return 'Jobicy';
}

export function admittedReportSize(
  view: Extract<PrivateReportSourceView, { kind: 'complete' }>,
  input: { profile: CandidateProfileV1; runId: string; createdAtMs: number },
) {
  const entries: ReportEntry[] = view.candidates.map(
    ({ vacancy, display }) => ({
      vacancy,
      display,
      rank: { kind: 'unranked', reason: 'not_ranked' },
      confirmedProfileFacts: [],
    }),
  );
  const sourceLabel = formatSourceScopeLabel(entries);
  const unranked = projectPrivateReport({
    ...input,
    view: {
      kind: 'complete',
      generation: view.generation,
      scope: `Private ${sourceLabel} test. Ranking is advisory and formally unqualified.`,
      entries,
      omitted: 0,
    },
  });
  if (unranked.kind !== 'complete') {
    return Infinity;
  }
  let reserved = unranked.byteLength;
  for (const { display, vacancy } of entries) {
    if (display === 'permitted') {
      // The selected excerpt is a substring of the projected description.
      // Reserve its full text, two literal fences, labels and profile facts.
      const descriptionBytes = Buffer.byteLength(
        vacancy.content.description.text ?? '',
      );
      reserved +=
        3 * descriptionBytes +
        1024 +
        input.profile.work.authorization.length * 64;
    }
  }
  return reserved;
}

const reasonLabels: Record<string, string> = {
  direct_alignment: 'Model suggests direct alignment at a supported tier',
  adjacent_transfer: 'Model suggests adjacent fit through transferable skills',
  experience_gap: 'Model flags unconfirmed technology or experience tier',
  eligibility_unknown: 'Model flags an unresolved eligibility condition',
  hard_conflict: 'Model flags a possible conflict for review',
  outside_scope: 'Model suggests the duties may be outside the target scope',
  other: 'Other observation or insufficient evidence',
};
const technicalLabels: Record<string, string> = {
  direct: 'Model observed direct relevance',
  transfer: 'Model observed potentially transferable skills',
  unrelated: 'Model suggests the work may be unrelated',
  uncertain: 'Model observed insufficient evidence to assess relevance',
};
const eligibilityLabels: Record<string, string> = {
  conflict: 'Model flags a possible conflict for review',
  no_conflict: 'Model observed no explicit conflict',
  uncertain: 'Model observed unresolved eligibility',
};
const unrankedLabels = {
  not_ranked: 'Not ranked',
  stale_rank: 'Stale rank',
  invalidated_rank: 'Invalidated rank',
};

function literal(value: string) {
  const clean = Array.from(value.replaceAll(/\r\n?/gu, '\n'), (character) => {
    if (
      character !== '\n' &&
      character !== '\t' &&
      /[\p{Cc}\p{Bidi_Control}]/u.test(character)
    ) {
      return '';
    }
    return character;
  }).join('');
  const length = Math.max(
    3,
    ...Array.from(clean.matchAll(/~+/gu), ([run]) => run.length + 1),
  );
  const fence = '~'.repeat(length);
  return `\n\n${fence}\n${clean}\n${fence}`;
}

function field(label: string, value: string | null, absent = 'Unknown') {
  return `**${label}:**${value === null ? ' ' + absent : literal(value)}`;
}

function anchor(vacancy: IngestedVacancy) {
  return (
    'vacancy-' +
    hashIngestionJson([vacancy.identity.source, vacancy.identity.recordId])
  );
}

function escapeCell(value: string | null | undefined, fallback = '—') {
  const raw = Array.from(
    (value ?? '').replaceAll(/\r?\n+/gu, ' '),
    (character) => {
      if (character !== '\t' && /[\p{Cc}\p{Bidi_Control}]/u.test(character)) {
        return '';
      }
      return character;
    },
  )
    .join('')
    .replaceAll(/https?:\/\//giu, '')
    .replaceAll(/[<>[\]()!|]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  if (!raw) {
    return fallback;
  }
  return raw.slice(0, 120);
}

function isNewInRun(entry: ReportEntry): boolean {
  return entry.rank.kind === 'new';
}

function seenLabel(entry: ReportEntry): string {
  if (isNewInRun(entry)) {
    return 'NEW';
  }
  const firstSeen = entry.vacancy.firstSeenAt;
  return firstSeen.length >= 10 ? firstSeen.slice(0, 10) : 'Seen';
}

function entryMarkdown(
  entry: ReportEntry,
  verdict?: VacancyVerdict,
  alsoSeen?: readonly SourceKey[],
) {
  const { vacancy, rank, confirmedProfileFacts } = entry;
  const { content, origin, identity } = vacancy;
  const {
    application,
    description,
    requiredLanguages,
    contractualEligibility,
    workLocation,
  } = content;
  const sourceUrl =
    vacancyObservationSchema.shape.origin.shape.listingUrl.safeParse(
      origin.listingUrl,
    );
  const applicationUrl =
    vacancyContentSchema.shape.application.shape.destination.safeParse(
      application.destination,
    );
  const destination = applicationUrl.success ? applicationUrl.data : null;
  const sameDestination =
    destination !== null && destination.url === sourceUrl.data;
  const applicationLabel =
    destination?.kind === 'aggregator'
      ? 'Application destination (aggregator)'
      : 'Application destination';
  let geography = null;
  if (workLocation.kind === 'countries') {
    geography = workLocation.values.join(', ');
  } else if (workLocation.kind === 'wording') {
    geography = workLocation.text;
  } else if (workLocation.kind === 'worldwide') {
    geography = 'Worldwide';
  }
  const language =
    requiredLanguages.kind === 'stated' ? requiredLanguages : null;
  const eligibility =
    contractualEligibility.kind === 'stated' ? contractualEligibility : null;
  const headingTitle = escapeCell(content.title, 'Untitled vacancy');
  const headingCompany = escapeCell(content.employerName, 'Unknown company');
  const newSuffix = isNewInRun(entry) ? ' [NEW]' : '';
  const badge = verdict ? `[${verdict.verdict}] ` : '';
  const technicalDetails = [
    field('Stored reference', identity.recordId),
    field(
      'Attribution destination',
      vacancyObservationSchema.shape.origin.shape.attributionUrl.safeParse(
        origin.attributionUrl,
      ).data ?? null,
    ),
    field('Stated geographic scope', geography),
    '**Work arrangement:** Unknown as a separate normalized field. See supplied location and description.',
    field('Contractual eligibility', eligibility?.text ?? null),
    '#### Source provenance',
    field('Policy revision', origin.policyRevision),
    field('Source run reference', origin.runId),
    `**Stored revision:** ${vacancy.revision}`,
    field('Source observation (UTC)', vacancy.observedAt),
    field('Source publication (UTC)', vacancy.publishedAt),
    field('Source update (UTC)', vacancy.sourceUpdatedAt),
    field('Language source field', language?.field ?? null),
    field('Eligibility source field', eligibility?.field ?? null),
    `**Description coverage:** ${description.coverage}`,
    '#### Confirmed profile facts',
    field(
      'Applicable facts',
      confirmedProfileFacts.join('\n') || null,
      'Not supplied',
    ),
  ].join('\n\n');
  const parts = [
    `<a id="${anchor(vacancy)}"></a>`,
    `### ${badge}${headingTitle} — ${headingCompany}${newSuffix}`,
    field('Title', content.title),
    field('Employer', content.employerName),
    field('Source', origin.sourceName),
    alsoSeen && alsoSeen.length > 0
      ? field('Also seen on', alsoSeen.join(', '))
      : '',
    field(
      'Source listing',
      sourceUrl.success ? sourceUrl.data : null,
      'Not supplied',
    ),
    field(
      applicationLabel,
      sameDestination ? null : (destination?.url ?? null),
      sameDestination ? 'Same as the supplied source listing' : 'Not supplied',
    ),
    field(
      'General contact email',
      vacancyContentSchema.shape.application.shape.generalContactEmail.safeParse(
        application.generalContactEmail,
      ).data ?? null,
      'Not supplied',
    ),
    field(
      'Application email',
      vacancyContentSchema.shape.application.shape.applicationEmail.safeParse(
        application.applicationEmail,
      ).data ?? null,
      'Not supplied',
    ),
    field('Location', content.locationText, 'Not supplied'),
    field(
      'Employment type',
      content.employmentTypes?.length
        ? content.employmentTypes.join(', ')
        : null,
      'Not supplied',
    ),
    field('Language requirements', language?.text ?? null),
  ];
  if (rank.kind === 'unranked') {
    parts.push(
      `**Ranking status:** ${unrankedLabels[rank.reason]}`,
      verdict ? `**Verdict:** ${verdict.verdict} (${verdict.reason})` : '',
    );
  } else {
    const { accepted } = rank;
    parts.push(
      `**Review priority:** ${accepted.priority.toFixed(1)} (${rank.kind === 'new' ? 'Newly ranked' : 'Reused'})`,
      verdict ? `**Verdict:** ${verdict.verdict} (${verdict.reason})` : '',
      '#### Advisory observations',
      `**Technical relevance:** ${technicalLabels[accepted.technical] ?? 'Unknown'}`,
      `**Eligibility:** ${eligibilityLabels[accepted.eligibility] ?? 'Unknown'}`,
      `**Reason:** ${reasonLabels[accepted.reason] ?? 'Unknown'}`,
      field(
        'Model-selected source excerpt',
        rank.selectedExcerpt,
        'Insufficient evidence',
      ),
    );
  }
  parts.push(
    `<details><summary>Description</summary>\n\n${field('Description', description.text, 'Missing')}\n\n</details>`,
    `<details><summary>Technical metadata (Stored reference, Source provenance, Policy revision)</summary>\n\n${technicalDetails}\n\n</details>`,
    '[Back to summary](#run-summary)',
  );
  return parts.filter(Boolean).join('\n\n');
}

function compareText(left: string, right: string) {
  if (left < right) {
    return -1;
  }
  return Number(left > right);
}

function summaryTable(
  rows: readonly { entry: ReportEntry; verdict: VacancyVerdict }[],
) {
  if (rows.length === 0) {
    return 'No vacancies in `APPLY` or `MAYBE`.';
  }
  const header = [
    '| # | Status | Seen | Score | Source | Title | Company | Location | Model Note / Excerpt | Link |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const lines = rows.map(({ entry, verdict }, index) => {
    const { content, origin } = entry.vacancy;
    const seen = seenLabel(entry);
    const score =
      entry.rank.kind === 'unranked'
        ? '—'
        : entry.rank.accepted.priority.toFixed(1);
    const source = escapeCell(origin.sourceName, entry.vacancy.identity.source);
    const title = escapeCell(content.title, 'Untitled');
    const company = escapeCell(content.employerName, 'Unknown');
    const location = escapeCell(content.locationText, 'Unknown');
    const excerpt =
      entry.rank.kind !== 'unranked' && entry.rank.selectedExcerpt
        ? entry.rank.selectedExcerpt
        : verdict.reason;
    const note = escapeCell(excerpt);
    return `| ${index + 1} | ${verdict.verdict} | ${seen} | ${score} | ${source} | ${title} | ${company} | ${location} | ${note} | [Card](#${anchor(entry.vacancy)}) |`;
  });
  return [...header, ...lines].join('\n');
}

function skipSection(
  rows: readonly { entry: ReportEntry; verdict: VacancyVerdict }[],
  alsoSeenOn: ReadonlyMap<string, readonly SourceKey[]>,
) {
  if (rows.length === 0) {
    return '<a id="skipped-vacancies"></a>\n\n## SKIP (0)\n\nNo skipped vacancies.';
  }
  const header = [
    '| # | Score | Source | Title | Company | Location | Reason | Link |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const lines = rows.map(({ entry, verdict }, index) => {
    const { content, origin } = entry.vacancy;
    const score =
      entry.rank.kind === 'unranked'
        ? '—'
        : entry.rank.accepted.priority.toFixed(1);
    const source = escapeCell(origin.sourceName, entry.vacancy.identity.source);
    const title = escapeCell(content.title, 'Untitled');
    const company = escapeCell(content.employerName, 'Unknown');
    const location = escapeCell(content.locationText, 'Unknown');
    const reason = escapeCell(verdict.reason);
    return `| ${index + 1} | ${score} | ${source} | ${title} | ${company} | ${location} | ${reason} | [Card](#${anchor(entry.vacancy)}) |`;
  });
  return [
    '<a id="skipped-vacancies"></a>',
    `<details><summary>SKIP (${rows.length}) — click to expand</summary>`,
    [...header, ...lines].join('\n'),
    ...rows.map(({ entry, verdict }) =>
      entryMarkdown(
        entry,
        verdict,
        alsoSeenOn.get(entry.vacancy.identity.recordId),
      ),
    ),
    '</details>',
  ].join('\n\n');
}

function section(
  title: string,
  id: string,
  rows: readonly { entry: ReportEntry; verdict?: VacancyVerdict }[],
  alsoSeenOn: ReadonlyMap<string, readonly SourceKey[]>,
) {
  const links = rows.map(({ entry, verdict }) => {
    const prefix = verdict ? `${verdict.verdict} — ` : '';
    return `- [${prefix}${escapeCell(entry.vacancy.content.title, 'Untitled')} (${escapeCell(entry.vacancy.content.employerName, 'Unknown')})](#${anchor(entry.vacancy)})`;
  });
  return [
    `<a id="${id}"></a>`,
    `## ${title}`,
    links.join('\n') || 'No vacancies in this section.',
    ...rows.map(({ entry, verdict }) =>
      entryMarkdown(
        entry,
        verdict,
        alsoSeenOn.get(entry.vacancy.identity.recordId),
      ),
    ),
  ].join('\n\n');
}

export function projectPrivateReport(input: {
  readonly view: ReportView;
  readonly runId: string;
  readonly createdAtMs: number;
}): ReportProjection {
  const { view, createdAtMs, runId } = input;
  if (view.kind !== 'complete') {
    return { kind: view.kind };
  }
  if (
    view.entries.length > sourceRankingLimit ||
    !Number.isSafeInteger(view.omitted) ||
    view.omitted < 0 ||
    !Number.isSafeInteger(createdAtMs) ||
    !Number.isFinite(new Date(createdAtMs).getTime())
  ) {
    return { kind: 'incomplete' };
  }
  const unique = new Map<string, ReportEntry>();
  for (const entry of view.entries) {
    const id = anchor(entry.vacancy);
    const previous = unique.get(id);
    if (previous && hashIngestionJson(previous) !== hashIngestionJson(entry)) {
      return { kind: 'unverified' };
    }
    unique.set(id, entry);
  }
  const deduplicated = deduplicateByVacancy([...unique.values()], {
    isPreferred(candidate, existing) {
      const candidateRanked = candidate.rank.kind !== 'unranked';
      const existingRanked = existing.rank.kind !== 'unranked';
      if (candidateRanked !== existingRanked) {
        return candidateRanked;
      }
      const candidatePrio =
        candidate.rank.kind === 'unranked'
          ? -1
          : candidate.rank.accepted.priority;
      const existingPrio =
        existing.rank.kind === 'unranked'
          ? -1
          : existing.rank.accepted.priority;
      if (candidatePrio !== existingPrio) {
        return candidatePrio > existingPrio;
      }
      return (
        (candidate.vacancy.content.description.text?.length ?? 0) >
        (existing.vacancy.content.description.text?.length ?? 0)
      );
    },
  });
  const sourceCounts = {
    jobicy: 0,
    himalayas: 0,
    greenhouse: 0,
    ashby: 0,
    lever: 0,
  };
  const ranked: ReportEntry[] = [];
  const unranked: ReportEntry[] = [];
  let held = 0;
  let unavailable = 0;
  for (const entry of deduplicated.items) {
    sourceCounts[entry.vacancy.identity.source] += 1;
    if (entry.display === 'held') {
      held++;
    } else if (entry.display === 'unavailable') {
      unavailable++;
    } else if (entry.rank.kind === 'unranked') {
      unranked.push(entry);
    } else if (
      rankingDecisionsResultSchema.safeParse(entry.rank.accepted).success
    ) {
      ranked.push(entry);
    } else {
      unranked.push({
        ...entry,
        rank: { kind: 'unranked', reason: 'invalidated_rank' },
      });
    }
  }
  const byIdentity = (left: ReportEntry, right: ReportEntry) =>
    compareText(left.vacancy.identity.source, right.vacancy.identity.source) ||
    compareText(
      left.vacancy.identity.recordId,
      right.vacancy.identity.recordId,
    );
  const priority = ({ rank }: ReportEntry) =>
    rank.kind === 'unranked' ? 0 : rank.accepted.priority;
  ranked.sort(
    (left, right) =>
      priority(right) - priority(left) || byIdentity(left, right),
  );
  unranked.sort(byIdentity);
  const classifiedRanked = ranked.map((entry) => ({
    entry,
    verdict: modelVerdict(entry.rank) ?? {
      verdict: 'MAYBE' as const,
      reason: 'Unranked',
    },
  }));
  const unrankedRows = unranked.map((entry) => ({ entry }));
  const applyRows = classifiedRanked.filter(
    ({ verdict }) => verdict.verdict === 'APPLY',
  );
  const maybeRows = classifiedRanked.filter(
    ({ verdict }) => verdict.verdict === 'MAYBE',
  );
  const skipRows = classifiedRanked.filter(
    ({ verdict }) => verdict.verdict === 'SKIP',
  );
  const summaryRows = classifiedRanked.filter(
    ({ verdict }) => verdict.verdict !== 'SKIP',
  );
  const newInRunCount =
    ranked.filter((entry) => isNewInRun(entry)).length +
    unranked.filter((entry) => entry.vacancy.firstRunId === runId).length;
  const previouslySeenCount = ranked.length + unranked.length - newInRunCount;
  const markdown = [
    '# Private vacancy report',
    '<a id="run-summary"></a>',
    '## Итоги прогона',
    `**APPLY: ${applyRows.length} | MAYBE: ${maybeRows.length} | SKIP: ${skipRows.length} | Unranked: ${unranked.length}**`,
    `**Sources:** Jobicy: ${sourceCounts.jobicy} | Himalayas: ${sourceCounts.himalayas} | Deduplicated: ${deduplicated.removedCount}`,
    `**Freshness:** New in this run: ${newInRunCount} | Previously seen: ${previouslySeenCount}`,
    `**Created (UTC):** ${new Date(createdAtMs).toISOString()}`,
    field('Run ID', runId),
    field('Coverage scope', view.scope),
    `- Ranked: ${ranked.length}\n- Unranked: ${unranked.length}\n- Held: ${held}\n- Unavailable: ${unavailable}\n- Omitted: ${view.omitted}`,
    summaryTable(summaryRows),
    '[APPLY & MAYBE](#ranked-vacancies) · [Unranked vacancies](#unranked-vacancies) · [SKIP](#skipped-vacancies)',
    section(
      'APPLY & MAYBE vacancies',
      'ranked-vacancies',
      summaryRows,
      deduplicated.alsoSeenOn,
    ),
    section(
      'Unranked vacancies',
      'unranked-vacancies',
      unrankedRows,
      deduplicated.alsoSeenOn,
    ),
    skipSection(skipRows, deduplicated.alsoSeenOn),
    '',
  ].join('\n\n');
  return {
    kind: 'complete',
    generation: view.generation,
    markdown,
    byteLength: Buffer.byteLength(markdown),
  };
}

export async function projectPrivateReportFromSource(
  input: SourceRankingAccess & {
    readonly limit: number;
    readonly profile: CandidateProfileV1;
    readonly runId: string;
    readonly createdAtMs: number;
    readonly meterBinding?: RankingDecisionsMeterBinding;
    readonly sessionCommands?: readonly string[];
    readonly advisory?: boolean;
    readonly useInventoryHint?: boolean;
  },
  source: PrivateReportSourceReader &
    Pick<SourceRankingRepository, 'readCurrentRank'>,
): Promise<ReportProjection> {
  const view = await source.readPrivateReportView(input);
  if (view.kind !== 'complete') {
    return { kind: view.kind };
  }
  const entries: ReportEntry[] = [];
  let reads = input.remaining.reads - (3 + 3 * input.limit);
  for (const {
    vacancy,
    display,
    authority,
    hadAcceptedRank,
  } of view.candidates) {
    let rank: ReportEntry['rank'] = {
      kind: 'unranked',
      reason: hadAcceptedRank ? 'invalidated_rank' : 'not_ranked',
    };
    const confirmedProfileFacts: string[] = [];
    if (display === 'permitted' && authority) {
      const { workLocation } = vacancy.content;
      if (workLocation.kind === 'countries') {
        for (const { country, state } of input.profile.work.authorization) {
          if (state === 'authorized' && workLocation.values.includes(country)) {
            confirmedProfileFacts.push(
              'Confirmed work authorization in ' + country,
            );
          }
        }
      }
      if (input.useInventoryHint && !hadAcceptedRank) {
        entries.push({ vacancy, display, rank, confirmedProfileFacts });
        continue;
      }
      const projected = prepareRankingDecisionsInputV1(input.profile, {
        datasetId: authority.member.datasetId,
        caseId: vacancy.identity.recordId,
        campaignId: sourceRankingCampaign,
        revision: vacancy.revision,
        observation: sourceRankingObservation(vacancy),
      });
      if (projected.kind === 'ok') {
        if (reads < 11) {
          return { kind: 'incomplete' };
        }
        reads -= 11;
        const current = await source.readCurrentRank({
          member: authority.member,
          deadlineMs: input.deadlineMs,
          remaining: { reads: 11, writes: 0, deletes: 0 },
        });
        if (current?.generating.accepted) {
          const { generating, request } = current;
          const { accepted } = current.generating;
          const { projectionVersion: _projectionVersion, ...basis } =
            projected.value.identity;
          const { providerProjectId, model, endpoint } =
            input.meterBinding ?? request;
          const expected = {
            ...basis,
            ...rankingDecisionsPins,
            providerProjectId,
            model,
            endpoint,
          };
          if (
            hashIngestionJson(current.applicability) !==
              hashIngestionJson(authority.member) ||
            sourceRankingCompatibility(generating.identity) !==
              sourceRankingCompatibility(expected)
          ) {
            rank = { kind: 'unranked', reason: 'stale_rank' };
          } else {
            let selectedExcerpt = null;
            if ('span' in accepted.excerpt) {
              const [index, start, end] = accepted.excerpt.span;
              const segments = readRankingDecisionsProjection(
                generating.rankingInputText,
                generating.spanMap,
              );
              selectedExcerpt =
                segments?.[index]?.text.slice(start, end) ?? null;
            }
            const attempt = generating.attempts.find(
              ({ ordinal }) =>
                generating.participations[ordinal - 1]?.disposition ===
                'accepted',
            );
            rank = {
              kind:
                attempt &&
                input.sessionCommands?.includes(attempt.logicalCommandId)
                  ? 'new'
                  : 'reused',
              accepted,
              selectedExcerpt,
            };
          }
        }
      } else {
        rank = { kind: 'unranked', reason: 'invalidated_rank' };
      }
    }
    entries.push({ vacancy, display, rank, confirmedProfileFacts });
  }
  const sourceLabel = formatSourceScopeLabel(entries);
  return projectPrivateReport({
    ...input,
    view: {
      kind: 'complete',
      generation: view.generation,
      entries,
      scope: input.advisory
        ? `Private ${sourceLabel} test. Ranking is advisory and formally unqualified.`
        : `Durable admitted ${sourceLabel} fixture view`,
      omitted: 0,
    },
  });
}

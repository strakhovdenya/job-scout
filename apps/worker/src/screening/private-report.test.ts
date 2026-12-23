import { rankingDecisionsResultSchema } from '@job-scout/core';
import { expect, it } from 'vitest';
import { projectPrivateReport, type ReportEntry } from './private-report.ts';
import {
  accepted,
  reportEntry,
  reportVacancy,
  withReportFacts,
} from './test-fixtures/private-report/records.ts';
import {
  epoch,
  observedAt,
  runId,
} from './test-fixtures/source-ranking/records.ts';

function render(entries: readonly ReportEntry[], omitted = 0) {
  const projection = projectPrivateReport({
    view: {
      kind: 'complete',
      generation: 'report-fixture-generation',
      entries,
      scope: 'Synthetic durable view',
      omitted,
    },
    runId,
    createdAtMs: epoch,
  });
  if (projection.kind !== 'complete') {
    throw new Error('Expected the verified view to produce a complete report');
  }
  expect(projection.byteLength).toBe(
    Buffer.byteLength(projection.markdown, 'utf8'),
  );
  return projection.markdown;
}

function anchors(markdown: string) {
  return [...markdown.matchAll(/\bid=["']([a-z0-9_-]+)["']/gu)].map(
    (match) => match[1],
  );
}

function internalTargets(markdown: string) {
  return [...markdown.matchAll(/\]\(#([a-z0-9_-]+)\)/gu)].map(
    (match) => match[1],
  );
}

it('renders the complete ordered admitted view with stable navigation', () => {
  const better = reportEntry(reportVacancy('81001', 'Higher raw priority'), {
    kind: 'new',
    accepted: accepted(3.501),
    selectedExcerpt: null,
  });
  const roundedTie = reportEntry(
    reportVacancy('81002', 'Lower raw priority', 'himalayas'),
    { kind: 'reused', accepted: accepted(3.5), selectedExcerpt: null },
  );
  const sourceTie = reportEntry(reportVacancy('81003', 'Exact priority tie'), {
    kind: 'new',
    accepted: accepted(3.5),
    selectedExcerpt: null,
  });
  const storedIdTie = reportEntry(reportVacancy('81012', 'Stored ID tie'), {
    kind: 'new',
    accepted: accepted(3.5),
    selectedExcerpt: null,
  });
  const low = reportEntry(reportVacancy('81004', 'Low priority résumé'), {
    kind: 'new',
    accepted: accepted(0.1),
    selectedExcerpt: null,
  });
  const stale = reportEntry(reportVacancy('81005', 'Synthetic data analyst'), {
    kind: 'unranked',
    reason: 'stale_rank',
  });
  const invalidated = reportEntry(
    reportVacancy('81006', 'Synthetic systems analyst'),
    { kind: 'unranked', reason: 'invalidated_rank' },
  );
  const missing = reportEntry(
    reportVacancy('81007', 'Pending analysis', 'himalayas'),
  );
  const held = {
    ...reportEntry(reportVacancy('81008', 'HELD_SENTINEL')),
    display: 'held',
  } satisfies ReportEntry;
  const unavailable = {
    ...reportEntry(reportVacancy('81009', 'UNAVAILABLE_SENTINEL')),
    display: 'unavailable',
  } satisfies ReportEntry;
  const input = [
    invalidated,
    unavailable,
    sourceTie,
    better,
    stale,
    roundedTie,
    low,
    storedIdTie,
    held,
    missing,
    better,
  ];
  const markdown = render(input, 3);

  expect(markdown).toContain(observedAt);
  expect(markdown).toContain(runId);
  expect(markdown).toContain('Synthetic durable view');
  for (const [label, count] of [
    ['ranked', 5],
    ['unranked', 3],
    ['held', 1],
    ['unavailable', 1],
    ['omitted', 3],
  ] as const) {
    expect(markdown).toMatch(
      new RegExp('\\b' + label + '\\b[^\\n0-9]*' + String(count) + '\\b', 'iu'),
    );
  }

  const unrankedJobicy = [stale, invalidated].sort((a, b) =>
    a.vacancy.identity.recordId < b.vacancy.identity.recordId ? -1 : 1,
  );
  const rankedJobicyTie = [sourceTie, storedIdTie].sort((a, b) =>
    a.vacancy.identity.recordId < b.vacancy.identity.recordId ? -1 : 1,
  );
  const ordered = [
    better,
    roundedTie,
    ...rankedJobicyTie,
    low,
    missing,
    ...unrankedJobicy,
  ];
  const bodyOrder = ordered.map(({ vacancy }) => {
    const { recordId } = vacancy.identity;
    expect(markdown).toContain(recordId);
    return markdown.lastIndexOf(recordId);
  });
  expect(bodyOrder).toEqual(bodyOrder.toSorted((a, b) => a - b));
  expect(markdown.match(/\b70\.0\b/gu)).toHaveLength(8);
  expect(markdown).toMatch(/\b2\.0\b/u);
  for (const wording of [
    /\bnew(?:ly)?\b/iu,
    /\breused\b/iu,
    /\bstale\b/iu,
    /\binvalidated\b/iu,
    /\bnot ranked\b/iu,
  ]) {
    expect(markdown).toMatch(wording);
  }
  for (const entry of [held, unavailable]) {
    expect(markdown).not.toContain(entry.vacancy.content.title);
    expect(markdown).not.toContain(entry.vacancy.identity.recordId);
  }
  const ids = anchors(markdown);
  expect(ids).toHaveLength(12);
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(internalTargets(markdown))).toEqual(new Set(ids));
  expect(markdown).toMatch(/\[APPLY & MAYBE\]\(#/u);
  expect(markdown).toMatch(/\[Unranked vacancies\]\(#/u);
  expect(markdown).toMatch(/\[SKIP\]\(#/u);
  const retitled = {
    ...better,
    vacancy: withReportFacts({
      ...better.vacancy,
      content: { ...better.vacancy.content, title: 'Edited title' },
    }),
  };
  expect(
    anchors(
      render(
        [retitled, ...input.filter((item) => item !== better)].toReversed(),
        3,
      ),
    ),
  ).toEqual(ids);
});

it('keeps complete source facts and advisory observations separate at every rank', () => {
  const text =
    'Maintain the synthetic queue. Weekend residence in Poland is required. Fluent Polish is preferred.';
  const location = 'Warsaw, Poland (remote)';
  const example = reportVacancy('81010', 'Synthetic data engineer');
  const vacancy = withReportFacts({
    ...example,
    content: {
      ...example.content,
      employerName: 'Synthetic Queue Company',
      description: {
        coverage: 'full_as_supplied',
        format: 'html',
        original: '<div data-fixture="raw-only">' + text + '</div>',
        text,
      },
      workLocation: { kind: 'countries', values: ['PL'] },
      locationText: location,
      employmentTypes: ['Full-time'],
      requiredLanguages: {
        kind: 'stated',
        text: 'Fluent Polish preferred',
        field: 'requirements',
      },
      contractualEligibility: { kind: 'unknown' },
      application: {
        destination: {
          url: 'https://apply.example.invalid/jobs/81010',
          kind: 'aggregator',
        },
        generalContactEmail: 'info@example.invalid',
        applicationEmail: 'apply@example.invalid',
      },
    },
  });
  const profileFact = 'Confirmed work authorization in Poland';
  const ranked = {
    ...reportEntry(vacancy, {
      kind: 'new',
      accepted: {
        ...accepted(3),
        excerpt: { choice: 'sentence_1', span: [1, 0, 29] },
      },
      selectedExcerpt: 'Maintain the synthetic queue.',
    }),
    confirmedProfileFacts: [profileFact],
  };

  for (const entry of [ranked, reportEntry(vacancy)]) {
    const markdown = render([entry]);
    for (const fact of [
      vacancy.identity.recordId,
      vacancy.content.title,
      vacancy.content.employerName,
      'Jobicy',
      'https://listing.example.invalid/vacancies/81010',
      location,
      'Full-time',
      'Fluent Polish preferred',
      text,
    ]) {
      expect(markdown).toContain(fact);
    }
    expect(markdown).toMatch(/full[ _-]as[ _-]supplied/iu);
    expect(markdown).toMatch(/(?:provenance|policy revision)/iu);
    expect(markdown).toMatch(
      /aggregator[\s\S]{0,100}https:\/\/apply\.example\.invalid\/jobs\/81010/iu,
    );
    expect(markdown).toMatch(
      /general(?: contact)? email[\s\S]{0,50}info@example\.invalid/iu,
    );
    expect(markdown).toMatch(
      /application email[\s\S]{0,50}apply@example\.invalid/iu,
    );
    expect(markdown).toMatch(/eligibility[^\n]*[\s\S]{0,25}unknown/iu);
    if (entry.rank.kind === 'unranked') {
      expect(markdown).not.toMatch(
        /(?:model-selected|advisory observations|\b2\.0\b)/iu,
      );
    } else {
      expect(markdown).toMatch(
        /confirmed profile[\s\S]*Confirmed work authorization in Poland/iu,
      );
      const advisoryAt = markdown.search(/advisory observations/iu);
      expect(advisoryAt).toBeGreaterThan(-1);
      const descriptionAt = markdown.indexOf(
        '<details><summary>Description</summary>',
      );
      expect(descriptionAt).toBeGreaterThan(advisoryAt);
      const advisory = markdown.slice(advisoryAt, descriptionAt);
      expect(advisory).toMatch(/technical relevance/iu);
      expect(advisory).toMatch(/eligibility/iu);
      expect(advisory).toMatch(/unresolved eligibility/iu);
      expect(advisory).toMatch(/reason/iu);
      expect(advisory).toMatch(
        /model-selected[\s\S]*Maintain the synthetic queue\./iu,
      );
      expect(advisory).not.toContain('Weekend residence');
    }
    expect(markdown).not.toContain('data-fixture="raw-only"');
  }

  const missing = withReportFacts({
    ...example,
    origin: { ...example.origin, listingUrl: null },
    content: {
      ...example.content,
      description: {
        coverage: 'missing',
        format: null,
        original: null,
        text: null,
      },
      locationText: null,
      employmentTypes: null,
      requiredLanguages: { kind: 'unknown' },
      application: {
        destination: null,
        applicationEmail: null,
        generalContactEmail: null,
      },
    },
  });
  const missingMarkdown = render([
    reportEntry(missing, {
      kind: 'reused',
      accepted: accepted(4),
      selectedExcerpt: null,
    }),
  ]);
  for (const label of [
    'description',
    'location',
    'employment',
    'language',
    'source',
    'application',
  ]) {
    expect(missingMarkdown).toMatch(
      new RegExp(
        label + '[^\\n]{0,35}[:* ]+[\\s]{0,8}(?:unknown|missing|not supplied)',
        'iu',
      ),
    );
  }
  expect(missingMarkdown).toMatch(/insufficient evidence/iu);
  expect(
    render([
      reportEntry(
        withReportFacts({
          ...vacancy,
          content: {
            ...vacancy.content,
            description: {
              coverage: 'excerpt_only',
              format: 'text',
              original: text,
              text,
            },
          },
        }),
      ),
    ]),
  ).toMatch(/excerpt[ _-]only/iu);
});

it('renders untrusted content as inert copyable data', () => {
  const payload =
    '[jump](https://jump.example.invalid) ![image](https://image.example.invalid) <img src=https://raw.example.invalid> <https://auto.example.invalid> ` `` ~~~ ```';
  const hostile =
    'start\n' + payload + '\n```\n~~~\n[end]: https://ref.example.invalid\nend';
  const controls = '\u0007\u001b\u202e\u2066';
  const example = reportVacancy('81011', 'Hostile vacancy');
  const listingUrl =
    'https://listing.example.invalid/81011?x=)&y=![entry](https://image.example.invalid)';
  const applicationUrl =
    'https://apply.example.invalid/81011?x=)&y=[jump](https://jump.example.invalid)';
  const vacancy = withReportFacts({
    ...example,
    origin: {
      ...example.origin,
      sourceName: 'Origin ' + payload + controls,
      listingUrl,
    },
    content: {
      ...example.content,
      title: 'Vacancy ' + payload + controls,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: hostile + controls,
        text: hostile,
      },
      application: {
        ...example.content.application,
        destination: {
          kind: 'employer_ats',
          url: applicationUrl,
        },
      },
    },
  });
  const markdown = render([
    {
      ...reportEntry(vacancy, {
        kind: 'new',
        accepted: {
          ...accepted(3),
          excerpt: { choice: 'sentence_1', span: [1, 0, hostile.length] },
        },
        selectedExcerpt: hostile + controls,
      }),
      confirmedProfileFacts: ['Profile ' + hostile + controls],
    },
  ]);

  for (const control of controls) {
    expect(markdown).not.toContain(control);
  }
  // Inspect the template outside literal Markdown fences, including hostile
  // fence-closing lines. The captured opener controls the legal closing length.
  const literals: string[] = [];
  const active = markdown
    .replace(
      /^ {0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^ {0,3}\1[ \t]*$/gmu,
      (_block, _fence: string, literal: string) => {
        literals.push(literal);
        return '';
      },
    )
    .replace(
      /(`+)([^\n]*?)\1/gu,
      (_span, _delimiter: string, literal: string) => {
        literals.push(literal);
        return '';
      },
    );
  for (const sample of [
    'Vacancy ' + payload,
    'Origin ' + payload,
    'Profile ' + hostile,
    hostile,
    listingUrl,
    applicationUrl,
  ]) {
    expect(
      literals.some((literal) => literal.includes(sample)),
      sample,
    ).toBe(true);
  }
  expect(literals.join('\n').split(hostile)).toHaveLength(4);
  expect(active).not.toMatch(
    /https?:\/\/|!\[|\]\((?!#)|^ {0,3}\[[^\]]+\]:|<(?!\/?(?:a|details|summary)(?:\s|>))/imu,
  );
  expect(new Set(internalTargets(active))).toEqual(new Set(anchors(active)));
});

it('orders APPLY and MAYBE vacancies by descending score with verdict badges', () => {
  const rankWith = (
    priority: number,
    technical: 'direct' | 'transfer' | 'unrelated' | 'uncertain',
    eligibility: 'conflict' | 'no_conflict' | 'uncertain',
    reason:
      | 'direct_alignment'
      | 'adjacent_transfer'
      | 'eligibility_unknown'
      | 'hard_conflict',
  ) =>
    rankingDecisionsResultSchema.parse({
      id: 'p1',
      rawScore: priority / 20,
      priority,
      technical,
      eligibility,
      reason,
      excerpt: { choice: 'insufficient' },
    });

  const maybeTop = reportEntry(reportVacancy('82001', 'Maybe top role'), {
    kind: 'new',
    accepted: rankWith(78.0, 'direct', 'uncertain', 'eligibility_unknown'),
    selectedExcerpt: null,
  });
  const maybeSecond = reportEntry(reportVacancy('82002', 'Maybe second role'), {
    kind: 'new',
    accepted: rankWith(72.8, 'transfer', 'no_conflict', 'adjacent_transfer'),
    selectedExcerpt: null,
  });
  const applyThird = reportEntry(reportVacancy('82003', 'Apply third role'), {
    kind: 'new',
    accepted: rankWith(63.4, 'direct', 'no_conflict', 'direct_alignment'),
    selectedExcerpt: null,
  });
  const applyFourth = reportEntry(reportVacancy('82004', 'Apply fourth role'), {
    kind: 'new',
    accepted: rankWith(53.5, 'direct', 'no_conflict', 'direct_alignment'),
    selectedExcerpt: null,
  });
  const skipped = reportEntry(reportVacancy('82005', 'Skipped high score'), {
    kind: 'new',
    accepted: rankWith(88.0, 'unrelated', 'conflict', 'hard_conflict'),
    selectedExcerpt: null,
  });
  const unranked = reportEntry(reportVacancy('82006', 'Unranked role'));

  const markdown = render([
    applyFourth,
    skipped,
    maybeSecond,
    unranked,
    applyThird,
    maybeTop,
  ]);

  expect(markdown).toContain('**APPLY: 2 | MAYBE: 2 | SKIP: 1 | Unranked: 1**');

  const sectionStart = markdown.indexOf('## APPLY & MAYBE vacancies');
  const unrankedStart = markdown.indexOf('## Unranked vacancies');
  const skipStart = markdown.indexOf('<a id="skipped-vacancies"></a>');
  expect(sectionStart).toBeGreaterThan(-1);
  expect(unrankedStart).toBeGreaterThan(sectionStart);
  expect(skipStart).toBeGreaterThan(unrankedStart);

  const summaryBlock = markdown.slice(0, sectionStart);
  const summaryRows = summaryBlock
    .split('\n')
    .filter((line) => /^\|\s*\d+\s*\|/u.test(line));
  expect(summaryRows).toHaveLength(4);
  const expectedOrder = [
    { status: 'MAYBE', score: '78.0', title: 'Maybe top role' },
    { status: 'MAYBE', score: '72.8', title: 'Maybe second role' },
    { status: 'APPLY', score: '63.4', title: 'Apply third role' },
    { status: 'APPLY', score: '53.5', title: 'Apply fourth role' },
  ];
  for (const [index, expected] of expectedOrder.entries()) {
    expect(summaryRows[index]).toMatch(
      new RegExp(
        `^\\|\\s*${String(index + 1)}\\s*\\|\\s*${expected.status}\\s*\\|\\s*[^|]+\\s*\\|\\s*${expected.score}\\s*\\|\\s*Jobicy\\s*\\|\\s*${expected.title}\\s*\\|`,
        'u',
      ),
    );
  }
  expect(summaryBlock).not.toContain('Skipped high score');
  expect(summaryBlock).not.toContain('Unranked role');

  const detailSection = markdown.slice(sectionStart, unrankedStart);
  const headingPositions = expectedOrder.map(({ status, title }) => {
    const marker = `### [${status}] ${title}`;
    const position = detailSection.indexOf(marker);
    expect(position, marker).toBeGreaterThan(-1);
    return position;
  });
  expect(headingPositions).toEqual(headingPositions.toSorted((a, b) => a - b));
  const navPositions = expectedOrder.map(({ status, title }) => {
    const marker = `- [${status} — ${title}`;
    const position = detailSection.indexOf(marker);
    expect(position, marker).toBeGreaterThan(-1);
    return position;
  });
  expect(navPositions).toEqual(navPositions.toSorted((a, b) => a - b));
  expect(detailSection).not.toContain('Skipped high score');
  expect(detailSection).not.toContain('Unranked role');

  const skipSectionText = markdown.slice(skipStart);
  expect(skipSectionText).toContain('SKIP (1)');
  expect(skipSectionText).toContain('Skipped high score');

  const unrankedSectionText = markdown.slice(unrankedStart, skipStart);
  expect(unrankedSectionText).toContain('Unranked role');

  const ids = anchors(markdown);
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(internalTargets(markdown))).toEqual(new Set(ids));
});

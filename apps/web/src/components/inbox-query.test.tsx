import type { InboxSnapshot, InboxVacancyItem } from '@job-scout/core';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  applyInboxFiltersAndSort,
  buildInboxSearchParams,
  collectInboxSources,
  parseInboxSearchParams,
  resolveNextSelectionAfterDecision,
  type InboxFilterState,
} from '@/components/inbox-query';
import { JobInbox } from '@/components/job-inbox';
import { theme } from '@/theme';

function renderWithTheme(element: ReactElement): string {
  return renderToStaticMarkup(
    <ThemeProvider theme={theme}>{element}</ThemeProvider>,
  );
}

const DEFAULT_FILTERS: InboxFilterState = {
  verdict: 'all',
  decision: 'all',
  remote: 'all',
  source: 'all',
  searchQuery: '',
  sort: 'recommended',
};

const ITEM_A: InboxVacancyItem = {
  recordId: 'a'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'jobicy',
  sourceName: 'Jobicy',
  title: 'Senior TypeScript Engineer',
  employerName: 'Nordic Cloud GmbH',
  employerLocation: 'Berlin, Germany',
  remoteFromGermany: 'allowed',
  statedLanguages: 'English fluent',
  employmentTypes: ['Full-time'],
  seniority: ['Senior'],
  publishedAt: '2026-12-20T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/a',
  descriptionText: 'Build Next.js and Node.js applications.',
  verdict: 'worth_exploring',
  decision: 'new',
  technicalFit: 'direct',
  eligibilityAssessment: 'no_conflict',
  reasonCode: 'direct_alignment',
  modelInterpretation: 'Direct alignment with Germany remote eligibility.',
  blockers: [],
  uncertainties: ['Salary range is not stated.'],
  sourceQuotes: ['Remote from Germany allowed.'],
  rankedAtMs: 1_766_916_200_000,
};

const ITEM_B: InboxVacancyItem = {
  recordId: 'b'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'himalayas',
  sourceName: 'Himalayas',
  title: 'Platform Engineer',
  employerName: 'Acme Systems',
  employerLocation: 'Europe',
  remoteFromGermany: 'unknown',
  statedLanguages: null,
  employmentTypes: ['Full-time'],
  seniority: [],
  publishedAt: '2026-12-30T09:00:00.000Z',
  observedAt: '2026-12-30T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/b',
  descriptionText: 'Maintain cloud infrastructure and Terraform.',
  verdict: 'maybe',
  decision: 'new',
  technicalFit: 'transfer',
  eligibilityAssessment: 'uncertain',
  reasonCode: 'eligibility_unknown',
  modelInterpretation: 'Transferable backend skills.',
  blockers: ['Timezone overlap unconfirmed.'],
  uncertainties: [],
  sourceQuotes: [],
  rankedAtMs: 1_766_916_100_000,
};

const ITEM_C: InboxVacancyItem = {
  recordId: 'c'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'jobicy',
  sourceName: 'Jobicy',
  title: 'US Staff Engineer',
  employerName: 'Pacific Corp',
  employerLocation: 'Austin, US',
  remoteFromGermany: 'not_allowed',
  statedLanguages: 'English',
  employmentTypes: ['Full-time'],
  seniority: ['Staff'],
  publishedAt: '2026-12-25T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/c',
  descriptionText: 'US residency required.',
  verdict: 'skip',
  decision: 'saved',
  technicalFit: 'direct',
  eligibilityAssessment: 'conflict',
  reasonCode: 'hard_conflict',
  modelInterpretation: 'US-only conflict.',
  blockers: ['US residency required.'],
  uncertainties: [],
  sourceQuotes: ['US residency required.'],
  rankedAtMs: 1_766_916_000_000,
};

describe('inbox-query helpers', () => {
  it('parses and serializes valid URL parameters while ignoring invalid ones', () => {
    const parsed = parseInboxSearchParams({
      decision: 'saved',
      verdict: 'worth_exploring',
      remote: 'allowed',
      source: 'Jobicy',
      q: 'typescript',
      sort: 'newest',
      selected: ITEM_A.recordId,
    });
    expect(parsed).toEqual({
      decision: 'saved',
      verdict: 'worth_exploring',
      remote: 'allowed',
      source: 'Jobicy',
      searchQuery: 'typescript',
      sort: 'newest',
      selectedRecordId: ITEM_A.recordId,
    });

    expect(
      parseInboxSearchParams({
        decision: 'invalid',
        verdict: 'percentage',
        remote: 'mars',
        sort: 'random',
        q: '   ',
        source: '',
        selected: '',
      }),
    ).toEqual({
      decision: undefined,
      verdict: undefined,
      remote: undefined,
      source: undefined,
      searchQuery: undefined,
      sort: undefined,
      selectedRecordId: undefined,
    });

    const query = buildInboxSearchParams(
      {
        decision: 'new',
        verdict: 'maybe',
        remote: 'unknown',
        source: 'Himalayas',
        searchQuery: '  terraform  ',
        sort: 'newest',
      },
      ITEM_B.recordId,
    );
    expect(query).toBe(
      `decision=new&verdict=maybe&remote=unknown&source=Himalayas&q=terraform&sort=newest&selected=${ITEM_B.recordId}`,
    );

    expect(buildInboxSearchParams(DEFAULT_FILTERS, null)).toBe('');
  });

  it('filters by remote, source, search text, and sorts by newest date', () => {
    const items = [ITEM_A, ITEM_B, ITEM_C];

    expect(collectInboxSources(items)).toEqual(['Himalayas', 'Jobicy']);

    expect(
      applyInboxFiltersAndSort(items, {
        ...DEFAULT_FILTERS,
        remote: 'allowed',
      }).map((item) => item.recordId),
    ).toEqual([ITEM_A.recordId]);

    expect(
      applyInboxFiltersAndSort(items, {
        ...DEFAULT_FILTERS,
        source: 'Himalayas',
      }).map((item) => item.recordId),
    ).toEqual([ITEM_B.recordId]);

    expect(
      applyInboxFiltersAndSort(items, {
        ...DEFAULT_FILTERS,
        searchQuery: 'terraform',
      }).map((item) => item.recordId),
    ).toEqual([ITEM_B.recordId]);

    expect(
      applyInboxFiltersAndSort(items, {
        ...DEFAULT_FILTERS,
        sort: 'newest',
      }).map((item) => item.recordId),
    ).toEqual([ITEM_B.recordId, ITEM_C.recordId, ITEM_A.recordId]);
  });

  it('advances selection when an item leaves the active decision tab', () => {
    const queue = [ITEM_A, ITEM_B];
    expect(
      resolveNextSelectionAfterDecision(queue, ITEM_A.recordId, 'saved', 'new'),
    ).toBe(ITEM_B.recordId);
    expect(
      resolveNextSelectionAfterDecision(
        queue,
        ITEM_B.recordId,
        'dismissed',
        'new',
      ),
    ).toBe(ITEM_A.recordId);
    expect(
      resolveNextSelectionAfterDecision(queue, ITEM_A.recordId, 'saved', 'all'),
    ).toBe(ITEM_A.recordId);
  });
});

describe('JobInbox V2 Split View and toolbar', () => {
  it('renders split-view preview pane, signal counts, blockquote quotes, and Inbox Zero state', () => {
    const snapshot: InboxSnapshot = {
      latestRun: null,
      items: [ITEM_A, ITEM_B],
      limit: 200,
      truncated: false,
      skippedOrphanCount: 0,
      skippedMalformedCount: 0,
    };

    const html = renderWithTheme(
      <JobInbox snapshot={snapshot} initialDecisionFilter="new" />,
    );
    expect(html).toContain('Search');
    expect(html).toContain('Remote DE');
    expect(html).toContain('Source');
    expect(html).toContain('Sort');
    expect(html).toContain('1 uncertainty');
    expect(html).toContain('1 blocker');
    expect(html).toContain('<blockquote');
    expect(html).toContain('Copy for JobFlow');
    expect(html).toContain('Open original posting');

    const caughtUpSnapshot: InboxSnapshot = {
      ...snapshot,
      items: [ITEM_C],
    };
    const caughtUpHtml = renderWithTheme(
      <JobInbox snapshot={caughtUpSnapshot} initialDecisionFilter="new" />,
    );
    expect(caughtUpHtml).toContain('All caught up!');
  });
});

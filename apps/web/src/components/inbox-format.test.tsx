import type { InboxSnapshot, InboxVacancyItem } from '@job-scout/core';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  formatRunDuration,
  formatUtcDate,
  formatUtcDateTime,
} from '@/components/inbox-format';
import { JobInbox } from '@/components/job-inbox';
import { VacancyDetailsDrawer } from '@/components/vacancy-details-drawer';
import { theme } from '@/theme';

function renderWithTheme(element: ReactElement): string {
  return renderToStaticMarkup(
    <ThemeProvider theme={theme}>{element}</ThemeProvider>,
  );
}

const SAMPLE_ITEM: InboxVacancyItem = {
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
  publishedAt: '2026-12-30T10:21:37.000Z',
  observedAt: '2026-12-31T06:00:30.000Z',
  externalUrl: 'https://apply.example/jobs/201',
  descriptionText: 'Build TypeScript services remotely.',
  verdict: 'worth_exploring',
  decision: 'new',
  technicalFit: 'direct',
  eligibilityAssessment: 'no_conflict',
  reasonCode: 'direct_alignment',
  modelInterpretation: 'Direct alignment with candidate profile.',
  blockers: [],
  uncertainties: [],
  sourceQuotes: ['Build TypeScript services remotely.'],
  rankedAtMs: 1_766_916_200_000,
};

describe('inbox-format helpers', () => {
  it('formats UTC dates, datetimes, and run durations deterministically', () => {
    expect(formatUtcDate('2026-12-30T10:21:37.000Z')).toBe('30 Dec 2026');
    expect(formatUtcDate(null)).toBe('Not stated');
    expect(formatUtcDate('   ')).toBe('Not stated');
    expect(formatUtcDate('not-a-date')).toBe('not-a-date');

    expect(formatUtcDateTime('2026-12-31T06:02:31.258Z')).toBe(
      '31 Dec 2026, 06:02 UTC',
    );
    expect(formatUtcDateTime(null)).toBe('Not stated');

    expect(
      formatRunDuration('2026-12-31T06:00:30.003Z', '2026-12-31T06:02:31.258Z'),
    ).toBe('2m 1s');
    expect(
      formatRunDuration('2026-12-31T06:00:00.000Z', '2026-12-31T06:00:45.000Z'),
    ).toBe('45s');
    expect(
      formatRunDuration('2026-12-31T06:00:00.000Z', '2026-12-31T07:05:00.000Z'),
    ).toBe('1h 5m');
    expect(
      formatRunDuration('2026-12-31T06:02:00.000Z', '2026-12-31T06:00:00.000Z'),
    ).toBeNull();
  });
});

describe('JobInbox and VacancyDetailsDrawer quick-review UX', () => {
  it('renders collapsible run summary, formatted date, and hides Reset to new on new cards', () => {
    const snapshot: InboxSnapshot = {
      latestRun: {
        runId: '22222222-2222-4222-8222-222222222222',
        datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
        scopeId: 'prod-eu-worker',
        startedAt: '2026-12-31T06:00:30.003Z',
        endedAt: '2026-12-31T06:02:31.258Z',
        status: 'completed',
        sources: ['jobicy'],
        fetchedCount: 12,
        deduplicatedCount: 10,
        prefilteredCount: 0,
        rankedCount: 1,
        reusedCount: 0,
        unrankedCount: 0,
        verdictCounts: { apply: 1, maybe: 0, skip: 0 },
        interrupted: false,
        errorCode: null,
      },
      items: [SAMPLE_ITEM],
      limit: 200,
      truncated: true,
      skippedOrphanCount: 0,
      skippedMalformedCount: 0,
    };

    const html = renderWithTheme(<JobInbox snapshot={snapshot} />);

    expect(html).toContain('31 Dec 2026, 06:02 UTC');
    expect(html).toContain('2m 1s');
    expect(html).toContain('Run details');
    expect(html).toContain('30 Dec 2026');
    expect(html).not.toContain('Reset to new');
    expect(html).toContain('Showing the most recent 200 ranked vacancies.');
  });

  it('renders Prev/Next navigation and decision buttons inside VacancyDetailsDrawer', () => {
    const savedItem: InboxVacancyItem = {
      ...SAMPLE_ITEM,
      decision: 'saved',
    };

    const html = renderWithTheme(
      <VacancyDetailsDrawer
        item={savedItem}
        open={true}
        onClose={() => undefined}
        onDecisionChange={() => undefined}
        positionLabel="2 / 5"
        hasPrevious={true}
        hasNext={true}
        onPrevious={() => undefined}
        onNext={() => undefined}
      />,
    );

    expect(html).toContain('2 / 5');
    expect(html).toContain('aria-label="Previous vacancy"');
    expect(html).toContain('aria-label="Next vacancy"');
    expect(html).toContain('Save');
    expect(html).toContain('Dismiss');
    expect(html).toContain('Reset to new');
  });
});

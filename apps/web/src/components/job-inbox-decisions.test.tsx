import type { InboxSnapshot, InboxVacancyItem } from '@job-scout/core';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { JobInbox, filterInboxItems } from '@/components/job-inbox';
import { theme } from '@/theme';

function renderWithTheme(element: ReactElement): string {
  return renderToStaticMarkup(
    <ThemeProvider theme={theme}>{element}</ThemeProvider>,
  );
}

const BASE_ITEM: Omit<
  InboxVacancyItem,
  'recordId' | 'title' | 'verdict' | 'decision'
> = {
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'jobicy',
  sourceName: 'Jobicy',
  employerName: 'Nordic Cloud GmbH',
  employerLocation: 'Berlin, Germany',
  remoteFromGermany: 'allowed',
  statedLanguages: 'English fluent',
  employmentTypes: ['Full-time'],
  seniority: ['Senior'],
  publishedAt: '2026-12-27T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/101',
  descriptionText: 'Remote across Germany and EU.',
  technicalFit: 'direct',
  eligibilityAssessment: 'no_conflict',
  reasonCode: 'direct_alignment',
  modelInterpretation: 'Direct alignment with Germany remote eligibility.',
  blockers: [],
  uncertainties: [],
  sourceQuotes: ['Remote across Germany and EU.'],
  rankedAtMs: 1_766_916_200_000,
};

const NEW_ITEM: InboxVacancyItem = {
  ...BASE_ITEM,
  recordId: '1'.repeat(64),
  title: 'New Frontend Engineer',
  verdict: 'worth_exploring',
  decision: 'new',
};

const SAVED_ITEM: InboxVacancyItem = {
  ...BASE_ITEM,
  recordId: '2'.repeat(64),
  title: 'Saved Platform Engineer',
  verdict: 'worth_exploring',
  decision: 'saved',
};

const DISMISSED_ITEM: InboxVacancyItem = {
  ...BASE_ITEM,
  recordId: '3'.repeat(64),
  title: 'Dismissed Staff Engineer',
  verdict: 'maybe',
  decision: 'dismissed',
};

const DECISION_SNAPSHOT: InboxSnapshot = {
  latestRun: null,
  items: [NEW_ITEM, SAVED_ITEM, DISMISSED_ITEM],
  limit: 200,
  truncated: false,
  skippedOrphanCount: 0,
  skippedMalformedCount: 0,
};

describe('JobInbox decision filtering and controls', () => {
  it('renders decision filters and accessible save, dismiss, and reset controls', () => {
    // 1. Decision filter helper isolates new, saved, dismissed, and composes with verdict filter
    expect(
      filterInboxItems(DECISION_SNAPSHOT.items, 'all', 'new').map(
        (item) => item.recordId,
      ),
    ).toEqual([NEW_ITEM.recordId]);
    expect(
      filterInboxItems(DECISION_SNAPSHOT.items, 'all', 'saved').map(
        (item) => item.recordId,
      ),
    ).toEqual([SAVED_ITEM.recordId]);
    expect(
      filterInboxItems(DECISION_SNAPSHOT.items, 'all', 'dismissed').map(
        (item) => item.recordId,
      ),
    ).toEqual([DISMISSED_ITEM.recordId]);
    expect(
      filterInboxItems(DECISION_SNAPSHOT.items, 'worth_exploring', 'saved').map(
        (item) => item.recordId,
      ),
    ).toEqual([SAVED_ITEM.recordId]);

    // 2. All-decisions render exposes accessible decision filter group and Save/Dismiss/Reset controls
    const allHtml = renderWithTheme(
      <JobInbox
        snapshot={DECISION_SNAPSHOT}
        initialVerdictFilter="all"
        initialDecisionFilter="all"
      />,
    );

    expect(allHtml).toMatch(/aria-label="Filter vacancies by decision"/i);
    expect(allHtml).toMatch(/New \(1\)/);
    expect(allHtml).toMatch(/Saved \(1\)/);
    expect(allHtml).toMatch(/Dismissed \(1\)/);

    // Accessible action buttons for curation controls
    expect(allHtml).toMatch(/Save/i);
    expect(allHtml).toMatch(/Dismiss/i);
    expect(allHtml).toMatch(/Reset to new/i);

    // 3. Filtering by 'saved' isolates only saved vacancies
    const savedHtml = renderWithTheme(
      <JobInbox
        snapshot={DECISION_SNAPSHOT}
        initialVerdictFilter="all"
        initialDecisionFilter="saved"
      />,
    );
    expect(savedHtml).toContain('Saved Platform Engineer');
    expect(savedHtml).not.toContain('New Frontend Engineer');
    expect(savedHtml).not.toContain('Dismissed Staff Engineer');

    // 4. Filtering by 'dismissed' isolates only dismissed vacancies
    const dismissedHtml = renderWithTheme(
      <JobInbox
        snapshot={DECISION_SNAPSHOT}
        initialVerdictFilter="all"
        initialDecisionFilter="dismissed"
      />,
    );
    expect(dismissedHtml).toContain('Dismissed Staff Engineer');
    expect(dismissedHtml).not.toContain('Saved Platform Engineer');
  });
});

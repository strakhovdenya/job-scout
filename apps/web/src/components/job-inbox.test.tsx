import type { InboxSnapshot, InboxVacancyItem } from '@job-scout/core';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { JobInbox, filterInboxItems } from '@/components/job-inbox';
import {
  VacancyDetailsDrawer,
  formatVacancyForJobFlow,
} from '@/components/vacancy-details-drawer';
import { theme } from '@/theme';

function renderWithTheme(element: ReactElement): string {
  return renderToStaticMarkup(
    <ThemeProvider theme={theme}>{element}</ThemeProvider>,
  );
}

const WORTH_EXPLORING_ITEM: InboxVacancyItem = {
  recordId: '1'.repeat(64),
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
  publishedAt: '2026-12-27T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/101',
  descriptionText:
    'Remote across Germany and EU. Build TypeScript and Next.js services.',
  verdict: 'worth_exploring',
  decision: 'new',
  technicalFit: 'direct',
  eligibilityAssessment: 'no_conflict',
  reasonCode: 'direct_alignment',
  modelInterpretation:
    'Direct TypeScript and Next.js alignment with explicit Germany remote eligibility.',
  blockers: [],
  uncertainties: ['Compensation range is not stated in the posting.'],
  sourceQuotes: ['Remote across Germany and EU.'],
  rankedAtMs: 1_766_916_200_000,
};

const MAYBE_UNKNOWN_ITEM: InboxVacancyItem = {
  recordId: '2'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'himalayas',
  sourceName: 'Himalayas',
  title: 'Platform Engineer',
  employerName: 'Acme Systems',
  employerLocation: null,
  remoteFromGermany: 'unknown',
  statedLanguages: null,
  employmentTypes: ['Full-time'],
  seniority: [],
  publishedAt: null,
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://himalayas.app/companies/acme/jobs/platform-eng',
  descriptionText: 'Maintain distributed Node.js services.',
  verdict: 'maybe',
  decision: 'new',
  technicalFit: 'transfer',
  eligibilityAssessment: 'uncertain',
  reasonCode: 'eligibility_unknown',
  modelInterpretation:
    'Transferable Node.js experience; Germany remote eligibility needs verification.',
  blockers: [],
  uncertainties: ['Remote eligibility from Germany is not stated.'],
  sourceQuotes: [],
  rankedAtMs: 1_766_916_100_000,
};

const SKIP_CONFLICT_ITEM: InboxVacancyItem = {
  recordId: '3'.repeat(64),
  datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
  source: 'jobicy',
  sourceName: 'Jobicy',
  title: 'US-Only Staff Engineer',
  employerName: 'Pacific Corp',
  employerLocation: 'Austin, US',
  remoteFromGermany: 'not_allowed',
  statedLanguages: null,
  employmentTypes: ['Full-time'],
  seniority: ['Staff'],
  publishedAt: '2026-12-26T09:00:00.000Z',
  observedAt: '2026-12-28T10:00:00.000Z',
  externalUrl: 'https://apply.example/jobs/103',
  descriptionText: 'Applicants must reside in the United States only.',
  verdict: 'skip',
  decision: 'new',
  technicalFit: 'direct',
  eligibilityAssessment: 'conflict',
  reasonCode: 'hard_conflict',
  modelInterpretation:
    'Explicit country restriction excludes remote work from Germany.',
  blockers: ['Explicit US-only residency requirement.'],
  uncertainties: [],
  sourceQuotes: ['Applicants must reside in the United States only.'],
  rankedAtMs: 1_766_916_000_000,
};

const POPULATED_SNAPSHOT: InboxSnapshot = {
  latestRun: {
    runId: '22222222-2222-4222-8222-222222222222',
    datasetId: '3173e788-c529-4027-84c6-b3957b8651fb',
    scopeId: 'prod-eu-worker',
    startedAt: '2026-12-28T10:00:00.000Z',
    endedAt: '2026-12-28T10:03:00.000Z',
    status: 'completed',
    sources: ['jobicy', 'himalayas'],
    fetchedCount: 12,
    deduplicatedCount: 10,
    prefilteredCount: 0,
    rankedCount: 3,
    reusedCount: 0,
    unrankedCount: 0,
    verdictCounts: {
      apply: 1,
      maybe: 1,
      skip: 1,
    },
    interrupted: false,
    errorCode: null,
  },
  items: [WORTH_EXPLORING_ITEM, MAYBE_UNKNOWN_ITEM, SKIP_CONFLICT_ITEM],
  limit: 200,
  truncated: false,
  skippedOrphanCount: 0,
  skippedMalformedCount: 0,
};

const EMPTY_SNAPSHOT: InboxSnapshot = {
  latestRun: null,
  items: [],
  limit: 200,
  truncated: false,
  skippedOrphanCount: 0,
  skippedMalformedCount: 0,
};

describe('JobInbox and VacancyDetailsDrawer', () => {
  it('renders run summary, filters by verdict, and handles empty or error states', () => {
    // 1. Populated view shows latest worker run summary, paired verdict text labels, and neutral unknowns
    const allHtml = renderWithTheme(
      <JobInbox snapshot={POPULATED_SNAPSHOT} initialVerdictFilter="all" />,
    );

    expect(allHtml).toMatch(/completed/i);
    expect(allHtml).toContain('Senior TypeScript Engineer');
    expect(allHtml).toContain('Platform Engineer');
    expect(allHtml).toContain('US-Only Staff Engineer');
    expect(allHtml).toMatch(/worth exploring/i);
    expect(allHtml).toMatch(/maybe/i);
    expect(allHtml).toMatch(/skip/i);
    // INV-3: Unknown location / Germany remote / language remain neutrally labeled
    expect(allHtml).toMatch(/not stated|unknown/i);
    expect(allHtml).not.toMatch(/no language required/i);

    // 2. Verdict filter helper and rendered filtered views isolate matching verdicts
    expect(
      filterInboxItems(POPULATED_SNAPSHOT.items, 'worth_exploring').map(
        (item) => item.recordId,
      ),
    ).toEqual([WORTH_EXPLORING_ITEM.recordId]);
    expect(
      filterInboxItems(POPULATED_SNAPSHOT.items, 'maybe').map(
        (item) => item.recordId,
      ),
    ).toEqual([MAYBE_UNKNOWN_ITEM.recordId]);
    expect(
      filterInboxItems(POPULATED_SNAPSHOT.items, 'skip').map(
        (item) => item.recordId,
      ),
    ).toEqual([SKIP_CONFLICT_ITEM.recordId]);
    expect(filterInboxItems(POPULATED_SNAPSHOT.items, 'all')).toHaveLength(3);

    const worthExploringHtml = renderWithTheme(
      <JobInbox
        snapshot={POPULATED_SNAPSHOT}
        initialVerdictFilter="worth_exploring"
      />,
    );
    expect(worthExploringHtml).toContain('Senior TypeScript Engineer');
    expect(worthExploringHtml).not.toContain('US-Only Staff Engineer');

    const skipHtml = renderWithTheme(
      <JobInbox snapshot={POPULATED_SNAPSHOT} initialVerdictFilter="skip" />,
    );
    expect(skipHtml).toContain('US-Only Staff Engineer');
    expect(skipHtml).not.toContain('Senior TypeScript Engineer');

    // 3. Empty Firestore snapshot renders graceful empty run & inbox states
    const emptyHtml = renderWithTheme(<JobInbox snapshot={EMPTY_SNAPSHOT} />);
    expect(emptyHtml).toMatch(/no worker runs|no runs/i);
    expect(emptyHtml).toMatch(/no screened vacancies|no vacancies/i);

    // 4. Error state renders an explicit safe error message
    const errorHtml = renderWithTheme(
      <JobInbox
        snapshot={EMPTY_SNAPSHOT}
        errorMessage="Unable to load inbox snapshot."
      />,
    );
    expect(errorHtml).toContain('Unable to load inbox snapshot.');
    expect(errorHtml).toContain('role="alert"');
  });

  it('renders vacancy details with separated quotes and safe external link', () => {
    const detailedItem: InboxVacancyItem = {
      ...WORTH_EXPLORING_ITEM,
      blockers: ['Requires occasional CET overlap meetings.'],
    };

    const drawerHtml = renderWithTheme(
      <VacancyDetailsDrawer
        item={detailedItem}
        open={true}
        onClose={() => undefined}
      />,
    );

    expect(drawerHtml).toContain(detailedItem.title);
    expect(drawerHtml).toContain(detailedItem.employerName);
    expect(drawerHtml).toContain('Requires occasional CET overlap meetings.');
    expect(drawerHtml).toContain(
      'Compensation range is not stated in the posting.',
    );
    expect(drawerHtml).toContain(detailedItem.descriptionText ?? '');

    // INV-4: Verbatim source quotes and model interpretation appear in distinct labeled sections
    expect(drawerHtml).toMatch(/source quote|verbatim quote/i);
    expect(drawerHtml).toMatch(/model interpretation|screening rationale/i);
    expect(drawerHtml).toContain('Remote across Germany and EU.');
    expect(drawerHtml).toContain(detailedItem.modelInterpretation);

    // INV-2: External link opens safely with rel="noopener noreferrer"
    expect(drawerHtml).toContain('href="https://apply.example/jobs/101"');
    expect(drawerHtml).toContain('rel="noopener noreferrer"');

    // Copy-for-JobFlow action button and deterministic formatted text output
    expect(drawerHtml).toMatch(/copy for jobflow/i);

    const formatted = formatVacancyForJobFlow(detailedItem);
    expect(formatted).toContain(detailedItem.title);
    expect(formatted).toContain(detailedItem.employerName);
    expect(formatted).toContain('worth_exploring');
    expect(formatted).toContain('https://apply.example/jobs/101');
    expect(formatted).toContain(detailedItem.modelInterpretation);
    expect(formatted).toContain('Remote across Germany and EU.');
    expect(formatted).toContain('Requires occasional CET overlap meetings.');

    const formattedUnknown = formatVacancyForJobFlow(MAYBE_UNKNOWN_ITEM);
    expect(formattedUnknown).toContain(MAYBE_UNKNOWN_ITEM.title);
    expect(formattedUnknown).toMatch(/not stated|unknown/i);
    expect(formattedUnknown).not.toMatch(/no language required/i);
  });

  it('renders untrusted vacancy text safely without HTML injection', () => {
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=1>';
    const untrustedItem: InboxVacancyItem = {
      ...WORTH_EXPLORING_ITEM,
      recordId: '9'.repeat(64),
      title: `Engineer ${xssPayload}`,
      employerName: `Evil <b>Corp</b>`,
      descriptionText: `Untrusted body: ${xssPayload}`,
      modelInterpretation: `Model note with ${xssPayload}`,
      sourceQuotes: [`Quoted ${xssPayload}`],
    };

    const untrustedSnapshot: InboxSnapshot = {
      ...POPULATED_SNAPSHOT,
      items: [untrustedItem],
    };

    const inboxHtml = renderWithTheme(
      <JobInbox snapshot={untrustedSnapshot} initialVerdictFilter="all" />,
    );
    const drawerHtml = renderWithTheme(
      <VacancyDetailsDrawer
        item={untrustedItem}
        open={true}
        onClose={() => undefined}
      />,
    );

    // INV-2 & TR-2: No raw executable tags in either inbox list or details drawer
    expect(inboxHtml).not.toContain('<script>');
    expect(inboxHtml).not.toContain('<img src=x');
    expect(inboxHtml).toContain('&lt;script&gt;');
    expect(inboxHtml).toMatch(/worth exploring/i);

    expect(drawerHtml).not.toContain('<script>');
    expect(drawerHtml).not.toContain('<img src=x');
    expect(drawerHtml).toContain('&lt;script&gt;');
    expect(drawerHtml).toContain('Untrusted body:');
    expect(drawerHtml).toMatch(/worth exploring/i);
  });
});

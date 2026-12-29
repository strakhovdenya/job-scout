'use client';

import type {
  InboxRemoteFromGermany,
  InboxSnapshot,
  InboxVacancyItem,
  InboxVerdict,
  VacancyDecision,
  WorkerRunSummary,
} from '@job-scout/core';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Container from '@mui/material/Container';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useState, type ReactNode } from 'react';
import { ColorSchemeToggle } from '@/components/color-scheme-toggle';
import { VacancyDetailsDrawer } from '@/components/vacancy-details-drawer';

export type InboxVerdictFilter = 'all' | InboxVerdict;
export type InboxDecisionFilter = 'all' | VacancyDecision;

export interface JobInboxProps {
  readonly snapshot: InboxSnapshot;
  readonly initialVerdictFilter?: InboxVerdictFilter;
  readonly initialDecisionFilter?: InboxDecisionFilter;
  readonly initialSelectedRecordId?: string | null;
  readonly errorMessage?: string | null;
  readonly ownerEmail?: string | null;
  readonly authMode?: 'oidc' | 'mock' | null;
}

const VERDICT_FILTER_OPTIONS: readonly {
  readonly value: InboxVerdictFilter;
  readonly label: string;
}[] = [
  { value: 'all', label: 'All' },
  { value: 'worth_exploring', label: 'Worth exploring' },
  { value: 'maybe', label: 'Maybe' },
  { value: 'skip', label: 'Skip' },
];

const DECISION_FILTER_OPTIONS: readonly {
  readonly value: InboxDecisionFilter;
  readonly label: string;
}[] = [
  { value: 'all', label: 'All' },
  { value: 'new', label: 'New' },
  { value: 'saved', label: 'Saved' },
  { value: 'dismissed', label: 'Dismissed' },
];

const VERDICT_LABEL: Record<InboxVerdict, string> = {
  worth_exploring: 'Worth exploring',
  maybe: 'Maybe',
  skip: 'Skip',
};

const VERDICT_COLOR: Record<InboxVerdict, 'success' | 'warning' | 'default'> = {
  worth_exploring: 'success',
  maybe: 'warning',
  skip: 'default',
};

const DECISION_LABEL: Record<VacancyDecision, string> = {
  new: 'New',
  saved: 'Saved',
  dismissed: 'Dismissed',
};

const DECISION_COLOR: Record<VacancyDecision, 'info' | 'success' | 'default'> =
  {
    new: 'info',
    saved: 'success',
    dismissed: 'default',
  };

const REMOTE_GERMANY_LABEL: Record<InboxRemoteFromGermany, string> = {
  allowed: 'Allowed',
  not_allowed: 'Not allowed',
  unknown: 'Unknown (not stated)',
};

const RUN_STATUS_COLOR: Record<
  WorkerRunSummary['status'],
  'success' | 'warning' | 'error' | 'default'
> = {
  completed: 'success',
  partial: 'warning',
  locked: 'default',
  interrupted: 'warning',
  failed: 'error',
};

interface DecisionFeedback {
  readonly severity: 'success' | 'error';
  readonly message: string;
}

export function filterInboxItems(
  items: readonly InboxVacancyItem[],
  verdictFilter: InboxVerdictFilter,
  decisionFilter: InboxDecisionFilter = 'all',
): readonly InboxVacancyItem[] {
  return items.filter((item) => {
    const matchesVerdict =
      verdictFilter === 'all' || item.verdict === verdictFilter;
    const matchesDecision =
      decisionFilter === 'all' || item.decision === decisionFilter;
    return matchesVerdict && matchesDecision;
  });
}

function buildSnapshotNotice(snapshot: InboxSnapshot): ReactNode {
  if (
    !snapshot.truncated &&
    snapshot.skippedOrphanCount === 0 &&
    snapshot.skippedMalformedCount === 0
  ) {
    return null;
  }
  const parts: string[] = [];
  if (snapshot.truncated) {
    parts.push(`Showing the most recent ${snapshot.limit} ranked vacancies.`);
  }
  if (snapshot.skippedOrphanCount > 0) {
    parts.push(`Skipped ${snapshot.skippedOrphanCount} orphan rank record(s).`);
  }
  if (snapshot.skippedMalformedCount > 0) {
    parts.push(
      `Skipped ${snapshot.skippedMalformedCount} malformed record(s).`,
    );
  }
  return <Alert severity="info">{parts.join(' ')}</Alert>;
}

function RunSummaryBanner({
  latestRun,
}: {
  readonly latestRun: WorkerRunSummary | null;
}) {
  if (latestRun === null) {
    return (
      <Paper variant="outlined" sx={{ p: 2.5 }}>
        <Typography component="h2" variant="h6" gutterBottom>
          Latest worker run
        </Typography>
        <Typography variant="body2" color="text.secondary">
          No worker runs recorded yet. Results will appear after the next
          scheduled or manual worker execution.
        </Typography>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 2.5 }}>
      <Stack spacing={1.5}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'center' },
          }}
        >
          <Typography component="h2" variant="h6">
            Latest worker run
          </Typography>
          <Chip
            label={latestRun.status}
            color={RUN_STATUS_COLOR[latestRun.status]}
            size="small"
          />
        </Stack>

        <Typography variant="body2" color="text.secondary">
          Started: {latestRun.startedAt} · Ended: {latestRun.endedAt}
        </Typography>

        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Chip label={`Fetched: ${latestRun.fetchedCount}`} size="small" />
          <Chip
            label={`Deduplicated: ${latestRun.deduplicatedCount}`}
            size="small"
          />
          <Chip label={`Ranked: ${latestRun.rankedCount}`} size="small" />
          <Chip label={`Reused: ${latestRun.reusedCount}`} size="small" />
          <Chip label={`Unranked: ${latestRun.unrankedCount}`} size="small" />
          <Chip
            label={`Worth exploring: ${latestRun.verdictCounts.apply}`}
            size="small"
            variant="outlined"
          />
          <Chip
            label={`Maybe: ${latestRun.verdictCounts.maybe}`}
            size="small"
            variant="outlined"
          />
          <Chip
            label={`Skip: ${latestRun.verdictCounts.skip}`}
            size="small"
            variant="outlined"
          />
        </Stack>
      </Stack>
    </Paper>
  );
}

function VacancyRow({
  item,
  isSaving,
  onSelect,
  onDecisionChange,
}: {
  readonly item: InboxVacancyItem;
  readonly isSaving: boolean;
  readonly onSelect: (recordId: string) => void;
  readonly onDecisionChange: (
    recordId: string,
    decision: VacancyDecision,
  ) => void;
}) {
  const employerLocation = item.employerLocation ?? 'Not stated';
  const languages = item.statedLanguages ?? 'Not stated';

  return (
    <Paper variant="outlined" sx={{ p: 2.5 }}>
      <Stack spacing={1.25}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'center' },
          }}
        >
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
          >
            <Chip
              label={VERDICT_LABEL[item.verdict]}
              color={VERDICT_COLOR[item.verdict]}
              size="small"
            />
            <Chip
              label={`Decision: ${DECISION_LABEL[item.decision]}`}
              color={DECISION_COLOR[item.decision]}
              size="small"
              variant="outlined"
            />
            <Typography variant="caption" color="text.secondary">
              {item.sourceName}
            </Typography>
          </Stack>
          <Typography variant="caption" color="text.secondary">
            {item.publishedAt ?? item.observedAt}
          </Typography>
        </Stack>

        <Box>
          <Typography component="h3" variant="h6" sx={{ fontWeight: 600 }}>
            {item.title}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {item.employerName}
          </Typography>
        </Box>

        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={{ xs: 0.5, sm: 2 }}
        >
          <Typography variant="body2">
            <strong>Employer location:</strong> {employerLocation}
          </Typography>
          <Typography variant="body2">
            <strong>Remote from Germany:</strong>{' '}
            {REMOTE_GERMANY_LABEL[item.remoteFromGermany]}
          </Typography>
          <Typography variant="body2">
            <strong>Languages:</strong> {languages}
          </Typography>
        </Stack>

        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ maxWidth: '65ch' }}
        >
          {item.modelInterpretation}
        </Typography>

        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Button
            variant="outlined"
            size="small"
            onClick={() => {
              onSelect(item.recordId);
            }}
          >
            View details
          </Button>
          <Button
            variant={item.decision === 'saved' ? 'contained' : 'outlined'}
            size="small"
            color="success"
            disabled={isSaving || item.decision === 'saved'}
            onClick={() => {
              onDecisionChange(item.recordId, 'saved');
            }}
          >
            Save
          </Button>
          <Button
            variant={item.decision === 'dismissed' ? 'contained' : 'outlined'}
            size="small"
            color="inherit"
            disabled={isSaving || item.decision === 'dismissed'}
            onClick={() => {
              onDecisionChange(item.recordId, 'dismissed');
            }}
          >
            Dismiss
          </Button>
          <Button
            variant="text"
            size="small"
            disabled={isSaving || item.decision === 'new'}
            onClick={() => {
              onDecisionChange(item.recordId, 'new');
            }}
          >
            Reset to new
          </Button>
        </Stack>
      </Stack>
    </Paper>
  );
}

function VacancyListSection({
  items,
  filteredItems,
  savingRecordIds,
  onSelect,
  onDecisionChange,
}: {
  readonly items: readonly InboxVacancyItem[];
  readonly filteredItems: readonly InboxVacancyItem[];
  readonly savingRecordIds: ReadonlySet<string>;
  readonly onSelect: (recordId: string) => void;
  readonly onDecisionChange: (
    recordId: string,
    decision: VacancyDecision,
  ) => void;
}) {
  if (items.length === 0) {
    return (
      <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
        <Typography variant="h6" gutterBottom>
          No screened vacancies yet
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Once the worker finishes ranking discovered vacancies, they will
          appear here for review.
        </Typography>
      </Paper>
    );
  }
  if (filteredItems.length === 0) {
    return (
      <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
        <Typography variant="h6" gutterBottom>
          No vacancies match this filter
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Try selecting another verdict or decision filter above.
        </Typography>
      </Paper>
    );
  }
  return (
    <Stack spacing={2}>
      {filteredItems.map((item) => (
        <VacancyRow
          key={item.recordId}
          item={item}
          isSaving={savingRecordIds.has(item.recordId)}
          onSelect={onSelect}
          onDecisionChange={onDecisionChange}
        />
      ))}
    </Stack>
  );
}

export function JobInbox({
  snapshot,
  initialVerdictFilter = 'all',
  initialDecisionFilter = 'all',
  initialSelectedRecordId = null,
  errorMessage = null,
  ownerEmail = null,
  authMode = null,
}: JobInboxProps) {
  const [items, setItems] = useState<readonly InboxVacancyItem[]>(
    snapshot.items,
  );
  const [verdictFilter, setVerdictFilter] =
    useState<InboxVerdictFilter>(initialVerdictFilter);
  const [decisionFilter, setDecisionFilter] = useState<InboxDecisionFilter>(
    initialDecisionFilter,
  );
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(
    initialSelectedRecordId,
  );
  const [savingRecordIds, setSavingRecordIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [feedback, setFeedback] = useState<DecisionFeedback | null>(null);

  const filteredItems = filterInboxItems(items, verdictFilter, decisionFilter);
  const selectedItem =
    selectedRecordId === null
      ? null
      : (items.find((item) => item.recordId === selectedRecordId) ?? null);

  async function handleDecisionChange(
    recordId: string,
    nextDecision: VacancyDecision,
  ): Promise<void> {
    setSavingRecordIds((previous) => {
      const next = new Set(previous);
      next.add(recordId);
      return next;
    });
    setFeedback(null);
    try {
      const response = await fetch(
        `/api/vacancies/${encodeURIComponent(recordId)}/decision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: nextDecision }),
        },
      );
      if (!response.ok) {
        setFeedback({
          severity: 'error',
          message: `Unable to save decision (status ${response.status}). Please try again.`,
        });
        return;
      }
      setItems((previous) =>
        previous.map((item) =>
          item.recordId === recordId
            ? { ...item, decision: nextDecision }
            : item,
        ),
      );
      setFeedback({
        severity: 'success',
        message: `Updated vacancy decision to ${DECISION_LABEL[nextDecision]}.`,
      });
    } catch {
      setFeedback({
        severity: 'error',
        message: 'Network error while saving decision. Please try again.',
      });
    } finally {
      setSavingRecordIds((previous) => {
        const next = new Set(previous);
        next.delete(recordId);
        return next;
      });
    }
  }

  return (
    <Container component="main" maxWidth="lg" sx={{ py: { xs: 3, md: 5 } }}>
      <Stack spacing={3}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={2}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'center' },
          }}
        >
          <Box>
            <Typography component="h1" variant="h4" sx={{ fontWeight: 700 }}>
              Job Inbox
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Preliminary screening review. Select a vacancy to inspect
              evidence, save or dismiss, and copy details for JobFlow.
            </Typography>
            {ownerEmail !== null && (
              <Typography variant="caption" color="text.secondary">
                Signed in as {ownerEmail}
                {authMode === 'mock' ? ' (local mock auth)' : ''}
              </Typography>
            )}
          </Box>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            {authMode === 'oidc' && (
              <form action="/api/auth/logout" method="POST">
                <Button type="submit" variant="outlined" size="small">
                  Sign out
                </Button>
              </form>
            )}
            <ColorSchemeToggle />
          </Stack>
        </Stack>

        {errorMessage !== null && (
          <Alert severity="error" role="alert">
            {errorMessage}
          </Alert>
        )}

        {feedback !== null && (
          <Alert
            severity={feedback.severity}
            role={feedback.severity === 'error' ? 'alert' : 'status'}
          >
            {feedback.message}
          </Alert>
        )}

        <RunSummaryBanner latestRun={snapshot.latestRun} />

        {buildSnapshotNotice(snapshot)}

        <Stack spacing={1.5}>
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ flexWrap: 'wrap' }}
            role="group"
            aria-label="Filter vacancies by screening verdict"
          >
            {VERDICT_FILTER_OPTIONS.map((option) => {
              const count = filterInboxItems(
                items,
                option.value,
                decisionFilter,
              ).length;
              const active = verdictFilter === option.value;
              return (
                <Button
                  key={option.value}
                  variant={active ? 'contained' : 'outlined'}
                  size="small"
                  aria-pressed={active}
                  onClick={() => {
                    setVerdictFilter(option.value);
                  }}
                >
                  {option.label} ({count})
                </Button>
              );
            })}
          </Stack>

          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ flexWrap: 'wrap' }}
            role="group"
            aria-label="Filter vacancies by decision"
          >
            {DECISION_FILTER_OPTIONS.map((option) => {
              const count = filterInboxItems(items, 'all', option.value).length;
              const active = decisionFilter === option.value;
              return (
                <Button
                  key={option.value}
                  variant={active ? 'contained' : 'outlined'}
                  size="small"
                  aria-pressed={active}
                  onClick={() => {
                    setDecisionFilter(option.value);
                  }}
                >
                  {option.label} ({count})
                </Button>
              );
            })}
          </Stack>
        </Stack>

        <Divider />

        <VacancyListSection
          items={items}
          filteredItems={filteredItems}
          savingRecordIds={savingRecordIds}
          onSelect={setSelectedRecordId}
          onDecisionChange={(recordId, decision) => {
            void handleDecisionChange(recordId, decision);
          }}
        />
      </Stack>

      <VacancyDetailsDrawer
        item={selectedItem}
        open={selectedItem !== null}
        onClose={() => {
          setSelectedRecordId(null);
        }}
      />
    </Container>
  );
}

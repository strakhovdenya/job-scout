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
import Collapse from '@mui/material/Collapse';
import Container from '@mui/material/Container';
import Paper from '@mui/material/Paper';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
import { useState, type ReactNode } from 'react';
import { ColorSchemeToggle } from '@/components/color-scheme-toggle';
import {
  formatRunDuration,
  formatUtcDate,
  formatUtcDateTime,
} from '@/components/inbox-format';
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

const VERDICT_BORDER_COLOR: Record<InboxVerdict, string> = {
  worth_exploring: 'success.main',
  maybe: 'warning.main',
  skip: 'divider',
};

const VERDICT_FILTER_COLOR: Record<
  InboxVerdictFilter,
  'primary' | 'success' | 'warning' | 'default'
> = {
  all: 'primary',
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
  readonly undoTarget?:
    | {
        readonly recordId: string;
        readonly previousDecision: VacancyDecision;
      }
    | undefined;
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

function buildAnomalyNotice(snapshot: InboxSnapshot): ReactNode {
  if (
    snapshot.skippedOrphanCount === 0 &&
    snapshot.skippedMalformedCount === 0
  ) {
    return null;
  }
  const parts: string[] = [];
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
  const [expanded, setExpanded] = useState(false);

  if (latestRun === null) {
    return (
      <Paper variant="outlined" sx={{ px: 2, py: 1.5 }}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{ alignItems: { xs: 'flex-start', sm: 'center' } }}
        >
          <Typography
            component="h2"
            variant="subtitle2"
            sx={{ fontWeight: 600 }}
          >
            Latest worker run
          </Typography>
          <Typography variant="body2" color="text.secondary">
            No worker runs recorded yet. Results will appear after the next
            scheduled or manual worker execution.
          </Typography>
        </Stack>
      </Paper>
    );
  }

  const duration = formatRunDuration(latestRun.startedAt, latestRun.endedAt);
  const endedLabel = formatUtcDateTime(latestRun.endedAt);
  const summaryTitle = `Started: ${latestRun.startedAt} · Ended: ${latestRun.endedAt}`;

  return (
    <Paper variant="outlined" sx={{ px: 2, py: 1.5 }}>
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
          spacing={1.25}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Chip
            label={latestRun.status}
            color={RUN_STATUS_COLOR[latestRun.status]}
            size="small"
          />
          <Typography
            component="h2"
            variant="body2"
            sx={{ fontWeight: 600 }}
            title={summaryTitle}
          >
            Latest run: {endedLabel}
            {duration !== null ? ` · ${duration}` : ''}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {latestRun.verdictCounts.apply} worth exploring ·{' '}
            {latestRun.verdictCounts.maybe} maybe ·{' '}
            {latestRun.verdictCounts.skip} skip
          </Typography>
        </Stack>

        <Button
          variant="text"
          size="small"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((previous) => !previous);
          }}
          sx={{ flexShrink: 0 }}
        >
          {expanded ? 'Hide details' : 'Run details'}
        </Button>
      </Stack>

      <Collapse in={expanded}>
        <Stack spacing={1.25} sx={{ pt: 1.5 }}>
          <Typography variant="caption" color="text.secondary">
            Started: {formatUtcDateTime(latestRun.startedAt)} · Ended:{' '}
            {endedLabel}
          </Typography>
          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ flexWrap: 'wrap' }}
          >
            <Chip
              label={`Fetched: ${latestRun.fetchedCount}`}
              size="small"
              variant="outlined"
            />
            <Chip
              label={`Deduplicated: ${latestRun.deduplicatedCount}`}
              size="small"
              variant="outlined"
            />
            <Chip
              label={`Ranked: ${latestRun.rankedCount}`}
              size="small"
              variant="outlined"
            />
            <Chip
              label={`Reused: ${latestRun.reusedCount}`}
              size="small"
              variant="outlined"
            />
            <Chip
              label={`Unranked: ${latestRun.unrankedCount}`}
              size="small"
              variant="outlined"
            />
          </Stack>
        </Stack>
      </Collapse>
    </Paper>
  );
}

function CardMetadataItem({
  label,
  value,
  muted,
}: {
  readonly label: string;
  readonly value: string;
  readonly muted: boolean;
}) {
  return (
    <Typography variant="body2">
      <Box component="span" sx={{ color: 'text.secondary' }}>
        {label}:
      </Box>{' '}
      <Box
        component="span"
        sx={{
          color: muted ? 'text.secondary' : 'text.primary',
          fontWeight: muted ? 400 : 500,
        }}
      >
        {value}
      </Box>
    </Typography>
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
  const hasLocation =
    item.employerLocation !== null && item.employerLocation.trim().length > 0;
  const employerLocation = hasLocation
    ? (item.employerLocation ?? 'Not stated')
    : 'Not stated';
  const hasLanguages =
    item.statedLanguages !== null && item.statedLanguages.trim().length > 0;
  const languages = hasLanguages
    ? (item.statedLanguages ?? 'Not stated')
    : 'Not stated';
  const rawTimestamp = item.publishedAt ?? item.observedAt;
  const formattedDate = formatUtcDate(rawTimestamp);

  return (
    <Paper
      variant="outlined"
      sx={{
        p: 2,
        borderLeftWidth: 4,
        borderLeftStyle: 'solid',
        borderLeftColor: VERDICT_BORDER_COLOR[item.verdict],
        transition: 'border-color 150ms ease, background-color 150ms ease',
        '&:hover': {
          borderTopColor: 'primary.main',
          borderRightColor: 'primary.main',
          borderBottomColor: 'primary.main',
        },
      }}
    >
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
            {item.decision !== 'new' && (
              <Chip
                label={DECISION_LABEL[item.decision]}
                color={DECISION_COLOR[item.decision]}
                size="small"
                variant="outlined"
              />
            )}
            <Typography variant="caption" color="text.secondary">
              {item.sourceName}
            </Typography>
          </Stack>
          <Typography
            variant="caption"
            color="text.secondary"
            title={rawTimestamp}
          >
            {formattedDate}
          </Typography>
        </Stack>

        <Box>
          <Typography component="h3" variant="h6" sx={{ fontWeight: 600 }}>
            <Box
              component="button"
              type="button"
              onClick={() => {
                onSelect(item.recordId);
              }}
              sx={{
                all: 'unset',
                cursor: 'pointer',
                display: 'inline',
                color: 'inherit',
                borderRadius: 0.5,
                '&:hover': {
                  textDecoration: 'underline',
                  color: 'primary.main',
                },
                '&:focus-visible': {
                  outline: '2px solid',
                  outlineColor: 'primary.main',
                  outlineOffset: 2,
                },
              }}
            >
              {item.title}
            </Box>
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {item.employerName}
          </Typography>
        </Box>

        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={{ xs: 0.5, sm: 2.5 }}
          useFlexGap
          sx={{ flexWrap: 'wrap' }}
        >
          <CardMetadataItem
            label="Employer location"
            value={employerLocation}
            muted={!hasLocation}
          />
          <CardMetadataItem
            label="Remote from Germany"
            value={REMOTE_GERMANY_LABEL[item.remoteFromGermany]}
            muted={item.remoteFromGermany === 'unknown'}
          />
          <CardMetadataItem
            label="Languages"
            value={languages}
            muted={!hasLanguages}
          />
        </Stack>

        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ maxWidth: '65ch' }}
        >
          {item.modelInterpretation}
        </Typography>

        <Stack
          direction="row"
          spacing={1}
          useFlexGap
          sx={{ flexWrap: 'wrap', alignItems: 'center', pt: 0.25 }}
        >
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
            variant={item.decision === 'dismissed' ? 'contained' : 'text'}
            size="small"
            color="inherit"
            disabled={isSaving || item.decision === 'dismissed'}
            onClick={() => {
              onDecisionChange(item.recordId, 'dismissed');
            }}
            sx={{
              color:
                item.decision === 'dismissed' ? undefined : 'text.secondary',
            }}
          >
            Dismiss
          </Button>
          {item.decision !== 'new' && (
            <Button
              variant="text"
              size="small"
              disabled={isSaving}
              onClick={() => {
                onDecisionChange(item.recordId, 'new');
              }}
            >
              Reset to new
            </Button>
          )}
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
    <Stack spacing={1.5}>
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

function DecisionFeedbackSnackbar({
  feedback,
  onClose,
  onUndo,
}: {
  readonly feedback: DecisionFeedback | null;
  readonly onClose: () => void;
  readonly onUndo: (
    recordId: string,
    previousDecision: VacancyDecision,
  ) => void;
}) {
  if (feedback === null) {
    return null;
  }

  const autoHideDuration = feedback.severity === 'error' ? 6000 : 4000;
  const alertRole = feedback.severity === 'error' ? 'alert' : 'status';
  const undoTarget = feedback.undoTarget;
  const undoAction =
    undoTarget === undefined ? undefined : (
      <Button
        color="inherit"
        size="small"
        onClick={() => {
          onUndo(undoTarget.recordId, undoTarget.previousDecision);
        }}
      >
        Undo
      </Button>
    );

  return (
    <Snackbar
      open
      autoHideDuration={autoHideDuration}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
    >
      <Alert
        severity={feedback.severity}
        role={alertRole}
        onClose={onClose}
        action={undoAction}
      >
        {feedback.message}
      </Alert>
    </Snackbar>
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

  const selectedFilteredIndex =
    selectedRecordId === null
      ? -1
      : filteredItems.findIndex((item) => item.recordId === selectedRecordId);
  const hasPrevious = selectedFilteredIndex > 0;
  const hasNext =
    selectedFilteredIndex >= 0 &&
    selectedFilteredIndex < filteredItems.length - 1;
  const positionLabel =
    selectedFilteredIndex >= 0
      ? `${selectedFilteredIndex + 1} / ${filteredItems.length}`
      : null;

  async function handleDecisionChange(
    recordId: string,
    nextDecision: VacancyDecision,
    allowUndo = true,
  ): Promise<void> {
    const currentItem = items.find((item) => item.recordId === recordId);
    const previousDecision = currentItem?.decision;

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
        undoTarget:
          allowUndo &&
          previousDecision !== undefined &&
          previousDecision !== nextDecision
            ? { recordId, previousDecision }
            : undefined,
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
    <Container component="main" maxWidth="lg" sx={{ py: { xs: 2.5, md: 4 } }}>
      <Stack spacing={2.5}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1.5}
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
              Preliminary screening review. Inspect evidence, save or dismiss,
              and copy details for JobFlow.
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

        <RunSummaryBanner latestRun={snapshot.latestRun} />

        {buildAnomalyNotice(snapshot)}

        <Stack spacing={1.5}>
          <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
            <Tabs
              value={decisionFilter}
              onChange={(_event, value: InboxDecisionFilter) => {
                setDecisionFilter(value);
              }}
              variant="scrollable"
              scrollButtons="auto"
              aria-label="Filter vacancies by decision"
            >
              {DECISION_FILTER_OPTIONS.map((option) => {
                const count = filterInboxItems(
                  items,
                  'all',
                  option.value,
                ).length;
                return (
                  <Tab
                    key={option.value}
                    value={option.value}
                    label={`${option.label} (${count})`}
                  />
                );
              })}
            </Tabs>
          </Box>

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
              role="group"
              aria-label="Filter vacancies by screening verdict"
            >
              <Typography variant="caption" color="text.secondary">
                Verdict:
              </Typography>
              {VERDICT_FILTER_OPTIONS.map((option) => {
                const count = filterInboxItems(
                  items,
                  option.value,
                  decisionFilter,
                ).length;
                const active = verdictFilter === option.value;
                return (
                  <Chip
                    key={option.value}
                    label={`${option.label} (${count})`}
                    size="small"
                    clickable
                    color={
                      active ? VERDICT_FILTER_COLOR[option.value] : 'default'
                    }
                    variant={active ? 'filled' : 'outlined'}
                    aria-pressed={active}
                    onClick={() => {
                      setVerdictFilter(option.value);
                    }}
                  />
                );
              })}
            </Stack>

            {snapshot.truncated && (
              <Typography variant="caption" color="text.secondary">
                Showing the most recent {snapshot.limit} ranked vacancies.
              </Typography>
            )}
          </Stack>
        </Stack>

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
        isSaving={
          selectedItem !== null && savingRecordIds.has(selectedItem.recordId)
        }
        onDecisionChange={(recordId, decision) => {
          void handleDecisionChange(recordId, decision);
        }}
        positionLabel={positionLabel}
        hasPrevious={hasPrevious}
        hasNext={hasNext}
        onPrevious={() => {
          if (hasPrevious) {
            const prev = filteredItems[selectedFilteredIndex - 1];
            if (prev !== undefined) {
              setSelectedRecordId(prev.recordId);
            }
          }
        }}
        onNext={() => {
          if (hasNext) {
            const next = filteredItems[selectedFilteredIndex + 1];
            if (next !== undefined) {
              setSelectedRecordId(next.recordId);
            }
          }
        }}
      />

      <DecisionFeedbackSnackbar
        feedback={feedback}
        onClose={() => {
          setFeedback(null);
        }}
        onUndo={(recordId, previousDecision) => {
          void handleDecisionChange(recordId, previousDecision, false);
        }}
      />
    </Container>
  );
}

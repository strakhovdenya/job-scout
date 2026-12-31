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
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Select from '@mui/material/Select';
import Snackbar from '@mui/material/Snackbar';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useTheme } from '@mui/material/styles';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ColorSchemeToggle } from '@/components/color-scheme-toggle';
import {
  formatRunDuration,
  formatUtcDate,
  formatUtcDateTime,
} from '@/components/inbox-format';
import {
  applyInboxFiltersAndSort,
  buildInboxSearchParams,
  collectInboxSources,
  resolveNextSelectionAfterDecision,
  type InboxDecisionFilter,
  type InboxFilterState,
  type InboxRemoteFilter,
  type InboxSortOrder,
  type InboxVerdictFilter,
} from '@/components/inbox-query';
import { VacancyDetailsContent } from '@/components/vacancy-details-content';
import { VacancyDetailsDrawer } from '@/components/vacancy-details-drawer';

export type {
  InboxDecisionFilter,
  InboxFilterState,
  InboxRemoteFilter,
  InboxSortOrder,
  InboxVerdictFilter,
};

export interface JobInboxProps {
  readonly snapshot: InboxSnapshot;
  readonly initialVerdictFilter?: InboxVerdictFilter | undefined;
  readonly initialDecisionFilter?: InboxDecisionFilter | undefined;
  readonly initialRemoteFilter?: InboxRemoteFilter | undefined;
  readonly initialSourceFilter?: string | undefined;
  readonly initialSearchQuery?: string | undefined;
  readonly initialSortOrder?: InboxSortOrder | undefined;
  readonly initialSelectedRecordId?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly ownerEmail?: string | null | undefined;
  readonly authMode?: 'oidc' | 'mock' | null | undefined;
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

function formatSignalSummary(item: InboxVacancyItem): string | null {
  const parts: string[] = [];
  if (item.blockers.length > 0) {
    const label = item.blockers.length === 1 ? 'blocker' : 'blockers';
    parts.push(`${item.blockers.length} ${label}`);
  }
  if (item.uncertainties.length > 0) {
    const label =
      item.uncertainties.length === 1 ? 'uncertainty' : 'uncertainties';
    parts.push(`${item.uncertainties.length} ${label}`);
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.join(' · ');
}

function RunSummaryBanner({
  latestRun,
}: {
  readonly latestRun: WorkerRunSummary | null;
}) {
  const [expanded, setExpanded] = useState(false);

  if (latestRun === null) {
    return (
      <Paper variant="outlined" sx={{ px: 2, py: 1.25 }}>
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
    <Paper variant="outlined" sx={{ px: 2, py: 1.25 }}>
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
        <Stack spacing={1.25} sx={{ pt: 1.25 }}>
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
    <Typography variant="caption" component="span">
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
  selected,
  dimDismissed,
  isSaving,
  onSelect,
  onDecisionChange,
}: {
  readonly item: InboxVacancyItem;
  readonly selected: boolean;
  readonly dimDismissed: boolean;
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
  const signalSummary = formatSignalSummary(item);

  return (
    <Paper
      variant="outlined"
      onClick={() => {
        onSelect(item.recordId);
      }}
      sx={{
        p: 1.75,
        cursor: 'pointer',
        borderLeftWidth: 4,
        borderLeftStyle: 'solid',
        borderLeftColor: VERDICT_BORDER_COLOR[item.verdict],
        bgcolor: selected ? 'action.selected' : 'background.paper',
        borderTopColor: selected ? 'primary.main' : 'divider',
        borderRightColor: selected ? 'primary.main' : 'divider',
        borderBottomColor: selected ? 'primary.main' : 'divider',
        opacity: dimDismissed ? 0.72 : 1,
        transition:
          'border-color 150ms ease, background-color 150ms ease, opacity 150ms ease',
        '&:hover': {
          borderTopColor: 'primary.main',
          borderRightColor: 'primary.main',
          borderBottomColor: 'primary.main',
          opacity: 1,
        },
      }}
    >
      <Stack spacing={0.85}>
        <Stack
          direction="row"
          spacing={1}
          sx={{
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <Stack
            direction="row"
            spacing={0.75}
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
            sx={{ flexShrink: 0 }}
          >
            {formattedDate}
          </Typography>
        </Stack>

        <Box>
          <Typography
            component="h3"
            variant="subtitle1"
            sx={{ fontWeight: 600, lineHeight: 1.3 }}
          >
            <Box
              component="button"
              type="button"
              onClick={(event) => {
                event.stopPropagation();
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
          direction="row"
          spacing={1.5}
          useFlexGap
          sx={{ flexWrap: 'wrap', alignItems: 'center' }}
        >
          <CardMetadataItem
            label="Location"
            value={employerLocation}
            muted={!hasLocation}
          />
          <CardMetadataItem
            label="Remote DE"
            value={REMOTE_GERMANY_LABEL[item.remoteFromGermany]}
            muted={item.remoteFromGermany === 'unknown'}
          />
          <CardMetadataItem
            label="Languages"
            value={languages}
            muted={!hasLanguages}
          />
        </Stack>

        {signalSummary !== null && (
          <Typography
            variant="caption"
            color={item.blockers.length > 0 ? 'error.main' : 'warning.main'}
            sx={{ fontWeight: 500 }}
          >
            {signalSummary}
          </Typography>
        )}

        <Stack
          direction="row"
          spacing={0.75}
          useFlexGap
          onClick={(event) => {
            event.stopPropagation();
          }}
          sx={{ flexWrap: 'wrap', alignItems: 'center', pt: 0.25 }}
        >
          <Button
            variant="outlined"
            size="small"
            onClick={() => {
              onSelect(item.recordId);
            }}
            sx={{ display: { xs: 'inline-flex', lg: 'none' } }}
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

function EmptyStateCard({
  hasAnyItems,
  hasActiveFilters,
  decisionFilter,
  onResetFilters,
}: {
  readonly hasAnyItems: boolean;
  readonly hasActiveFilters: boolean;
  readonly decisionFilter: InboxDecisionFilter;
  readonly onResetFilters: () => void;
}) {
  if (!hasAnyItems) {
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

  if (decisionFilter === 'new' && !hasActiveFilters) {
    return (
      <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
        <Typography variant="h6" gutterBottom>
          All caught up!
        </Typography>
        <Typography variant="body2" color="text.secondary">
          There are no new vacancies left to review. Switch to Saved or All to
          revisit earlier decisions.
        </Typography>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
      <Typography variant="h6" gutterBottom>
        No vacancies match this filter
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Try adjusting the verdict, search query, or secondary filters above.
      </Typography>
      {hasActiveFilters && (
        <Button variant="outlined" size="small" onClick={onResetFilters}>
          Reset filters
        </Button>
      )}
    </Paper>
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
  initialRemoteFilter = 'all',
  initialSourceFilter = 'all',
  initialSearchQuery = '',
  initialSortOrder = 'recommended',
  initialSelectedRecordId = null,
  errorMessage = null,
  ownerEmail = null,
  authMode = null,
}: JobInboxProps) {
  const theme = useTheme();
  const isNarrowScreen = useMediaQuery(theme.breakpoints.down('lg'), {
    defaultMatches: false,
  });

  const [items, setItems] = useState<readonly InboxVacancyItem[]>(
    snapshot.items,
  );
  const [verdictFilter, setVerdictFilter] =
    useState<InboxVerdictFilter>(initialVerdictFilter);
  const [decisionFilter, setDecisionFilter] = useState<InboxDecisionFilter>(
    initialDecisionFilter,
  );
  const [remoteFilter, setRemoteFilter] =
    useState<InboxRemoteFilter>(initialRemoteFilter);
  const [sourceFilter, setSourceFilter] = useState<string>(initialSourceFilter);
  const [searchQuery, setSearchQuery] = useState<string>(initialSearchQuery);
  const [sortOrder, setSortOrder] = useState<InboxSortOrder>(initialSortOrder);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(
    initialSelectedRecordId,
  );
  const [savingRecordIds, setSavingRecordIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [feedback, setFeedback] = useState<DecisionFeedback | null>(null);

  const availableSources = useMemo(() => collectInboxSources(items), [items]);

  const filterState: InboxFilterState = useMemo(
    () => ({
      verdict: verdictFilter,
      decision: decisionFilter,
      remote: remoteFilter,
      source: sourceFilter,
      searchQuery,
      sort: sortOrder,
    }),
    [
      verdictFilter,
      decisionFilter,
      remoteFilter,
      sourceFilter,
      searchQuery,
      sortOrder,
    ],
  );

  const filteredItems = useMemo(
    () => applyInboxFiltersAndSort(items, filterState),
    [items, filterState],
  );

  const activeFilterCount =
    (verdictFilter !== 'all' ? 1 : 0) +
    (remoteFilter !== 'all' ? 1 : 0) +
    (sourceFilter !== 'all' ? 1 : 0) +
    (searchQuery.trim().length > 0 ? 1 : 0) +
    (sortOrder !== 'recommended' ? 1 : 0);

  const explicitSelectedItem =
    selectedRecordId === null
      ? null
      : (items.find((item) => item.recordId === selectedRecordId) ?? null);

  // On desktop Split View, always preview the first matching vacancy when none is selected.
  const splitViewItem =
    explicitSelectedItem ??
    (filteredItems.length > 0 ? filteredItems[0] : null);
  const activeDetailItem = splitViewItem ?? null;

  const activeFilteredIndex =
    activeDetailItem === null
      ? -1
      : filteredItems.findIndex(
          (item) => item.recordId === activeDetailItem.recordId,
        );
  const hasPrevious = activeFilteredIndex > 0;
  const hasNext =
    activeFilteredIndex >= 0 && activeFilteredIndex < filteredItems.length - 1;
  const positionLabel =
    activeFilteredIndex >= 0
      ? `${activeFilteredIndex + 1} / ${filteredItems.length}`
      : null;

  // Keep filter state and explicit selection in the URL so refresh preserves context.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const nextSearch = buildInboxSearchParams(filterState, selectedRecordId);
    const nextUrl =
      nextSearch.length > 0
        ? `${window.location.pathname}?${nextSearch}`
        : window.location.pathname;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [filterState, selectedRecordId]);

  function handleResetFilters(): void {
    setVerdictFilter('all');
    setRemoteFilter('all');
    setSourceFilter('all');
    setSearchQuery('');
    setSortOrder('recommended');
  }

  function handlePrevious(): void {
    if (hasPrevious) {
      const prev = filteredItems[activeFilteredIndex - 1];
      if (prev !== undefined) {
        setSelectedRecordId(prev.recordId);
      }
    }
  }

  function handleNext(): void {
    if (hasNext) {
      const next = filteredItems[activeFilteredIndex + 1];
      if (next !== undefined) {
        setSelectedRecordId(next.recordId);
      }
    }
  }

  async function handleDecisionChange(
    recordId: string,
    nextDecision: VacancyDecision,
    allowUndo = true,
  ): Promise<void> {
    const currentItem = items.find((item) => item.recordId === recordId);
    const previousDecision = currentItem?.decision;
    const wasActiveSelection =
      activeDetailItem !== null && activeDetailItem.recordId === recordId;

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
      if (wasActiveSelection && !isNarrowScreen) {
        setSelectedRecordId(
          resolveNextSelectionAfterDecision(
            filteredItems,
            recordId,
            nextDecision,
            decisionFilter,
          ),
        );
      } else if (
        wasActiveSelection &&
        nextDecision !== decisionFilter &&
        decisionFilter !== 'all'
      ) {
        setSelectedRecordId(null);
      }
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
    <Container component="main" maxWidth="xl" sx={{ py: { xs: 2, md: 2.5 } }}>
      <Stack spacing={1.75}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1.5}
          sx={{
            justifyContent: 'space-between',
            alignItems: { xs: 'flex-start', sm: 'center' },
          }}
        >
          <Stack
            direction="row"
            spacing={1.5}
            useFlexGap
            sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}
          >
            <Typography component="h1" variant="h5" sx={{ fontWeight: 700 }}>
              Job Inbox
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Preliminary screening review
            </Typography>
          </Stack>

          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ alignItems: 'center', flexWrap: 'wrap' }}
          >
            {ownerEmail !== null && (
              <Typography variant="caption" color="text.secondary">
                {ownerEmail}
                {authMode === 'mock' ? ' (mock)' : ''}
              </Typography>
            )}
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

        <Stack spacing={1.25}>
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
            direction={{ xs: 'column', lg: 'row' }}
            spacing={1.25}
            sx={{
              justifyContent: 'space-between',
              alignItems: { xs: 'stretch', lg: 'center' },
            }}
          >
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              sx={{ alignItems: 'center', flexWrap: 'wrap' }}
              role="group"
              aria-label="Filter vacancies by screening verdict"
            >
              <Typography variant="caption" color="text.secondary">
                Verdict:
              </Typography>
              {VERDICT_FILTER_OPTIONS.map((option) => {
                const count = applyInboxFiltersAndSort(items, {
                  ...filterState,
                  verdict: option.value,
                }).length;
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

            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1}
              useFlexGap
              sx={{ alignItems: { xs: 'stretch', sm: 'center' } }}
            >
              <TextField
                size="small"
                label="Search"
                placeholder="Title, company, location..."
                value={searchQuery}
                onChange={(event) => {
                  setSearchQuery(event.target.value);
                }}
                sx={{ minWidth: { sm: 220 } }}
              />
              <FormControl size="small" sx={{ minWidth: 145 }}>
                <InputLabel id="inbox-remote-filter-label">
                  Remote DE
                </InputLabel>
                <Select
                  labelId="inbox-remote-filter-label"
                  label="Remote DE"
                  value={remoteFilter}
                  onChange={(event) => {
                    setRemoteFilter(event.target.value);
                  }}
                >
                  <MenuItem value="all">Any</MenuItem>
                  <MenuItem value="allowed">Allowed</MenuItem>
                  <MenuItem value="unknown">Unknown</MenuItem>
                  <MenuItem value="not_allowed">Not allowed</MenuItem>
                </Select>
              </FormControl>
              {availableSources.length > 1 && (
                <FormControl size="small" sx={{ minWidth: 140 }}>
                  <InputLabel id="inbox-source-filter-label">Source</InputLabel>
                  <Select
                    labelId="inbox-source-filter-label"
                    label="Source"
                    value={sourceFilter}
                    onChange={(event) => {
                      setSourceFilter(event.target.value);
                    }}
                  >
                    <MenuItem value="all">All sources</MenuItem>
                    {availableSources.map((source) => (
                      <MenuItem key={source} value={source}>
                        {source}
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              )}
              <FormControl size="small" sx={{ minWidth: 145 }}>
                <InputLabel id="inbox-sort-label">Sort</InputLabel>
                <Select
                  labelId="inbox-sort-label"
                  label="Sort"
                  value={sortOrder}
                  onChange={(event) => {
                    setSortOrder(event.target.value);
                  }}
                >
                  <MenuItem value="recommended">Recommended</MenuItem>
                  <MenuItem value="newest">Newest first</MenuItem>
                </Select>
              </FormControl>
              {activeFilterCount > 0 && (
                <Button
                  variant="text"
                  size="small"
                  onClick={handleResetFilters}
                  sx={{ flexShrink: 0 }}
                >
                  Reset
                </Button>
              )}
            </Stack>
          </Stack>

          {snapshot.truncated && (
            <Typography variant="caption" color="text.secondary">
              Showing the most recent {snapshot.limit} ranked vacancies.
            </Typography>
          )}
        </Stack>

        {filteredItems.length === 0 ? (
          <EmptyStateCard
            hasAnyItems={items.length > 0}
            hasActiveFilters={activeFilterCount > 0}
            decisionFilter={decisionFilter}
            onResetFilters={handleResetFilters}
          />
        ) : (
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: '1fr',
                lg: 'minmax(360px, 40%) minmax(0, 1fr)',
              },
              gap: 2,
              alignItems: 'start',
            }}
          >
            <Stack
              spacing={1.25}
              sx={{
                maxHeight: { lg: 'calc(100vh - 210px)' },
                overflowY: { lg: 'auto' },
                pr: { lg: 0.75 },
                pb: { lg: 2 },
              }}
            >
              {filteredItems.map((item) => (
                <VacancyRow
                  key={item.recordId}
                  item={item}
                  selected={
                    activeDetailItem !== null &&
                    activeDetailItem.recordId === item.recordId
                  }
                  dimDismissed={
                    decisionFilter === 'all' && item.decision === 'dismissed'
                  }
                  isSaving={savingRecordIds.has(item.recordId)}
                  onSelect={setSelectedRecordId}
                  onDecisionChange={(recordId, decision) => {
                    void handleDecisionChange(recordId, decision);
                  }}
                />
              ))}
            </Stack>

            <Paper
              variant="outlined"
              sx={{
                display: { xs: 'none', lg: 'flex' },
                flexDirection: 'column',
                position: 'sticky',
                top: 16,
                height: 'calc(100vh - 210px)',
                minHeight: 460,
                overflow: 'hidden',
              }}
            >
              {activeDetailItem !== null && (
                <VacancyDetailsContent
                  item={activeDetailItem}
                  isSaving={savingRecordIds.has(activeDetailItem.recordId)}
                  onDecisionChange={(recordId, decision) => {
                    void handleDecisionChange(recordId, decision);
                  }}
                  positionLabel={positionLabel}
                  hasPrevious={hasPrevious}
                  hasNext={hasNext}
                  onPrevious={handlePrevious}
                  onNext={handleNext}
                />
              )}
            </Paper>
          </Box>
        )}
      </Stack>

      <VacancyDetailsDrawer
        item={explicitSelectedItem}
        open={isNarrowScreen && explicitSelectedItem !== null}
        onClose={() => {
          setSelectedRecordId(null);
        }}
        isSaving={
          explicitSelectedItem !== null &&
          savingRecordIds.has(explicitSelectedItem.recordId)
        }
        onDecisionChange={(recordId, decision) => {
          void handleDecisionChange(recordId, decision);
        }}
        positionLabel={positionLabel}
        hasPrevious={hasPrevious}
        hasNext={hasNext}
        onPrevious={handlePrevious}
        onNext={handleNext}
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

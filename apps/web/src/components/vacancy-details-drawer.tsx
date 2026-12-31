'use client';

import type {
  InboxRemoteFromGermany,
  InboxVacancyItem,
  VacancyDecision,
} from '@job-scout/core';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import Drawer from '@mui/material/Drawer';
import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { formatUtcDateTime } from '@/components/inbox-format';

export interface VacancyDetailsDrawerProps {
  readonly item: InboxVacancyItem | null;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly isSaving?: boolean;
  readonly onDecisionChange?: (
    recordId: string,
    decision: VacancyDecision,
  ) => void;
  readonly positionLabel?: string | null;
  readonly hasPrevious?: boolean;
  readonly hasNext?: boolean;
  readonly onPrevious?: () => void;
  readonly onNext?: () => void;
}

const VERDICT_LABEL: Record<InboxVacancyItem['verdict'], string> = {
  worth_exploring: 'Worth exploring',
  maybe: 'Maybe',
  skip: 'Skip',
};

const VERDICT_COLOR: Record<
  InboxVacancyItem['verdict'],
  'success' | 'warning' | 'default'
> = {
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

interface CopyFeedbackState {
  readonly recordId: string;
  readonly status: 'copied' | 'failed';
}

function formatRemoteFromGermany(value: InboxRemoteFromGermany): string {
  return REMOTE_GERMANY_LABEL[value];
}

function formatOptionalField(value: string | null): string {
  if (value === null || value.trim().length === 0) {
    return 'Not stated';
  }
  return value;
}

export function formatVacancyForJobFlow(item: InboxVacancyItem): string {
  const lines: string[] = [
    `Title: ${item.title}`,
    `Company: ${item.employerName}`,
    `Verdict: ${item.verdict}`,
    `Source: ${item.sourceName}`,
    `Employer location: ${formatOptionalField(item.employerLocation)}`,
    `Remote from Germany: ${formatRemoteFromGermany(item.remoteFromGermany)}`,
    `Stated languages: ${formatOptionalField(item.statedLanguages)}`,
    `External link: ${formatOptionalField(item.externalUrl)}`,
    '',
    'Model interpretation:',
    item.modelInterpretation,
  ];

  if (item.sourceQuotes.length > 0) {
    lines.push('', 'Verbatim source quotes:');
    for (const quote of item.sourceQuotes) {
      lines.push(`- "${quote}"`);
    }
  }

  if (item.blockers.length > 0) {
    lines.push('', 'Blockers:');
    for (const blocker of item.blockers) {
      lines.push(`- ${blocker}`);
    }
  }

  if (item.uncertainties.length > 0) {
    lines.push('', 'Uncertainties:');
    for (const uncertainty of item.uncertainties) {
      lines.push(`- ${uncertainty}`);
    }
  }

  return lines.join('\n');
}

function safeExternalHref(url: string | null): string | null {
  if (url === null || url.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function SourceQuotesList({
  recordId,
  quotes,
}: {
  readonly recordId: string;
  readonly quotes: readonly string[];
}) {
  if (quotes.length === 0) {
    return (
      <Typography variant="body2" color="text.secondary">
        No verbatim quote was extracted for this screening.
      </Typography>
    );
  }
  return (
    <List dense disablePadding>
      {quotes.map((quote, index) => (
        <ListItem key={`${recordId}-q-${index}`} disableGutters>
          <ListItemText
            primary={`"${quote}"`}
            slotProps={{
              primary: {
                variant: 'body2',
                sx: { fontStyle: 'italic' },
              },
            }}
          />
        </ListItem>
      ))}
    </List>
  );
}

function MetadataRow({
  label,
  value,
  muted = false,
  title,
}: {
  readonly label: string;
  readonly value: string;
  readonly muted?: boolean;
  readonly title?: string | undefined;
}) {
  return (
    <Typography variant="body2" title={title}>
      <Box component="span" sx={{ fontWeight: 600 }}>
        {label}:
      </Box>{' '}
      <Box
        component="span"
        sx={{ color: muted ? 'text.secondary' : 'text.primary' }}
      >
        {value}
      </Box>
    </Typography>
  );
}

function DrawerDecisionActions({
  recordId,
  decision,
  isSaving,
  onDecisionChange,
}: {
  readonly recordId: string;
  readonly decision: VacancyDecision;
  readonly isSaving: boolean;
  readonly onDecisionChange: (
    recordId: string,
    decision: VacancyDecision,
  ) => void;
}) {
  const saveVariant = decision === 'saved' ? 'contained' : 'outlined';
  const dismissVariant = decision === 'dismissed' ? 'contained' : 'text';
  const dismissColor = decision === 'dismissed' ? undefined : 'text.secondary';

  return (
    <Stack
      direction="row"
      spacing={1}
      useFlexGap
      sx={{ flexWrap: 'wrap', alignItems: 'center' }}
    >
      <Button
        variant={saveVariant}
        size="small"
        color="success"
        disabled={isSaving || decision === 'saved'}
        onClick={() => {
          onDecisionChange(recordId, 'saved');
        }}
      >
        Save
      </Button>
      <Button
        variant={dismissVariant}
        size="small"
        color="inherit"
        disabled={isSaving || decision === 'dismissed'}
        onClick={() => {
          onDecisionChange(recordId, 'dismissed');
        }}
        sx={{ color: dismissColor }}
      >
        Dismiss
      </Button>
      {decision !== 'new' && (
        <Button
          variant="text"
          size="small"
          disabled={isSaving}
          onClick={() => {
            onDecisionChange(recordId, 'new');
          }}
        >
          Reset to new
        </Button>
      )}
    </Stack>
  );
}

export function VacancyDetailsDrawer({
  item,
  open,
  onClose,
  isSaving = false,
  onDecisionChange,
  positionLabel = null,
  hasPrevious = false,
  hasNext = false,
  onPrevious,
  onNext,
}: VacancyDetailsDrawerProps) {
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState | null>(
    null,
  );

  const activeCopyStatus =
    item !== null && copyFeedback?.recordId === item.recordId
      ? copyFeedback.status
      : 'idle';

  const handleCopy = () => {
    if (item === null) {
      return;
    }
    const targetRecordId = item.recordId;
    navigator.clipboard
      .writeText(formatVacancyForJobFlow(item))
      .then(() => {
        setCopyFeedback({ recordId: targetRecordId, status: 'copied' });
      })
      .catch(() => {
        setCopyFeedback({ recordId: targetRecordId, status: 'failed' });
      });
  };

  const externalHref =
    item === null ? null : safeExternalHref(item.externalUrl);
  const disablePortal = typeof document === 'undefined';
  const showNavigation = onPrevious !== undefined || onNext !== undefined;

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      variant={disablePortal ? 'persistent' : 'temporary'}
      slotProps={{
        paper: {
          sx: {
            width: { xs: '100%', sm: 540 },
            maxWidth: '100vw',
            display: 'flex',
            flexDirection: 'column',
          },
        },
      }}
    >
      {item === null ? null : (
        <>
          <Box
            sx={{
              px: { xs: 2, sm: 3 },
              py: 1.5,
              borderBottom: 1,
              borderColor: 'divider',
              bgcolor: 'background.paper',
            }}
          >
            <Stack
              direction="row"
              spacing={1}
              sx={{ justifyContent: 'space-between', alignItems: 'center' }}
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
              </Stack>

              <Stack
                direction="row"
                spacing={0.5}
                sx={{ alignItems: 'center' }}
              >
                {showNavigation && (
                  <>
                    {positionLabel !== null && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ px: 0.75 }}
                      >
                        {positionLabel}
                      </Typography>
                    )}
                    <Button
                      variant="text"
                      size="small"
                      disabled={!hasPrevious}
                      onClick={onPrevious}
                      aria-label="Previous vacancy"
                    >
                      Prev
                    </Button>
                    <Button
                      variant="text"
                      size="small"
                      disabled={!hasNext}
                      onClick={onNext}
                      aria-label="Next vacancy"
                    >
                      Next
                    </Button>
                    <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />
                  </>
                )}
                <Button variant="text" size="small" onClick={onClose}>
                  Close
                </Button>
              </Stack>
            </Stack>
          </Box>

          <Box
            sx={{
              flex: 1,
              overflowY: 'auto',
              p: { xs: 2, sm: 3 },
            }}
          >
            <Stack spacing={2.5}>
              <Box>
                <Typography
                  component="h2"
                  variant="h5"
                  sx={{ fontWeight: 600 }}
                >
                  {item.title}
                </Typography>
                <Typography variant="subtitle1" color="text.secondary">
                  {item.employerName}
                </Typography>
              </Box>

              <Stack spacing={1.25}>
                <Stack
                  direction="row"
                  spacing={1}
                  useFlexGap
                  sx={{ flexWrap: 'wrap', alignItems: 'center' }}
                >
                  <Button variant="contained" size="small" onClick={handleCopy}>
                    Copy for JobFlow
                  </Button>
                  {externalHref !== null && (
                    <Link
                      href={externalHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      underline="hover"
                      variant="body2"
                      sx={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        px: 1,
                        fontWeight: 500,
                      }}
                    >
                      Open original posting
                    </Link>
                  )}
                </Stack>

                {onDecisionChange !== undefined && (
                  <DrawerDecisionActions
                    recordId={item.recordId}
                    decision={item.decision}
                    isSaving={isSaving}
                    onDecisionChange={onDecisionChange}
                  />
                )}
              </Stack>

              {activeCopyStatus === 'copied' && (
                <Alert
                  severity="success"
                  onClose={() => {
                    setCopyFeedback(null);
                  }}
                >
                  Copied formatted vacancy details for JobFlow.
                </Alert>
              )}
              {activeCopyStatus === 'failed' && (
                <Alert
                  severity="warning"
                  onClose={() => {
                    setCopyFeedback(null);
                  }}
                >
                  Clipboard access is unavailable in this browser context.
                </Alert>
              )}

              <Divider />

              <Stack spacing={0.75}>
                <MetadataRow
                  label="Employer location"
                  value={formatOptionalField(item.employerLocation)}
                  muted={
                    item.employerLocation === null ||
                    item.employerLocation.trim().length === 0
                  }
                />
                <MetadataRow
                  label="Remote from Germany"
                  value={formatRemoteFromGermany(item.remoteFromGermany)}
                  muted={item.remoteFromGermany === 'unknown'}
                />
                <MetadataRow
                  label="Languages"
                  value={formatOptionalField(item.statedLanguages)}
                  muted={
                    item.statedLanguages === null ||
                    item.statedLanguages.trim().length === 0
                  }
                />
                <MetadataRow label="Source" value={item.sourceName} />
                <MetadataRow
                  label="Published"
                  value={formatUtcDateTime(item.publishedAt)}
                  muted={item.publishedAt === null}
                  title={item.publishedAt ?? undefined}
                />
                <MetadataRow
                  label="Observed"
                  value={formatUtcDateTime(item.observedAt)}
                  title={item.observedAt}
                />
              </Stack>

              <Paper variant="outlined" sx={{ p: 2 }}>
                <Typography component="h3" variant="subtitle2" gutterBottom>
                  Model interpretation (screening rationale)
                </Typography>
                <Typography variant="body2" sx={{ maxWidth: '65ch' }}>
                  {item.modelInterpretation}
                </Typography>
              </Paper>

              <Paper variant="outlined" sx={{ p: 2 }}>
                <Typography component="h3" variant="subtitle2" gutterBottom>
                  Verbatim source quotes
                </Typography>
                <SourceQuotesList
                  recordId={item.recordId}
                  quotes={item.sourceQuotes}
                />
              </Paper>

              {item.blockers.length > 0 && (
                <Box>
                  <Typography component="h3" variant="subtitle2" gutterBottom>
                    Blockers
                  </Typography>
                  <List dense disablePadding>
                    {item.blockers.map((blocker, index) => (
                      <ListItem
                        key={`${item.recordId}-b-${index}`}
                        disableGutters
                      >
                        <ListItemText primary={blocker} />
                      </ListItem>
                    ))}
                  </List>
                </Box>
              )}

              {item.uncertainties.length > 0 && (
                <Box>
                  <Typography component="h3" variant="subtitle2" gutterBottom>
                    Uncertainties
                  </Typography>
                  <List dense disablePadding>
                    {item.uncertainties.map((uncertainty, index) => (
                      <ListItem
                        key={`${item.recordId}-u-${index}`}
                        disableGutters
                      >
                        <ListItemText primary={uncertainty} />
                      </ListItem>
                    ))}
                  </List>
                </Box>
              )}

              <Divider />

              <Box>
                <Typography component="h3" variant="subtitle2" gutterBottom>
                  Plain-text description
                </Typography>
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ whiteSpace: 'pre-wrap', maxWidth: '65ch' }}
                >
                  {formatOptionalField(item.descriptionText)}
                </Typography>
              </Box>
            </Stack>
          </Box>
        </>
      )}
    </Drawer>
  );
}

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
import Link from '@mui/material/Link';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useState } from 'react';
import { formatUtcDateTime } from '@/components/inbox-format';

export interface VacancyDetailsContentProps {
  readonly item: InboxVacancyItem;
  readonly onClose?: (() => void) | undefined;
  readonly isSaving?: boolean | undefined;
  readonly onDecisionChange?:
    ((recordId: string, decision: VacancyDecision) => void) | undefined;
  readonly positionLabel?: string | null | undefined;
  readonly hasPrevious?: boolean | undefined;
  readonly hasNext?: boolean | undefined;
  readonly onPrevious?: (() => void) | undefined;
  readonly onNext?: (() => void) | undefined;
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
    <Stack spacing={1}>
      {quotes.map((quote, index) => (
        <Box
          key={`${recordId}-q-${index}`}
          component="blockquote"
          sx={{
            m: 0,
            px: 1.5,
            py: 1,
            borderLeft: 3,
            borderColor: 'primary.main',
            bgcolor: 'action.hover',
            borderRadius: 1,
          }}
        >
          <Typography
            variant="body2"
            sx={{ fontStyle: 'italic', maxWidth: '65ch' }}
          >
            &ldquo;{quote}&rdquo;
          </Typography>
        </Box>
      ))}
    </Stack>
  );
}

function SignalCallout({
  recordId,
  heading,
  items,
  tone,
}: {
  readonly recordId: string;
  readonly heading: string;
  readonly items: readonly string[];
  readonly tone: 'error' | 'warning';
}) {
  if (items.length === 0) {
    return null;
  }
  const borderColor = tone === 'error' ? 'error.main' : 'warning.main';
  const keyPrefix = tone === 'error' ? 'b' : 'u';

  return (
    <Paper
      variant="outlined"
      sx={{
        p: 1.75,
        borderLeftWidth: 4,
        borderLeftStyle: 'solid',
        borderLeftColor: borderColor,
      }}
    >
      <Typography component="h3" variant="subtitle2" gutterBottom>
        {heading}
      </Typography>
      <List dense disablePadding>
        {items.map((entry, index) => (
          <ListItem
            key={`${recordId}-${keyPrefix}-${index}`}
            disableGutters
            sx={{ py: 0.25 }}
          >
            <ListItemText
              primary={entry}
              slotProps={{ primary: { variant: 'body2' } }}
            />
          </ListItem>
        ))}
      </List>
    </Paper>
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

function DetailDecisionActions({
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

export function VacancyDetailsContent({
  item,
  onClose,
  isSaving = false,
  onDecisionChange,
  positionLabel = null,
  hasPrevious = false,
  hasNext = false,
  onPrevious,
  onNext,
}: VacancyDetailsContentProps) {
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState | null>(
    null,
  );

  const activeCopyStatus =
    copyFeedback?.recordId === item.recordId ? copyFeedback.status : 'idle';

  const handleCopy = () => {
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

  const externalHref = safeExternalHref(item.externalUrl);
  const showNavigation = onPrevious !== undefined || onNext !== undefined;
  const hasLocation =
    item.employerLocation !== null && item.employerLocation.trim().length > 0;
  const hasLanguages =
    item.statedLanguages !== null && item.statedLanguages.trim().length > 0;

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
      }}
    >
      <Box
        sx={{
          px: { xs: 2, sm: 3 },
          py: 1.5,
          borderBottom: 1,
          borderColor: 'divider',
          bgcolor: 'background.paper',
          flexShrink: 0,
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

          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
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
              </>
            )}
            {onClose !== undefined && (
              <>
                {showNavigation && (
                  <Divider orientation="vertical" flexItem sx={{ mx: 0.5 }} />
                )}
                <Button variant="text" size="small" onClick={onClose}>
                  Close
                </Button>
              </>
            )}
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
        <Stack spacing={2.25}>
          <Box>
            <Typography component="h2" variant="h5" sx={{ fontWeight: 600 }}>
              {item.title}
            </Typography>
            <Typography variant="subtitle1" color="text.secondary">
              {item.employerName}
            </Typography>
          </Box>

          <Stack
            direction="row"
            spacing={1}
            useFlexGap
            sx={{ flexWrap: 'wrap', alignItems: 'center' }}
          >
            <Button variant="contained" size="small" onClick={handleCopy}>
              Copy for JobFlow
            </Button>
            {onDecisionChange !== undefined && (
              <DetailDecisionActions
                recordId={item.recordId}
                decision={item.decision}
                isSaving={isSaving}
                onDecisionChange={onDecisionChange}
              />
            )}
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
                Open original posting ↗
              </Link>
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

          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: {
                xs: '1fr',
                sm: 'repeat(2, minmax(0, 1fr))',
              },
              gap: 1,
            }}
          >
            <MetadataRow
              label="Employer location"
              value={formatOptionalField(item.employerLocation)}
              muted={!hasLocation}
            />
            <MetadataRow
              label="Remote from Germany"
              value={formatRemoteFromGermany(item.remoteFromGermany)}
              muted={item.remoteFromGermany === 'unknown'}
            />
            <MetadataRow
              label="Languages"
              value={formatOptionalField(item.statedLanguages)}
              muted={!hasLanguages}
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
          </Box>

          <SignalCallout
            recordId={item.recordId}
            heading="Blockers"
            items={item.blockers}
            tone="error"
          />

          <SignalCallout
            recordId={item.recordId}
            heading="Uncertainties"
            items={item.uncertainties}
            tone="warning"
          />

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

          <Divider />

          <Box>
            <Typography component="h3" variant="subtitle2" gutterBottom>
              Plain-text description
            </Typography>
            <Typography
              variant="body2"
              color="text.secondary"
              sx={{
                whiteSpace: 'pre-wrap',
                maxWidth: '68ch',
                lineHeight: 1.65,
              }}
            >
              {formatOptionalField(item.descriptionText)}
            </Typography>
          </Box>
        </Stack>
      </Box>
    </Box>
  );
}

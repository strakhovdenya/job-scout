'use client';

import type { InboxRemoteFromGermany, InboxVacancyItem } from '@job-scout/core';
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

export interface VacancyDetailsDrawerProps {
  readonly item: InboxVacancyItem | null;
  readonly open: boolean;
  readonly onClose: () => void;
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

const REMOTE_GERMANY_LABEL: Record<InboxRemoteFromGermany, string> = {
  allowed: 'Allowed',
  not_allowed: 'Not allowed',
  unknown: 'Unknown (not stated)',
};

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

export function VacancyDetailsDrawer({
  item,
  open,
  onClose,
}: VacancyDetailsDrawerProps) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>(
    'idle',
  );

  const handleCopy = () => {
    if (item === null) {
      return;
    }
    navigator.clipboard
      .writeText(formatVacancyForJobFlow(item))
      .then(() => {
        setCopyStatus('copied');
      })
      .catch(() => {
        setCopyStatus('failed');
      });
  };

  const externalHref =
    item === null ? null : safeExternalHref(item.externalUrl);
  const disablePortal = typeof document === 'undefined';

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      variant={disablePortal ? 'persistent' : 'temporary'}
      slotProps={{
        paper: {
          sx: {
            width: { xs: '100%', sm: 520 },
            maxWidth: '100vw',
            p: { xs: 2, sm: 3 },
          },
        },
      }}
    >
      {item === null ? null : (
        <Stack spacing={2.5}>
          <Stack
            direction="row"
            spacing={1}
            sx={{ justifyContent: 'space-between', alignItems: 'center' }}
          >
            <Chip
              label={VERDICT_LABEL[item.verdict]}
              color={VERDICT_COLOR[item.verdict]}
              size="small"
            />
            <Button variant="text" size="small" onClick={onClose}>
              Close
            </Button>
          </Stack>

          <Box>
            <Typography component="h2" variant="h5" sx={{ fontWeight: 600 }}>
              {item.title}
            </Typography>
            <Typography variant="subtitle1" color="text.secondary">
              {item.employerName}
            </Typography>
          </Box>

          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
            <Button variant="contained" onClick={handleCopy}>
              Copy for JobFlow
            </Button>
            {externalHref !== null && (
              <Link
                href={externalHref}
                target="_blank"
                rel="noopener noreferrer"
                underline="hover"
                sx={{ display: 'inline-flex', alignItems: 'center', px: 1 }}
              >
                Open original posting
              </Link>
            )}
          </Stack>

          {copyStatus === 'copied' && (
            <Alert
              severity="success"
              onClose={() => {
                setCopyStatus('idle');
              }}
            >
              Copied formatted vacancy details for JobFlow.
            </Alert>
          )}
          {copyStatus === 'failed' && (
            <Alert
              severity="warning"
              onClose={() => {
                setCopyStatus('idle');
              }}
            >
              Clipboard access is unavailable in this browser context.
            </Alert>
          )}

          <Divider />

          <Stack spacing={1}>
            <Typography variant="body2">
              <strong>Employer location:</strong>{' '}
              {formatOptionalField(item.employerLocation)}
            </Typography>
            <Typography variant="body2">
              <strong>Remote from Germany:</strong>{' '}
              {formatRemoteFromGermany(item.remoteFromGermany)}
            </Typography>
            <Typography variant="body2">
              <strong>Languages:</strong>{' '}
              {formatOptionalField(item.statedLanguages)}
            </Typography>
            <Typography variant="body2">
              <strong>Source:</strong> {item.sourceName}
            </Typography>
            <Typography variant="body2">
              <strong>Published:</strong>{' '}
              {formatOptionalField(item.publishedAt)}
            </Typography>
            <Typography variant="body2">
              <strong>Observed:</strong> {item.observedAt}
            </Typography>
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
                  <ListItem key={`${item.recordId}-b-${index}`} disableGutters>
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
                  <ListItem key={`${item.recordId}-u-${index}`} disableGutters>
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
      )}
    </Drawer>
  );
}

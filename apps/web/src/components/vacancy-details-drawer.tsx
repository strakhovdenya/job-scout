'use client';

import type { InboxVacancyItem, VacancyDecision } from '@job-scout/core';
import Drawer from '@mui/material/Drawer';
import { VacancyDetailsContent } from '@/components/vacancy-details-content';

export { formatVacancyForJobFlow } from '@/components/vacancy-details-content';

export interface VacancyDetailsDrawerProps {
  readonly item: InboxVacancyItem | null;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly isSaving?: boolean | undefined;
  readonly onDecisionChange?:
    ((recordId: string, decision: VacancyDecision) => void) | undefined;
  readonly positionLabel?: string | null | undefined;
  readonly hasPrevious?: boolean | undefined;
  readonly hasNext?: boolean | undefined;
  readonly onPrevious?: (() => void) | undefined;
  readonly onNext?: (() => void) | undefined;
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
            width: { xs: '100%', sm: 540 },
            maxWidth: '100vw',
            display: 'flex',
            flexDirection: 'column',
          },
        },
      }}
    >
      {item === null ? null : (
        <VacancyDetailsContent
          item={item}
          onClose={onClose}
          isSaving={isSaving}
          onDecisionChange={onDecisionChange}
          positionLabel={positionLabel}
          hasPrevious={hasPrevious}
          hasNext={hasNext}
          onPrevious={onPrevious}
          onNext={onNext}
        />
      )}
    </Drawer>
  );
}

import { Select } from '@backstage/ui';
import { firstOfEach } from './keys';

/** A selectable reporting period. */
export interface Period {
  id: string;
  label: string;
}

/** Default periods of the suite dashboards; ids are opaque to the component. */
export const DEFAULT_PERIODS: Period[] = [
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: '90d', label: 'Last 90 days' },
  { id: 'mtd', label: 'Month to date' },
];

/** Period picker shared by the suite dashboards. */
export function PeriodSelector(props: {
  value: string;
  onChange: (id: string) => void;
  periods?: Period[];
  label?: string;
}) {
  const periods = props.periods ?? DEFAULT_PERIODS;
  return (
    <Select
      label={props.label ?? 'Period'}
      options={firstOfEach(periods, p => p.id).map(p => ({ value: p.id, label: p.label }))}
      value={props.value}
      onChange={key => props.onChange(String(key))}
      style={{ width: '100%', maxWidth: 240 }}
    />
  );
}

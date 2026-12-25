/**
 * Frontend library of gcp-core (SUITE §4): shared components and theme tokens of the suite.
 *
 * @packageDocumentation
 */
export { gcpSuiteTokens, cssVar, type RagStatus } from './theme';
export { gcpCoreApiRef, GcpCoreClient, type GcpCoreApi } from './api';
export { StatusChip } from './components/StatusChip';
export { ShadowModeBadge } from './components/ShadowModeBadge';
export { KpiTile } from './components/KpiTile';
export { EmptyState } from './components/EmptyState';
export { PeriodSelector, DEFAULT_PERIODS, type Period } from './components/PeriodSelector';
export { CsvExportButton } from './components/CsvExportButton';
export { AuditLogTable } from './components/AuditLogTable';
export { ProjectPicker } from './components/ProjectPicker';
export { BreakableText } from './components/BreakableText';
export { RequiredSelect } from './components/RequiredSelect';

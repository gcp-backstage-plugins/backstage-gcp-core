import type { ProjectAccessLevel } from './access';

/** A GCP project the signed-in user may see, with the level and the source of that access (spec §3.1). */
export interface ScopedGcpProject {
  projectId: string;
  projectNumber?: string;
  displayName: string;
  /** e.g. dev | staging | prod, from a label or the catalog; opaque string. */
  environment?: string;
  folderId?: string;
  /** Every ancestor folder id, nearest first (optional; used by the folder scope guard). */
  ancestorFolderIds?: string[];
  billingAccountId?: string;
  labels: Record<string, string>;
  accessLevel: ProjectAccessLevel;
  /** e.g. "gcp-iam", "cloud-identity-group", "backstage-catalog", "simulated". */
  accessSource: string;
  /** Accountable owner e-mails, for notifications. */
  owners?: string[];
}

/**
 * Whether a person is still active. `inactive` comes only from a successful lookup that names the account and says
 * so; an outage, an unknown account or a missing field is `unknown`. Never reduce it to a boolean: use
 * `isConfirmedInactive` / `isConfirmedActive`.
 */
export type DirectoryActivity = 'active' | 'inactive' | 'unknown';

/** A person of the adopter's directory (HR system, IdP, catalog). Keys are lowercased e-mails. */
export interface DirectoryAccount {
  email: string;
  displayName?: string;
  /** `inactive` for a leaver or a suspended account the directory names; `unknown` when it cannot say. */
  activity: DirectoryActivity;
  managerEmail?: string;
  /** Free attributes (department, cost centre, role code…); names are configuration, never hard-coded. */
  attributes: Record<string, string>;
}

/** ITSM recording input (spec §3.2). */
export interface ItsmRecordInput {
  /** e.g. "gcp-api-allowlist" | "gcp-spend-protection". */
  plugin: string;
  /** e.g. "api.toggle" | "budget.update" | "hardcap.trigger". */
  action: string;
  actorEmail: string;
  projectId: string;
  summary: string;
  details: Record<string, unknown>;
  /** e.g. a GitLab MR or GitHub PR URL. */
  externalUrl?: string;
}

/** Outcome of an ITSM record: the ticket reference when one was created. */
export interface ItsmRecordResult {
  ticketKey?: string;
  ticketUrl?: string;
  status: 'recorded' | 'skipped' | 'failed';
  error?: string;
  /** Non-fatal problems after the ticket was created (e.g. the optional transition failed). */
  warnings?: string[];
}

/** CI/CD status of a GitOps change request. */
export type PipelineState = 'pending' | 'running' | 'success' | 'failed' | 'canceled' | 'unknown';

/** Identifies an opened merge or pull request across providers. */
export interface GitOpsChangeRequestRef {
  /** Repository path (`group/project` on GitLab, `owner/repo` on GitHub). */
  repository: string;
  /** MR iid (GitLab) or PR number (GitHub), as a string. */
  id: string;
  url: string;
  branch: string;
}

/** Outcome of a GitOps change: opened, nothing to change, or skipped in shadow mode. */
export interface GitOpsChangeResult {
  /** `opened`: MR/PR created; `no_change`: the mutation changed nothing; `shadow_skip`: shadow mode, nothing written. */
  status: 'opened' | 'no_change' | 'shadow_skip';
  changeRequest?: GitOpsChangeRequestRef;
  /** The files as they would be written (always set, also in shadow mode, for previews). */
  files: Array<{ path: string; before?: string; after: string | null }>;
  /** Non-fatal problems after the change request was opened (e.g. labels not applied). */
  warnings?: string[];
  /**
   * Set only when auto-merge was asked for and the change request was opened (or `not_allowed`). `enabled`: the forge
   * accepted to merge it once its own rules are met, or has merged it after the request. `already_set`,
   * `already_merged`: somebody else had done it; nothing was asked or taken (a warning says so).
   * `unsupported_or_blocked`: it stays open for a manual merge. `unknown`: a merge is in progress, or the forge did not
   * confirm and the state could not be settled, so it may or may not merge (check the change request). `not_allowed`:
   * the operator switch is off for this environment, the forge was not asked.
   */
  autoMerge?: 'enabled' | 'already_set' | 'already_merged' | 'unsupported_or_blocked' | 'unknown' | 'not_allowed';
}

/** CI pipeline state of a change request, normalised across providers. */
export interface PipelineStatus {
  state: PipelineState;
  url?: string;
  /** Raw provider status, for display. */
  raw?: string;
}

/** A notification to people (SUITE §4 notify). */
export interface NotificationMessage {
  /** Lowercased e-mails. */
  to: string[];
  cc?: string[];
  subject: string;
  /** Plain-text body; providers that support it may use `html`. */
  text: string;
  html?: string;
  /** HTTPS link to the relevant page; empty = no link. */
  link?: string;
  /** Free topic for grouping (`gca.reclaim`, `spend.alert`…). */
  topic?: string;
  severity?: 'normal' | 'high' | 'critical';
}

/**
 * Why a notification was `skipped` (SUITE.md §4 notify): `shadow` = held back by the shadow write boundary;
 * `no-recipient` = live, but nobody could be reached (no address passed the e-mail check, no catalog user);
 * `log-only` = the `log` mode, which never delivers. A consumer reads a missing or unknown value as "no reason given"
 * (an older gcp-core or a provider override), so new values can be added without breaking it.
 */
export type NotificationSkipReason = 'shadow' | 'no-recipient' | 'log-only';

/** Outcome of a notification send, per provider. */
export interface NotificationResult {
  status: 'sent' | 'skipped' | 'failed';
  provider: string;
  /** Only with `skipped`: why nothing was delivered. Optional: providers written before it leave it out. */
  reason?: NotificationSkipReason;
  error?: string;
  /** Recipients that could not be reached by this provider (e.g. no catalog user); a count, never the addresses. */
  unmatchedRecipients?: number;
  /** Non-fatal problems after the send (e.g. the audit row could not be stored). */
  warnings?: string[];
}

/** Row of an append-only `<prefix>_audit_log` table (SUITE §5 "Audit"). */
export interface AuditEntry {
  id?: number;
  occurredAt?: Date;
  actor: string;
  action: string;
  target: string;
  reason?: string;
  ticketRef?: string;
  dryRun: boolean;
  details?: Record<string, unknown>;
}

/** Origin of an outbound call (SUITE §5 "Telemetry"). */
export type TelemetryOrigin = 'UX' | 'JOB' | 'ADMIN';
/** Result class of an outbound call, for the 10-day call telemetry. */
export type TelemetryOutcome = 'ok' | 'error' | 'shadow_skip';

/** One outbound call as recorded in telemetry; never carries a token or payload. */
export interface TelemetryEvent {
  target: string;
  operation: string;
  origin: TelemetryOrigin;
  durationMs: number;
  outcome: TelemetryOutcome;
  occurredAt?: Date;
}

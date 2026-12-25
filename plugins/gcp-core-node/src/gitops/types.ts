import type {
  GitOpsChangePreview,
  GitOpsChangeRequestRef,
  GitOpsChangeResult,
  PipelineStatus,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';

/**
 * A deterministic change of one file (spec §3.3). `apply` receives the current content (undefined when the file
 * does not exist) and returns the new content, `null` to delete the file, or the same string for no change. It
 * must be pure: same input, same output.
 */
export interface FileMutation {
  path: string;
  apply(current: string | undefined): string | null;
}

/** What a plugin asks for: one branch, one commit of all mutations, one change request. */
export interface GitOpsChangeRequestInput {
  /** `group/project` (GitLab) or `owner/repo` (GitHub). */
  repository: string;
  /** Target branch; default: the provider's `defaultBranch`. */
  baseBranch?: string;
  /** Branch to create; must not exist. */
  branch: string;
  title: string;
  description: string;
  commitMessage?: string;
  mutations: FileMutation[];
  labels?: string[];
  /**
   * Lowercased e-mail of the requester, written in the description and the audit, never as a commit author. Written
   * byte for byte, except a part a forge reads as a reference (helpers/trustedFields, writtenValue); a value outside
   * the strict e-mail format of helpers/trustedFields is refused (INVALID_REQUEST).
   */
  actorEmail: string;
  /**
   * Optional project id the change is about: checked like `actorEmail`, then left intact where it appears in the
   * title, commit message and description (user text around it is neutralised). Without it, a project id in the
   * title is treated as user text.
   */
  projectId?: string;
  /**
   * Ask the forge to merge the change request once its own approval and pipeline rules are met (default false). Ask it
   * only for a low-risk change: when the forge has no rule that holds it, a person may never review it. Honoured only
   * when the operator allows `environment` (`gcpCore.gitops.autoMerge.environments`).
   */
  autoMerge?: boolean;
  /**
   * The environment the change is about, matched exactly against the operator's list; required for `autoMerge`. It is
   * what the plugin declares: gcp-core does not compare it with the files changed.
   */
  environment?: string;
  /**
   * What the caller read before deciding on the change: path → `version` of `readFileVersion`, or `null` for a file
   * that was absent. If one of these files is not that any more on the target branch, nothing is written and the call
   * fails with CONFLICT (`details.reason: 'file_moved'`, `details.paths`): read again and start over. A file only
   * read (not written) can be named too. A change of the branch that leaves these files alone is not a conflict.
   *
   * Without it, a mutation built from an earlier read (`replaceFileMutation`, for one) can undo what was merged since,
   * with no conflict: **unsafe with auto-merge**, which is therefore asked only when every file in `mutations` is named.
   * A provider you override must honour this field and say so (`honoursExpectedVersions`).
   */
  expectedVersions?: Record<string, string | null>;
}

/** A file read with its version. */
export interface GitOpsFileVersion {
  content: string;
  /** Full SHA of the last commit that changed the file. */
  commitSha: string;
  /**
   * Opaque version of this content, to give back in `expectedVersions` (the built-in providers give the git blob id:
   * GitLab `blob_id`, GitHub `sha` of the contents API). Absent from a provider that gives none.
   */
  version?: string;
}

/**
 * GitOps engine shared by plugins that change IaC instead of clicking (spec §3.3): branch, commit, MR/PR, pipeline
 * status. Implementations go through the shadow-write boundary: in shadow mode they read and plan, never write.
 */
export interface GcpGitOpsProvider {
  readonly id: string;
  /**
   * Set by a provider of the adopter whose `openChangeRequest` refuses a file that moved and writes on the very commit
   * it compared (`expectedVersions`). Without it, gcp-core compares the versions itself before calling it, never asks
   * it for auto-merge, and warns. Not needed for the built-in providers.
   *
   * On `GcpCoreService.gitops` it is always a boolean, `true` for a built-in provider too: a plugin reads `false` as
   * "auto-merge is not asked". `true` does not say that it will be: the other conditions of `autoMerge` still hold. An
   * absent value there (an earlier gcp-core-node) says nothing: do not announce an auto-merge from it. It is not
   * enumerable there, so a copy (`{ ...service.gitops }`) does not carry it: read it on the service's provider.
   */
  readonly honoursExpectedVersions?: boolean;
  /** File content at `ref` (default branch when omitted), undefined when absent. */
  readFile(repository: string, path: string, ref?: string): Promise<string | undefined>;
  /**
   * File content plus the SHA of the last commit that changed it at `ref` (a stable version for caches and catalogs),
   * undefined when absent. GitLab: `last_commit_id` of the Repository files API; GitHub: the first commit of
   * `GET /repos/{owner}/{repo}/commits?path=…&sha=…`.
   */
  readFileVersion(repository: string, path: string, ref?: string): Promise<GitOpsFileVersion | undefined>;
  /**
   * The built-in providers never replace a symbolic link nor write through one: a change of its content
   * (`details.reason: 'symlink'`), or anything under a linked directory (`'linked_directory'`), is refused
   * (INVALID_REQUEST, `details.paths`); a deletion of the link removes the link only. Every refusal carries a
   * `details.reason` (`GitOpsRefusalReason`), and shadow mode announces the same ones.
   */
  openChangeRequest(input: GitOpsChangeRequestInput): Promise<GitOpsChangeResult>;
  /**
   * What `openChangeRequest` would do or refuse, **from reads alone**: nothing is written whatever the shadow switches
   * say and however the service was composed. The same answer in shadow mode and live. Never throws for a refusal
   * (`status: 'refused'`, `refusal.reason`); `notChecked` says what no read can tell.
   *
   * The built-in providers have it (read calls only, by construction). A provider of the adopter may have none: it is
   * then absent, on `GcpCoreService.gitops` too, and is **never made up from `openChangeRequest`**. One that writes its
   * own answers for what its method does. Not enumerable on the built-ins and on the service: a copy does not carry it.
   */
  previewChangeRequest?(input: GitOpsChangeRequestInput): Promise<GitOpsChangePreview>;
  getChangeRequestState(ref: GitOpsChangeRequestRef): Promise<'open' | 'merged' | 'closed'>;
  getPipelineStatus(ref: GitOpsChangeRequestRef): Promise<PipelineStatus>;
}

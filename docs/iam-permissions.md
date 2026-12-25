# IAM permissions of gcp-core

Public contract (D12). gcp-core reads; writes are made by the suite plugins, through `shadowWrite()` (gcp-core's own client writes included), with the roles
each plugin documents in its own `docs/iam-permissions.md`. Grant only what the modes you enabled need. The identity is
the Backstage backend's service account, through Workload Identity Federation or an attached service account
(Application Default Credentials, [ADC](https://docs.cloud.google.com/docs/authentication/application-default-credentials));
never a key file. Terraform: [`templates/terraform/`](../templates/terraform/main.tf).

| When | Permission (role) | On | Why | Source |
|---|---|---|---|---|
| Always with `clients.mode: google` and a `quotaProject` | `serviceusage.services.use` (`roles/serviceusage.serviceUsageConsumer`) | the quota project | Bill API quota to that project (`x-goog-user-project`) | [Set the quota project](https://docs.cloud.google.com/docs/quotas/set-quota-project) |
| `accessResolver` uses `gcp-iam` | `cloudasset.assets.searchAllIamPolicies`, `cloudasset.assets.searchAllResources` (`roles/cloudasset.viewer`) | the organization or the folders of `gcpIam.searchScope` | Find the projects where the user or their groups hold a read or configure role | [Cloud Asset Inventory access control](https://docs.cloud.google.com/asset-inventory/docs/access-control) |
| `clients.mode: google` (project inventory: `projects.search`, `folders.search`, used by every real resolver) | `resourcemanager.projects.get`, `resourcemanager.folders.get` (`roles/browser`) | the organization or the folders in scope | Project ids, display names, labels, folder ancestry for inheritance and the scope guard; a project or folder the identity cannot see is left out | [projects.search](https://docs.cloud.google.com/resource-manager/reference/rest/v3/projects/search), [folders.search](https://docs.cloud.google.com/resource-manager/reference/rest/v3/folders/search), [Resource Manager roles](https://docs.cloud.google.com/resource-manager/docs/access-control-proj) |
| `accessResolver` uses `cloud-identity-group`, or `gcp-iam` with group bindings, and `expandGroups` is true (default) | Read group memberships (Cloud Identity Groups API `searchTransitiveGroups`, `checkTransitiveMembership`): the backend identity is made **Manager of the target groups only**, no admin role (operator decision, 2026-12-06, #17) | the groups that grant access | Expand the user's groups transitively; Cloud Identity is the only proof of membership (catalog Group e-mails count only with `trustCatalogGroups: true`) | [Cloud Identity Groups API setup](https://docs.cloud.google.com/identity/docs/how-to/setup), [searchTransitiveGroups](https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/searchTransitiveGroups) — **edition**: Google documents `searchTransitiveGroups` as available only to Google Workspace Enterprise and Cloud Identity Premium; on other editions the call is refused and gcp-core stops with `CONFIG_INVALID`: set `expandGroups: false`. To verify: that group Manager is enough for these two read methods (#17) |
| A suite plugin uses `clients.cloudIdentityGroups.lookupMember` | Read group memberships (`groups.lookup`, `groups.memberships.lookup`, then `groups.memberships.get` for an expiry or `groups.memberships.list` to confirm an absence); OAuth scope `cloud-identity.groups.readonly` or `cloud-platform`: the backend identity is made **Manager of the target groups only**, as above | the groups looked into | Tell whether one account is a direct member without listing the group. Without the right the answer is `unknown`, never `absent`. To verify on a real group: what Google answers for an account that is not a member, and for an alias | [memberships.lookup](https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/lookup), [memberships.list](https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/list), [memberships.get](https://docs.cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/get) |
| A suite plugin uses `clients.serviceUsage` reads | `serviceusage.services.list`, `serviceusage.services.get` (`roles/serviceusage.serviceUsageViewer`) | the projects in scope | List enabled APIs | [Service Usage access control](https://docs.cloud.google.com/service-usage/docs/access-control) |
| A suite plugin uses `clients.bigQuery` | `bigquery.jobs.create` (`roles/bigquery.jobUser`) on the job project; `bigquery.tables.getData` (`roles/bigquery.dataViewer`) on the datasets read | the job project; the datasets | Run read-only parameterised queries (usage, billing export) | [BigQuery IAM roles](https://docs.cloud.google.com/bigquery/docs/access-control) |

## Google Workspace directory (`directory.mode: google-workspace`)

These rights are Google Workspace (or Cloud Identity) admin rights, not Google Cloud IAM roles.

| What | Where | Why | Source |
|---|---|---|---|
| A custom admin role with **Admin API privileges > Users > Read**, nothing else, assigned to the backend **service account itself**, on all organizational units | Admin console, Account > Admin roles > Assign service accounts (super administrator) | `users.get`, `users.list?showDeleted=true` | [Create access credentials](https://developers.google.com/workspace/guides/create-credentials), [Assign specific admin roles](https://knowledge.workspace.google.com/admin/users/assign-specific-admin-roles): any role except Super Admin can be assigned to a service account |
| OAuth scope `https://www.googleapis.com/auth/admin.directory.user.readonly`, requested by gcp-core | the token | the only scope used | [users.get](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/get), [users.list](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/list) |
| Admin SDK API enabled | the quota project (or the service account's project) | the API called | [Directory API](https://developers.google.com/workspace/admin/directory/reference/rest) |
| Only with `googleWorkspace.serviceAccount`: `roles/iam.serviceAccountTokenCreator` for the runtime identity **on that account only** | IAM of the service account; IAM Service Account Credentials API enabled | `generateAccessToken` with the directory scope | [generateAccessToken](https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken) |

Domain-wide delegation is **not** used: it lets the service account impersonate any user, super administrators
included, and Google's [best practices](https://docs.cloud.google.com/iam/docs/best-practices-service-accounts) say to
avoid it when the service account can do the task itself. No key file either. To verify on a real account: that the
custom role above is enough for the two methods, the deleted users included.

## GitOps auto-merge (`gitops.autoMerge.environments`, off by default)

Only for the environments listed. The token is the one that opens the change requests; what auto-merge adds:

| Forge | Permission | Why |
|---|---|---|
| GitLab | the token's identity may merge into the target branch (protected branch, **Allowed to merge**); scope `api` | [`PUT …/merge_requests/:iid/merge`](https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request), plus reading [the version](https://docs.gitlab.com/api/version/) and, when the merge call is not confirmed, [cancelling it](https://docs.gitlab.com/api/merge_requests/#cancel-merge-when-pipeline-succeeds-deprecated) |
| GitHub | write access to the repository (**Contents** and **Pull requests**: read and write); **Metadata**: read | [`enablePullRequestAutoMerge`](https://docs.github.com/en/graphql/reference/mutations#enablepullrequestautomerge) and [the rules of the base branch](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch); when not confirmed, [`disablePullRequestAutoMerge`](https://docs.github.com/en/graphql/reference/mutations#disablepullrequestautomerge) |

Do not give the token a role that may bypass approval rules or rulesets: auto-merge needs none.

## LDAP directory (`directory.mode: ldap`)

No Google Cloud permission. A **read-only** bind account that can search `baseDn` (and `departed.baseDn`) and read
only the mapped attributes and the filtered ones; it must see **every** person, or the ones it cannot see read as not
found. Its password comes from an environment variable (`bindPassword`, secret). Network: the LDAPS port (636) or the
LDAP port (389, StartTLS) from the backend to the server.

Not needed by gcp-core: any `setIamPolicy`, any write on projects, any key creation. Third-party systems (Jira, GitLab,
GitHub, the HTTP directory, SMTP) use the tokens of `templates/app-config.example.yaml`, from environment variables;
give each the narrowest scope its mode needs (for example a GitLab project access token with `api` on the GitOps
repository only).

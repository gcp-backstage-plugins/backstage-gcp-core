# CI templates

gcp-core itself needs no adopter CI job: it reads Google APIs at runtime. The templates here verify the adopter's
`gcpCore` configuration and Terraform IAM in their own Backstage repository, keyless (Workload Identity Federation
bound to one protected branch, to the repository's or project's numeric id, and to the workflow or the push pipeline
that applies), with actions pinned by SHA. Both GitLab
and GitHub are provided (SUITE.md §6).

- `gitlab/gcp-core-iam.gitlab-ci.yml`: `terraform validate` of `templates/terraform/` on merge requests, without a
  credential; `apply` on a push to the protected default branch, with GitLab OIDC (`id_tokens`) and a WIF provider.
- `github/gcp-core-iam.yml`: the same with `google-github-actions/auth`.

Replace every `<...>` placeholder in your repository. Sibling plugins ship the jobs they need (exports, GitOps
targets) in their own `templates/ci/`.

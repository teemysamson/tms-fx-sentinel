# Production deployment security

TMS FX SENTINEL production deployments must use the manually dispatched GitHub Actions workflow at `.github/workflows/deploy-production.yml`.

## Required GitHub configuration

1. Open **Settings → Environments → New environment** and create `production`.
2. Configure **Required reviewers** for the environment. Add the repository owner (and a second trusted reviewer if available), enable prevention of self-review if a second reviewer exists, and restrict deployment branches to `main` only.
3. Add these **environment secrets** to `production`:
   - `CLOUDFLARE_API_TOKEN`: a dedicated Cloudflare API token with Workers Editor access scoped to the existing `tms-fx-sentinel` Worker only. Do not use the Global API Key or a broad account token.
   - `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account ID for the production Worker.
4. Remove or rotate any old, broad Cloudflare API tokens used for manual deployments or local Wrangler authentication. Do not put token values in source, chat, workflow files, or repository variables.
5. In Cloudflare, confirm there is no Workers Builds connection or deploy hook for this Worker that bypasses the reviewed GitHub workflow. Any future CI deploy integration must use the same reviewed main branch and approval gate.

## Deployment controls implemented in the workflow

- Manual `workflow_dispatch` only; no push, pull-request, tag, or schedule deployment trigger.
- Deployment is refused unless the selected ref is `main`.
- The full syntax and Node test suite must pass before the deploy job starts.
- The production job uses the GitHub `production` environment, so configured reviewer approval and environment branch restrictions are enforced by GitHub.
- The deploy job checks out the same immutable commit SHA that passed validation.
- GitHub token permissions are read-only; the Cloudflare credential is only exposed to the deployment action.
- A concurrency lock prevents overlapping production deploys.
- Third-party GitHub Actions are pinned to full commit SHAs.

## Important

The workflow intentionally fails closed until the two environment secrets exist. The `production` environment must be configured with required reviewers and a main-only branch restriction in GitHub Settings; creating the workflow alone does not create those protection rules.

A Cloudflare API token scoped to the Worker is still a deployment credential. Keep it only in the protected GitHub environment and rotate it immediately if it is exposed.

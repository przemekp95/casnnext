# Deployment workflow contract

This document describes checked-in workflow behavior. It does not record a
deployment, published artifact, reachable service, or production acceptance.

## CI and artifact workflow

`.github/workflows/docker.yml` runs on pushes to `main` and `dev`, matching
`v*` tags, and pull requests to `main` or `dev`.

- The `quality` job runs the lifecycle-safe preflight, lint and quality policy.
- The `test` job runs migrations in its MySQL test service along with type and
  content checks, integration and E2E tests. `coverage` runs the unit suite.
- `snapshot-roundtrip` rehearses encrypted export and restoration of synthetic
  data. `dependency-audit` audits the root npm lockfile in parallel.
- `directus-smoke` runs `npm run directus:smoke` with the pinned Directus image.
- `build-and-push` gates releases on all these checks and, for pull requests,
  on the `pr-images` build. Same-repository PRs targeting `main` publish
  candidate images as described below. Other PRs only build the images.
- Directus is not built or published by this workflow. Compose uses the pinned
  upstream Directus image.

`.github/workflows/release.yml` creates a GitHub Release for a `v*.*.*` tag.
It has no deployment job. Its release text must not be treated as runtime or
production evidence.

## Manual deployment workflow

`.github/workflows/deploy.yml` runs only through `workflow_dispatch`. Its
required inputs are:

- `environment`: `production` or `staging`;
- `app_image`: `ghcr.io/...@sha256:...`;
- `nginx_image`: `ghcr.io/...@sha256:...`;
- `app_revision`: the full 40-hex Git revision matching the workflow ref and
  both image OCI revision labels.

Before its deployment path, the workflow reruns application and Directus smoke
checks, rejects invalid immutable artifact inputs, pulls the supplied app and
Nginx digests, and checks their OCI revision labels. With `DEPLOY_HOST`, it
uses SSH to fetch the supplied revision and securely execute that revision's
`scripts/deploy/remote-deploy.sh`. Staging uses Compose readiness checks and
probes the exact revision inside the app container. Production uses the rolling
path below. A failed release remains a failed workflow after a successful
rollback. Database or Directus recovery has its own procedure in
`deployment-reconciliation.md`.

`npm run deploy:policy` mechanically rejects application migration commands,
migration gate variables, and Directus schema/bootstrap mutation in both the
remote deployment implementation and the workflow's SSH deployment block.
Database or Directus recovery must therefore use the separately approved,
backup-backed reconciliation procedure; it cannot be smuggled into artifact
rollback.

Without `DEPLOY_HOST`, a set `PORTAINER_URL` deliberately fails because a
Portainer-only path cannot inject validated immutable artifacts. With neither,
the workflow only prints a manual-deployment notification. The rollback-capable
remote deployment gates both the candidate and any restored release by probing
the database-backed `/api/health` endpoint over loopback inside the app
container. It accepts only JSON reporting `status=ready`,
`database=connected`, and a `revision` exactly equal to the release being
started; transport success alone is insufficient.

After the remote deployment returns successfully, the workflow checks the
same readiness fields and exact revision through the production Nginx
container. That request exercises the proxy route into Next.js and MySQL.

From a client that can reach the public site, run
`scripts/deploy/verify-health.sh <expected-revision> public` against
`https://casn.pl/api/health`. Cloudflare can answer edge requests from both
GitHub runners and the deploy host with HTTP 403 while the deployed site is
healthy. Public runtime acceptance is recorded separately from workflow
success.

## Promotion from pull request to main

A same-repository PR targeting `main` publishes candidate images under
run-and-attempt scoped tags and retains their digests as build evidence.
Image builds run alongside the integration checks. PR jobs use the scoped
GitHub token and have no production environment or SSH credentials.

On a single merged PR, the push workflow matches the successful PR workflow
and all of its release checks against the merged PR, the previous main
revision and the exact Git tree. It publishes the tested layers under the
merged commit's OCI revision label, checks that the filesystem layers match,
and deploys by the published digests. Missing or unmatched evidence, foreign
forks and batched pushes use the full main pipeline. Production probes and
rollback stay on the shared deploy path.

## Rolling production deployment

The existing Nginx keeps its listener throughout the release. The deployment
starts the exact app image in the inactive slot and checks its revision and
database readiness. It renders and syntax-checks the proxy configuration from
the pinned Nginx artifact, then reloads Nginx so old workers can finish requests.
It also retains the preceding release's hashed Next.js assets to serve pages
opened before the switch.

On first adoption the existing Directus callback name `app:3000` moves to a
private relay on the existing Docker bridge. The deploy checks that this route
reaches the exact application revision. The first legacy app stops after the
old proxy workers drain. Later releases keep the previous slot available and
reuse it on the next deployment. An unsuccessful cutover restores the previous
proxy configuration and verifies the previous revision.

The rolling path reloads the configuration on the existing Nginx binary. A
change to the Nginx runtime layers requires a separate maintenance procedure.
Do not run a full Compose recreate against a checkout managed by the rolling
workflow. If the deployment process is forcibly killed, check the exact revision
at the origin and the revision in `.env` before retrying. The deployment refuses
to proceed when they disagree.

## Runtime contract

The production-oriented Compose file is `docker-compose.portainer.yml`.
It requires all deployment variables and secrets from a deployment-only `.env`.
It exposes Nginx at `18080:8080`; `docker-compose.final.yml` is the analogous
local/rehearsal topology at `3001:8080`.

- MySQL must become healthy before the app or Directus starts.
- The app health check calls database-backed `GET /api/health`.
- Directus health requires `GET /server/ping` and
  `/directus/.casn_bootstrapped`.
- Nginx waits for both application readiness and Directus health; its own probe
  is `GET /nginx-health`.
- `/cms/` proxies to Directus, `/cms/assets/` is new Directus media, and the
  historical `/cms/uploads/` path is read-only legacy-volume access.

Application startup never runs migrations. `npm run migration:run` is the only
supported migration path and refuses to run unless both
`RUN_DB_MIGRATIONS=1` and
`DB_MIGRATION_CONFIRM=RUN_CASN_MIGRATIONS` are present. It also refuses an
existing content schema without the recorded initial migration. The supplied
Compose files deliberately inject neither variable. Use the command only in an
approved isolated rehearsal or separately approved change. A non-zero result
stops the command, but MySQL DDL can commit implicitly and is not guaranteed to
roll back atomically.

## Required secrets and artifact variables

See `docker-compose.env.example` for the exact variable names:
`APP_IMAGE`, `NGINX_IMAGE`, `APP_REVISION`, `MYSQL_ROOT_PASSWORD`,
`MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`, `DIRECTUS_KEY`,
`DIRECTUS_SECRET`, `DIRECTUS_ADMIN_EMAIL`, `DIRECTUS_ADMIN_PASSWORD`,
`DIRECTUS_PUBLIC_URL`, `REVALIDATE_SECRET`, `NEXTAUTH_SECRET`, and
`APP_PUBLIC_URL`. Do not commit populated values or place credentials in
workflow logs.

For the mandatory capture, restore, parity, cutover, and rollback gates, use
[deployment-reconciliation.md](deployment-reconciliation.md). None of those
operator steps has been run as part of this repository reconciliation.

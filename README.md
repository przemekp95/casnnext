# CASN · Modernizing a live publishing system

CASN is the live editorial platform for Centrum Analiz Służby Niepodległej.
It evolved from a Laravel and Blade site into a Next.js application backed by
MySQL. Editors manage content in Directus.

[Live site](https://casn.pl/) ·
[Laravel predecessor](https://github.com/przemekp95/casn2) ·
[Production deployment](https://github.com/przemekp95/casnnext/actions/runs/33251388912) ·
[Live readiness and revision](https://casn.pl/api/health)

## My contribution

I worked on the Next.js modernization, replaced the Strapi integration with
Directus, and updated the production release workflow to verify the running
application revision. The migration and release changes are recorded in
[the CMS migration PR](https://github.com/przemekp95/casnnext/pull/317) and
[the production verification PR](https://github.com/przemekp95/casnnext/pull/333).

## Engineering decisions

- **Keep public article reads independent of the CMS API.** Directus uses the
  existing MySQL content tables for editorial work. Next.js reads published
  rows directly, so an unavailable CMS API does not make article reads fail.
- **Preserve links during the CMS transition.** New media uses Directus.
  Existing article URLs for uploaded media resolve through a read-only
  compatibility mount.
- **Verify the release at the public edge.** Deploy the application and Nginx
  from immutable image digests, then compare the revision reported by public
  readiness with the intended Git commit. A failed check restores the prior
  application release. Database migrations remain an explicit operation.

## Production evidence

The [production deployment run](https://github.com/przemekp95/casnnext/actions/runs/33251388912)
passed application checks, a Directus smoke test, and deployment. The
[public readiness endpoint](https://casn.pl/api/health) reported the database
connected and the deployed revision matched the workflow's commit
[`4685225`](https://github.com/przemekp95/casnnext/commit/4685225d94d20f496b5cd690fe994dbc19f01329).
On later releases, compare the live revision with the corresponding deployment
run.

## Editorial and public data flow

The public application reads MySQL directly. Directus is the authenticated
editorial UI for the existing `Author`, `Analysis`, and `IssueCollection`
tables; it is not a public CMS read dependency. Public rows satisfy
`publishedAt IS NOT NULL`.

## Stack

- Next.js 16, React 19, TypeScript 5
- TypeORM with MySQL 8
- Directus 12.3.1 (pinned upstream image) for editorial administration
- Docker Compose and Nginx

## Repository layout

```text
app/        Next.js pages and API routes
directus/   Directus bootstrap, entrypoint, and field-guard extension
lib/        database and server-side read logic
migrations/ TypeORM migrations
posts/      historical MDX inputs and legacy-media compatibility fixtures
public/     static assets
scripts/    CI, deployment, and verification scripts
test/       unit and integration tests
```

## Local application development

Requirements: Node.js `>=22.19`, npm, and MySQL 8. Create a local
`.env.local` with either `DATABASE_URL` or the `DB_HOST`, `DB_PORT`, `DB_USER`,
`DB_PASSWORD`, and `DB_NAME` values required by the database connection. Do not
copy a production deployment `.env` into the repository.

```bash
npm ci
RUN_DB_MIGRATIONS=1 \
  DB_MIGRATION_CONFIRM=RUN_CASN_MIGRATIONS \
  npm run migration:run
npm run dev
```

The development server listens on `http://localhost:3000` by default.
`npm run migration:run` is an explicit, fail-closed TypeORM action. It requires
both confirmation variables, and it refuses existing content tables without a
recorded `InitialSetup1736424470000`. The initial migration can recreate and
seed `Author` and `Analysis`, so use only an approved local or isolated database.

## Runtime safety

- `GET /api/health/live` is database-free liveness and returns
  `{ "status": "alive" }`.
- `GET /api/health` is database-backed readiness. It returns `200` only after
  `SELECT 1` succeeds and otherwise returns `503` without exposing errors.
- Application startup never runs migrations. Migrations require the explicit
  command and both confirmations shown above; neither variable is injected by
  the supplied production Compose files.
- Production startup requires configured, reachable MySQL and exits non-zero
  before listening if initialization or `SELECT 1` fails.
- `POST /api/articles` is disabled (`405`) and both methods of `/api/db-init`
  are disabled (`404`). Editorial writes go through Directus.

## Directus and legacy media

Read [docs/directus-cms.md](docs/directus-cms.md) for the Directus access,
revalidation, and smoke contracts. New Directus media is `/cms/assets/`.
Historical `/cms/uploads/` remains a read-only compatibility path backed by the
legacy `strapi_uploads` volume; the word "Strapi" there is historical only and
does not denote a running service.

## Compose and immutable artifacts

Both Compose files require a deployment-only `.env` based on
`docker-compose.env.example`. It must contain explicit MySQL, Directus,
revalidation, and NextAuth secrets plus `APP_IMAGE`, `NGINX_IMAGE`, and
`APP_REVISION`. The app and Nginx images must be GHCR `@sha256:` references,
not mutable tags. Use these commands for a fresh or isolated stack. Use the
[rolling workflow](docs/deployment.md#rolling-production-deployment) for an
active production stack.

```bash
docker compose --env-file .env -f docker-compose.portainer.yml config --quiet
docker compose --env-file .env -f docker-compose.portainer.yml up -d --remove-orphans
```

`docker-compose.final.yml` maps Nginx to `3001:8080`; the Portainer-oriented
file maps it to `18080:8080`. In both, Nginx waits for app readiness and
Directus bootstrap health. These commands describe a configured stack; they do
not prove any production deployment occurred.

## Verification commands

```bash
./.codex/check quick
./.codex/check plan
./.codex/check changed
./.codex/check full
./.codex/check release-check
```

`quick` runs the workflow and ADR checks, lint and types. `plan` reports the
local comparison with `origin/main`, including selected checks and images. Pass
`--base origin/dev` for changes based on `dev`. `changed` adds hydration
integration tests, Cypress with the disposable MySQL-backed app, or encrypted
snapshot recovery according to that plan. Live integration against the
disposable app is also available as `integration-live`. Cypress requires Docker
and an installed Cypress binary. Snapshot recovery requires `age`, Python 3, `ip` (iproute2) and local Docker
on Linux. The round trip selects three /28 bridge networks in an unused /24
within 10.0.0.0/8 after checking host routes and Docker networks. Run these
presets in a development checkout using local settings.

`full` runs the canonical `./.codex/verify` policy and content gate. `content`
runs its content-only mode. `runtime` builds and checks the isolated JavaScript
runtime. The npm scripts `check:quick` and `check:changed` are aliases.

`release-check` uses authenticated GitHub CLI access, `jq` and HTTPS. It checks
the CI/CD push run for current GitHub `main`, then confirms that its successful
deployment serves that exact revision with a healthy database. It makes no
production changes.


```bash
npm run type-check
npm run lint
npm run test:ci
npm run check:posts
npm run check:cms-mdx-media
npm run audit:policy
npm run directus:smoke
npm run compose:policy
npm run deploy:policy
```

`npm run audit:policy` audits the complete application dependency tree,
including development and optional packages. It blocks at `info` by default.
The CI test job sets its blocking threshold to `high`.
Run the audit against the current lockfile for the latest result. See
[SECURITY_EXCEPTIONS.md](SECURITY_EXCEPTIONS.md).

The project uses ESLint 10 with `eslint-config-next@16.4.6`. The preset
supports ESLint 10 and applies the compatibility fixes for its bundled plugins.
npm may still report peer warnings for React, import, and JSX accessibility
plugins. Use the standard `npm ci` command and treat lint diagnostics as errors.

Project installs enforce `strict-allow-scripts=true`. `package.json` approves
only the reviewed, exact versions of bcrypt, Cypress, esbuild, unrs-resolver,
and the macOS-only optional fsevents package. A version change or a new package
with lifecycle scripts must be reviewed and explicitly re-approved before
`npm ci` can pass.

## Analysis API

`GET /api/analyses` returns the complete export array, including `bodyText`.
`GET /api/analyses?limit=20` returns `{ items, nextCursor }` with the ID,
slug, title, publication date and author summary of each published analysis.
Pass `cursor=<nextCursor>` to continue in descending ID order. The default
page size is 20 and the maximum is 50. A null cursor marks the final page.
The snapshot tooling continues to use the export array without query parameters.

## CI and release boundaries

`.github/workflows/docker.yml` runs application checks and the Directus smoke,
then publishes app and Nginx images for qualifying pushes. On a successful
push to `main`, CI passes both digests and the exact Git revision to the
production job, which shares the release action with the manual workflow. Coverage, snapshot recovery and runtime tests
run in parallel after the quality preflight. The manual workflow
(`workflow_dispatch`) still runs its own checks and accepts explicit image
digests and an exact revision for staging or recovery.
The SSH path checks readiness before declaring the candidate healthy and restores the previous
exact revision, image digests, and environment when candidate health fails. It
does not automatically roll back database or Directus state. Production CI
then confirms the same revision through the public readiness endpoint.
A GitHub Release is not deployment evidence. See
[docs/docker-ghcr.md](docs/docker-ghcr.md) and
[docs/deployment-reconciliation.md](docs/deployment-reconciliation.md).

### PR impact and delivery timing

The shared impact plan distinguishes app, CMS and database changes from the Nginx image. Candidate manifests continue to require both digests before production promotion. The plan selects a standalone Nginx readiness probe when that image is affected. Existing integration, snapshot recovery and dependency audit checks remain in the release pipeline.

Install actionlint to run the local policy gate. Once a PR is ready for release,
select **Enable auto-merge** with squash merging. GitHub waits for the required
checks before merging. Changes to the PR or its base can affect merge readiness.

For a release PR from `dev`, the clock starts when the earliest PR to `dev`
included in the release was opened. A release PR directly to `main` starts
its own clock.

The timing report records merge, green `main`, and the end of the production
smoke step that verifies the exact deployed revision. Both green `main` and
the production smoke must finish in under 10 minutes from the same first PR.

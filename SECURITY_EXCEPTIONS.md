# Security Exceptions Register

## Current status

There are **no active approved exceptions** for the root application lockfile.

`npm run audit:policy` checks the complete dependency tree, including
development and optional dependencies. Its default threshold is `info`.
The GitHub Actions test job sets the blocking threshold to `high`.
Run the audit against the current lockfile for the latest results.

## Historical, read-only records

The following record is retained for audit history. It does not create or
approve any current exception and must not be used to bypass the policy.

### EX-2026-02-17-001: Optional TypeORM sqlite3 chain in app lockfile

- Recorded: 2026-02-17
- Former scope: root app (`package-lock.json`)
- Former rationale: the app used MySQL and the policy omitted optional
  dependencies.
- Historical outcome: this was an earlier assessment, not a current exception.
  The current complete dependency-tree audit passes without omit flags; this
  record remains historical only.

### Retired historical CMS record

The former Strapi transitive-vulnerability record is retired. Strapi source,
lockfile, image build, and audit command are no longer active repository
surfaces. The only retained Strapi name in runtime configuration is the
read-only historical `strapi_uploads` volume used for `/cms/uploads/`
compatibility.

# Repository workflow

- Use the npm commands and deployment boundaries in [README.md](README.md).
- Run `./.codex/verify` for the local policy and content checks. CI runs the workflow preflight and `./.codex/verify --content` in separate jobs, then exercises the database and Directus integration.

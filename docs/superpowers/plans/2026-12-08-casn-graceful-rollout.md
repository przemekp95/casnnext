# CASN graceful rollout

Keep the existing Nginx listener running. Start the new application digest in
the inactive slot, verify its exact revision, validate the candidate proxy
configuration and reload Nginx. Use the existing database and CMS throughout.

- [x] Reproduce the interruption and exercise continuous requests during an
  isolated reload. Verify that an unavailable candidate cannot replace the
  serving upstream.
- [x] Wire production releases to the slot rollout. Cover first adoption, proxy
  rollback, interrupted rollout recovery and the Directus route to the active
  slot. Keep staging on the existing Compose entry point.
- [ ] Verify on the deployment host from PR creation through Actions completion.
  Sample public and private traffic during the switch, check the exact revision,
  CMS and export, and record the elapsed time.

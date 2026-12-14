## Summary

<!-- Describe what this PR changes and why. -->

Fixes #

## Type of Change

- [ ] Bug fix
- [ ] New feature / channel collector
- [ ] Benchmark / evaluation dataset update (`eval/dataset.mjs`)
- [ ] Security hardening / revocation boundary fix
- [ ] Documentation / OpenAPI / governance update
- [ ] Deployment / CI improvement

## Verification

Describe the commands run locally and their results:

- [ ] `npm test`
- [ ] `npm run eval:mock`
- [ ] `bash -n scripts/*.sh` (if shell scripts were touched)
- [ ] `plutil -lint deploy/com.briefdesk.daemon.plist deploy/com.briefdesk.worker.plist` (if plists were touched)

## Checklist

- [ ] **Tests:** Added or updated offline unit/integration tests covering the change (no live external credentials required).
- [ ] **Security & Revocation Boundaries:** Preserved read-only collector guarantees, AES-256-GCM credential handling, SSRF protections, and revocation isolation across pipeline, AI drafts, notifications, and read-only MCP queries.
- [ ] **OpenAPI & Docs:** Updated `openapi.yaml` and relevant README/docs if API endpoints, schemas, CLI flags, or configuration variables changed.
- [ ] **No Secrets or Proprietary Binaries:** Confirmed no `.env` files, real user data/PII, or proprietary third-party binaries (e.g., Tencent `libWeWorkFinanceSdk_C.so`) are included.
- [ ] **Apache-2.0 License:** I confirm that my contribution is submitted under the terms of the [Apache License, Version 2.0](LICENSE) (Section 5, inbound = outbound).

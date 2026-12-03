# Autonomous issue engineering

## Owner workflow

Post /oc solve on an open issue in an installation-accessible repository. The issue title and description are task context. Additional instructions may follow the command; model=auto is the default. Explicit model selection remains pinned, while automatic selection uses only configured free candidates. Repeating an authorized solve on an open campaign uses the same stable issue branch and PR; the new owner instruction becomes the signed task for the next reserved iteration. Closed campaigns are not silently recreated.

The worker uses the existing GitHub App and signed dispatch pipeline. Version-3 campaign state retains original owner-authorized task, model, fallback eligibility and issue-acceptance outcome. The existing legacy version-1/2 maintenance paths remain compatible.

## Execution and acceptance

OpenCode 2.4.4 is pinned. Built-in plan and build run in separate CLI sessions; the high-risk planning pass supplies advisory implementation context. Root repository AGENTS.md, issue details, recent worker comments and exact-head/base quality evidence are supplied as bounded evidence. Target-local executable agent configuration remains disabled.

For solve, a fresh plan-mode evaluator independently inspects the implementation, runs relevant tests and returns a PASS or REPAIR verdict. Recognized package, Go and Rust root checks are executed independently in the worker. A bounded repair pass addresses evaluation or native test failure; incomplete/failed acceptance cannot become review-ready merely because existing checks are green. Other stacks use evaluator-selected repo-native validation and target CI; an evaluator verdict alone is not proof of exhaustive correctness. Existing completed code can be verified without a new commit. The current head is rechecked before non-force push. A successful worker is not a merge or deployment authorization.

Automatic free-model selection intersects the configured allowlist with available CLI model IDs when discovery succeeds and attempts at most three configured free candidates on recognized provider errors. Explicit model pins are not silently replaced. The actual effective model is included in a successful push report. No paid fallback.

## Durable event processing

Docker Compose mounts a named task-state volume at /var/lib/oc-main. The SQLite store keeps webhook delivery deduplication, coalesced exact-head check events, and the most recent observed campaign projection. The HMAC-signed PR body remains the source of authority; SQLite never grants dispatch, merge or edit authority.

After HMAC verification, tracked-repository check_run, check_suite and workflow_run completed events enqueue exact-head observation. PR closure is projected from a verified signed campaign marker. A bounded periodic reconciliation also observes outstanding tracked PRs, covering delayed or missed webhook delivery for up to 24 hours from tracking. Subscribe the existing GitHub App to relevant check and PR events as part of the approved rollout; no app-setting mutation is performed by the source code itself. Existing untracked campaigns are not retroactively imported. The finalizer's immediate bounded observation remains compatible.

## Operations console

The dashboard is disabled unless DASHBOARD_TOKEN is configured in Doppler. Use an independently generated high-entropy token, username operator, and HTTPS via the existing reverse proxy. The checked-in deploy/Caddyfile template includes the dashboard route. The existing shared production ingress must be reconciled separately; do not start a competing proxy.

The dashboard at /dashboard is read-only: live projection, counts, repository/issue search, status filters, iteration, HEAD, model, PR links, responsive layout and copyable command. Write operations continue through the authorized GitHub command path. It does not expose secrets or model transcripts.

[Dashboard browser-test screenshot (synthetic fixture data)](assets/operations-dashboard-fixture.png)

## Verification and remaining boundaries

- npm test and npm run check cover state, deduplication, event routing, fallback, native validation, HTTP authentication and existing contracts.
- npm run bench:canary is an opt-in, credential-free real-model fixture test; set OPENCODE_BIN to the pinned CLI binary and optionally OC_BENCH_MODEL to a verified free model. It checks that an actual failing pagination test becomes green, that the original tests are unchanged and that the worker accepted the task.
- End-to-end GitHub App dispatch, long CI continuation, deployment/rollback, merge review gates, provider fallback under real quota errors and multiple real target projects require staging/production canaries.
- The CLI remains the verified production adapter. SDK migration, session export/import across runners, broader benchmark corpus, advanced telemetry, merge-conflict repair, automated merge and additional task-specific tools require further implementation and acceptance; none is claimed complete by this change.

# Star growth implementation plan

**Goal:** Deliver the user-authorized v0.3 increment on a development branch and open a PR against main.

**Architecture:** Reuse snapshots(full_name,day) and the existing same-day overwrite. Centralize exact-date window calculations in growth.ts; views consume shared results without database migration or new dependencies.

**Tech Stack:** TypeScript, better-sqlite3, node:test, server-rendered HTML.

- [ ] Add growth tests with fixed dates and real SQLite fixtures; run and observe missing-feature failures.
- [ ] Implement typed window results, bounded batch reads and deterministic comparator. Verify arithmetic, nulls, coverage and history behavior.
- [ ] Add view/HTTP and repeat-scan regression tests; observe failures before wiring shared metrics into radar and detail pages.
- [ ] Add validated window parameter, retain date selection/default daily ordering, expose all windows and coverage in views.
- [ ] Update README with definitions, limitations, rollout and acceptance steps; do not change production configuration or enable paid APIs.
- [ ] Run typecheck/tests, inspect diff and verify on existing browser/container CI; create commit based on upstream main via GitHub connector, open/attach PR, inspect checks. Never merge or deploy.

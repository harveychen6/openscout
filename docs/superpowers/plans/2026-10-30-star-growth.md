# Star growth implementation plan

**Goal:** Deliver the user-authorized v0.3 increment on a development branch and open a PR against main.

**Architecture:** Reuse snapshots(full_name,day) and the existing same-day overwrite. Centralize exact-date window calculations in growth.ts; views consume shared results without database migration or new dependencies.

**Tech Stack:** TypeScript, better-sqlite3, node:test, server-rendered HTML.

- [x] Add growth tests with fixed dates and real SQLite fixtures; run and observe missing-feature failures.
- [x] Implement typed window results, bounded batch reads and deterministic comparator. Verify arithmetic, nulls, coverage and history behavior.
- [x] Add view/HTTP and repeat-scan regression tests; observe failures before wiring shared metrics into radar and detail pages.
- [x] Add validated window parameter, retain date selection/default daily ordering, expose all windows and coverage in views.
- [x] Update README with definitions, limitations, rollout and acceptance steps; do not change production configuration or enable paid APIs.
- [x] Run typecheck/tests, inspect diff and verify on existing browser/container CI; create commit based on upstream main via GitHub connector, open/attach PR, inspect checks. Never merge or deploy.

Verification: PR #3, implementation commit 38bfc46. Linux CI runs 40984507025 and 40984497218 passed typecheck, all 36 tests, Chromium workflow, Compose validation, image build and container integration tests. Windows Node 22.22.2 passed typecheck and 33/36 tests; the three unchanged CLI/upgrade tests require Linux path/UID/symlink behavior. Independent code review reported no actionable findings. Production and real-data-copy acceptance remain pending.

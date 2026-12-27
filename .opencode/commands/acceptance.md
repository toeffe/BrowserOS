---
description: Run complete testing and report
agent: unattended
---
Read Phase 5 of docs/INTEGRATION_PLAN.md and docs/DECISIONS.md.
Run npm run test:all. Map every matrix row to a test and add any that are missing.
Fix failures in the code. Write docs/TEST_REPORT.md and docs/MANUAL_TESTS.md.
List anything blocked or not tested. If all automated suites passed, add to
docs/PROGRESS.md the line: ACCEPTANCE: COMPLETE

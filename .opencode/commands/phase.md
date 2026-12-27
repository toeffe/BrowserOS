---
description: Implement one phase of the integration plan
agent: unattended
---
Read docs/INTEGRATION_PLAN.md, docs/DECISIONS.md and docs/PROGRESS.md.
Implement Phase $ARGUMENTS only, with its tests. Resume any partial work.
Run npm run verify, npm run build and the relevant e2e tests. Commit.
Update docs/PROGRESS.md. Only if every "Done when" item passed, add the line:
PHASE $ARGUMENTS: COMPLETE

# NovaOS
Never read, write or run anything outside this project folder, for any reason.
Put clones, caches and temp files in .cache/. Do not install system packages.
Follow docs/INTEGRATION_PLAN.md. Read sections 0 and 1 before any change.
Read docs/DECISIONS.md and docs/PROGRESS.md first. Decisions there are final.
After changes run: npm run verify && npm run build
Never weaken tests, tsconfig or permission checks.
Never report a check as passed unless you ran it and saw it pass.
Outside preflight, never ask a question or wait for input. Follow the blocker rule.
Do not push or deploy unless docs/DECISIONS.md says so.

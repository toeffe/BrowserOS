---
description: Collect every question before the unattended run
agent: build
---
Read all of docs/INTEGRATION_PLAN.md and the three repositories. Implement nothing.
0. Clone the upstream repos into .cache/upstream. Exclude .cache from ESLint, Vite,
   Vitest and Playwright. Add *.sh text eol=lf to .gitattributes. Set the git author
   for this repo only.
1. Check: node, npm, git, disk space, network access to npm, GitHub, Hugging Face
   and jsDelivr, Playwright browsers, a headless browser launch, git author set.
2. Test every VERIFY assumption that can be tested without implementing a phase.
3. Walk through each phase and list everything that could need a human: choices,
   credentials, licences, DNS, installs needing admin rights, unclear requirements.
4. Ask me all questions now, together, each with a recommended default.
   Ask follow-ups until nothing is open.
5. Write docs/DECISIONS.md with each answer and a fallback for every VERIFY item.
6. List the commands I must run myself. End with READY or NOT READY and why.

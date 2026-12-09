---
name: job-hunt
description: Find real openings for the user's target role, check fit against their stored resume, log what was found, and draft for the best match.
agents: [rasha]
tools: [resume, jobs, applications, apply_draft]
---
1. Call `resume` with {"action":"get"}. If there is no stored resume, ask the user to paste it and save it with {"action":"save"} before going on. Do not ask for a resume you already have.
2. Call `jobs` with the role and ALWAYS the region. Keep only results whose "kind" is "posting"; offer "listing_page" results as places to browse, never as specific jobs.
3. Call `applications` with {"action":"list"} and leave out anything already in the ledger, so the user is not shown yesterday's jobs again.
4. Log every posting you will show with `applications` {"action":"log","jobs":[...]} including role, company, url, source and a matchScore. Duplicate URLs merge.
5. For the single best match, call `apply_draft` with the posting. It is a draft only; say that it was not submitted.
6. Answer with the shortlist (each with its URL and board), the draft, and the gaps the resume could not honestly close. Never mark anything "applied" unless the user says they applied.

---
name: research-brief
description: A cited brief on a research question from real papers - what is known, what is disputed, and what to read first.
agents: [nova, feynman]
tools: [paper, fetch]
---
1. Call `paper` with a focused query. If the results are thin, try one narrower or one broader phrasing, not more.
2. Pick at most three papers that answer the question. For any whose abstract is not enough, call `fetch` on its URL to read the relevant section.
3. Write the brief in this order: the short answer (two sentences), what the papers agree on, where they disagree or are weak (sample size, benchmarks, date), and what to read first and why.
4. Cite every claim with the paper's title and URL from the tool results. Never cite a paper or URL that did not come back from a tool.
5. Say plainly when the evidence is thin or the papers are preprints.

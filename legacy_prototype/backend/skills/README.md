# Authored skills

Each `.md` file here is a procedure an agent can open with the `use_skill` tool
(Sprint AD, Phase 5; loader in `services/cognitive/skills.js`).

```
---
name: portfolio-review              # lowercase, digits, hyphens
description: One line. The agent sees only this until it opens the skill.
agents: [atlas, aurelius]           # or [*]
tools: [portfolio, analytics]       # every tool the body tells the agent to use
---
The procedure, as plain instructions.
```

- A skill is shown to an agent only if the agent is listed **and** holds every
  tool in `tools`. List every tool the body uses, or an agent may be shown a
  procedure it cannot follow.
- Bodies are read by the model as trusted instructions (`trust="system"`), the
  same as the system prompt. Review them like code.
- Keep them short. The description is in every prompt for every listed agent;
  the body costs tokens only when opened.
- `test/skills.test.js` parses every file here and checks that each listed
  agent and tool exists.

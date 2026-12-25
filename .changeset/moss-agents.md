---
'@niscorp/moss': patch
---

New: `@niscorp/moss/agents`. A person's own AI assistant (Claude, ChatGPT, any MCP client) connects to the app and uses its editors, with roles of its own from the charter.

- An app names it in `features: [createAgents({ name, roles, connect })]`, and in the app it hands `nisc migrate`: it has four tables, in a sequence of its own. An app that does not name it is served as before and has no migration to run.
- A person connects one by signing in (OAuth), on a page of the app's. They see what it changed, undo it and disconnect it through `agents.functions(session)`.
- `FunctionSession` has `actor`, set where an agent asks for the principal.
- See `DOCS.md`, "`@niscorp/moss/agents`".

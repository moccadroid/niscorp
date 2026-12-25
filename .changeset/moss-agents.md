---
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

New: `@niscorp/moss/agents`. A person's own AI assistant (Claude, ChatGPT, any MCP client) connects to the app and uses its editors, with roles of its own from the charter.

- An app names it in `features: [createAgents({ name, roles, connect })]`, and in the app it hands `nisc migrate`: it has four tables (`moss_agent_*`), in a sequence of its own. An app that does not name it is served as before and has no migration to run.
- A person connects one by signing in (OAuth), on a page of the app's. They see what it changed, undo it and disconnect it through `agents.functions(session)`.
- What an assistant may do is its roles', as they are at each call; `options` are what a person lets one besides.
- `FunctionSession` has `actor`, set where an agent asks for the principal. `MossServer` has `neverFramed`, optional: the page a person allows an assistant on is answered with `frame-ancestors 'none'`.
- Once migrated, the database has the sequence: `DOCS.md`, "`@niscorp/moss/agents`", says how to turn the feature off, take it out and go back.
- The rulebook (`@niscorp/nisc`) names the feature, and its tables among those a wildcard grant denies.

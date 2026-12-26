---
'@niscorp/moss': patch
---

New: `runtime.vexOverNetwork: false` closes the vex routes to requests from outside.

- `/api/vex` and `/api/<resource>/vex` are then answered `404` to everybody but the server itself (`401` where the token is nobody's). Screens, `session.wire`, followed reads, drawn pages and connected assistants work as before: the server asks for them.
- For an app whose shells run on the server and that nothing calls over HTTP. Left out, nothing changes: whoever is signed in can replay by name every entry whose tables their roles hold.
- Not for an app whose integrations call back with an `ik_` key, or that has a client of its own. Code of the app's that asks `/api/vex` with `server.request` or `server.fetch` uses `session.wire` or `server.executeAs`.

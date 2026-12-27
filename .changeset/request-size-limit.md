---
'@niscorp/moss': patch
---

A request to the vex routes is read up to a size, and so is one to an integration.

- Before: `/api/vex` and `/api/<resource>/vex` read a body of any size, whoever sent it. One request of some 40 MB, made of very many small values, could end a server with 1 GB of memory, from somebody not signed in. A webhook (`/integrations/:id/hook/*`), which asks for no session either, was read into memory at any size.
- Now: a body over 1 MiB on the vex routes is answered `413`. `runtime.vexMaxRequestBytes` sets another number, and `Infinity` no limit. What the server asks itself is not limited, and neither is a route of the app's own.
- A webhook and a call through the integrations' proxy may send 50 MiB. `maxRequestBytes` of `createIntegrations` sets another number, or `Infinity`. That bounds one call and not how many come at once: 240 a minute for each integration, as before.
- Which setup needs a change: an app with a client that posts more than 1 MiB to a vex route over HTTP (a write of many rows, a file as text), or that does so itself with `server.request` or `server.fetch`. It sets `runtime.vexMaxRequestBytes`. An app whose integrations take more than 50 MiB in one call sets `maxRequestBytes`.

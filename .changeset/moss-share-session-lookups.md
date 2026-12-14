---
'@niscorp/moss': patch
---

Reads a shell makes at the same moment look its session up once. A screen that opened a dozen reads asked `session` a dozen times for the same token, with `session: 'sessions'` a query each. Reads that start together now take one answer. Nothing is remembered after it, so the next read asks again, and a connection or a request from outside always asks for itself.

**What to change:** nothing.

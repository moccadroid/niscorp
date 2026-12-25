---
'@niscorp/moss': patch
---

One database failure while a server starts no longer stops it reading the generation pointer for the life of the process.

- Before: moss sets up its read and its move of the pointer at the first look, which reads the database's schema. When the database failed that once, the failure was kept: every later look, and every move this process made (`server.refresh()`, `server.replaceActions()`, `server.replaceEntries()`, a publish), failed with the same old error without asking the database, until a restart. With several processes, that one did not follow what the others changed, and they were not told of what it changed.
- Now: a set-up that failed is made again at the next look or move. Callers at the same moment still share one.
- A read of the pointer that fails is logged when that is news, as `DOCS.md` says and as a move that could not be followed already was: once when it first fails, again when it fails another way, and once when it works again (`[moss:generation] read the generation pointer again, after 12 looks that failed`). It was one error at every look. The line still begins `[moss:generation] could not read the generation pointer`, and now says why.

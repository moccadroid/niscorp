---
'@niscorp/moss': patch
---

Two runtime options for an app that wants to look somebody up less often. Both are off unless the app sets them.

`identityRevalidateMs`: how old a kept identity record may get before it is resolved again. Left out it is `sessionRevalidateMs` (60 s), as before. `0` keeps it until `invalidateIdentity` or `invalidateTag` names the person, a change of the app, or `identityIdleMs` with nobody asking: never by time alone. An open app then costs no resolve each minute, and a socket that reconnects costs none.

`sessionRememberMs`: how long a token this process verified is taken as verified again without asking `session`. Opening an app asked about one token five or six times; with a few seconds here it asks once. A token a socket of this process holds stays verified while the socket is open, and the socket's re-check every `sessionRevalidateMs` still asks the store and closes it on a sign-out, as before. A token signed out through `session.revoke()`, or of a person named to `invalidateIdentity`, is forgotten at once; `revokeAllFor` is handed a pool and tells no server, so call `invalidateIdentity` after it. Another process sees a sign-out up to that re-check late (DOCS.md, "Many processes").

**What to change:** nothing. To use them: `identityRevalidateMs: 0` where the app calls `invalidateIdentity` on every change of who somebody is, and `sessionRememberMs: 5000`.

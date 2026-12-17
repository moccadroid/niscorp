---
'@niscorp/moss': patch
'@niscorp/nisc': patch
---

### moss: an open socket and an idle server ask the database only when something can have changed
- Before: each process asked the database once a minute for every open socket's session, and once a minute for the generation pointer, both on `sessionRevalidateMs`. An idle app with a tablet left open cost two queries a minute, all day, for things one process already knew.
- Now, with `session: 'sessions'` and no `fabric`: a socket's session is asked about when it can have ended — at its `expires_at` (read once, when the socket opens), at a sign-out through moss (`session.revoke()`, which now also asks every other socket of that person, a page's among them), and when `invalidateIdentity` names the person. No query on the minutes between. The generation pointer is read once at boot and never again without a `fabric`: only this process moves it, and it follows its own moves at once. `generationPollMs` is the pointer's own setting now, separate from `sessionRevalidateMs`.
- Unchanged: with a `fabric`, or a `session` verifier of the app's own, a socket is still asked about every minute, and with a fabric the pointer is read every minute. An app that sets `sessionRevalidateMs` gets that pass, as before. Who somebody is (`identityRevalidateMs`) is resolved again on the same clock as before.
- You are affected if: the app runs more than one process on one database with no `fabric` (a deploy that overlaps the old process counts, for its overlap). A sign-out made in one process then closes the other process's sockets of that person at their session's end instead of within a minute, and a `refresh`, `replaceActions` or approval of an integration made in one process is not followed by the others.
- What to do: such an app sets `sessionRevalidateMs: 60_000` and `generationPollMs: 60_000`, which is the old behaviour, or gives the processes a `fabric`. An app that deletes sessions itself (`revokeAllFor`) calls `invalidateIdentity` after it, as before: that now also closes the person's open sockets at once.

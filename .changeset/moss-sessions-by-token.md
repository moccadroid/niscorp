---
'@niscorp/moss': patch
---

A sign-in no longer costs more the more people are connected, beyond one read of when their sessions end.

- Before, with `session: 'sessions'`: every write to the sessions table, so every sign-in and sign-out, went through all connections once for each session open. With 2,000 people connected to one app, each stopped the server for about a third of a second.
- Now connections are found by their token, and at that number the cost of one is too small to tell from the rest. Which connections are closed when a session ends, and when, is as before.

---
'@niscorp/vex': patch
---

A read that very many people follow no longer stops the process once a minute.

- Before: everybody following a reactive read was asked again, once per `rows.ttlMs`, in one go. With 600 people on one process that was half a second in which nothing else was answered, each minute, and more with more people.
- Now: of the followers due at one moment, of whichever reads, a hundred are asked at once, as before, and the others a few at a time, within half of `ttlMs`. So with very many followers, a list that moves with the day or the hour can reach some of them up to half a minute later than others.
- The same goes for a role somebody lost: a read left open stops answering for it at the next time its follower is asked. That was within `ttlMs`, and is within one and a half where very many follow. A request made anew is refused at once, as before.

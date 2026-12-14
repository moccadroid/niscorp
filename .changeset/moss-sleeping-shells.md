---
'@niscorp/vex': patch
'@niscorp/moss': patch
---

A shell nobody is connected to sleeps. Within two minutes of the last connection its live reads stop asking. Before, each was asked again every minute, and after every write, until the shell was dropped after `shellIdleMs` (30 minutes by default). Whoever comes back waits until the reads have been asked again and sees what is true now in the first frame, with what they had typed and opened still there. Where a read is refused, as it is once the session they left with has ended, the shell is built anew. The same goes for a page drawn by the server, and for `shells.deliver`.

vex: `onFollow` in `ExecuteOptions` and `VexLive` is called where a read will keep answering, before its first answer is returned.

**What to change:** nothing, unless app code uses the session of somebody who has left: it finds `session.shell` as it was when the shell fell asleep, and a live read it opened over `session.wire` pauses with the others. `shells.deliver` wakes it. A test that plays somebody with the app open for longer than a minute has to connect them: `session.attach({ send: () => undefined, close: () => undefined })`.

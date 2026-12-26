---
'@niscorp/moss': patch
---

A server many people open at the same moment answers them, and does not cut off those it is still sending to.

- Before: messages were compressed 10 at a time for the whole process, `ws`'s own default, and each took a turn of the event loop. With hundreds of people arriving within a minute their messages waited for one another, for longer than the 30 seconds after which the transport closes a connection that has not answered its ping. The ping waited in the same queue, so people were closed for not answering one that had never left, came back, and were sent every screen again.
- Now: 100 at a time (`socketCompression: { concurrencyLimit }` sets another number), a message under 1024 characters is not compressed (`threshold` sets another length), and the 30 seconds count from when the ping left. A connection nothing can be sent on any more is closed some three minutes after its first ping. `socketCompression: false` is as before.
- A shell's changes are sent at the end of a turn of the event loop, one frame for all of them, and no longer after each. What a screen shows in the end is the same; states in between that lasted less than a turn are sent less often. Code on the server that reads what a connection was sent, or sends a field's event (`ui:model`) to a form it opened in the same turn, has to wait for a turn (`setTimeout`), where a promise was enough. A test with faked timers has to advance them.
- A canvas nothing changed on is not drawn or written out again. An app with `phrases` gets this where the book it answers is frozen (`Object.freeze`). It needs the `@niscorp/nova` released with it: update the two together.
- With more than a hundred followed reads due to be asked again at one moment, they are asked over up to half a minute (`@niscorp/vex`). So on a server with many people, an open read stops answering for a role somebody lost within a minute and a half, not a minute.

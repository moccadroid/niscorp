---
'@niscorp/moss': patch
---

A page can say that it connects when somebody first presses something on it, not as it opens: `connect: 'press'` on its `PageManifest`. Until then whoever reads it has no connection and no shell on the server, and `status()` is `'static'`. The first press connects and is sent once the screen it was made on is there again. A page that comes back, shown again after it was hidden or online again, connects too. Until it connects such a page does not change by itself, so a page that has to change while somebody only looks at it leaves the option out.

A connection that is never served no longer costs a page the seed it was drawn with: the next one names it again, so a press made on the drawn page is still sent.

A screen that comes back exactly as the server drew it is no longer drawn a second time by the browser.

**What to change:** nothing. To use it, put `connect: 'press'` on the pages most people only read.

---
'@niscorp/moss': patch
---

A page nobody is looking at no longer connects again and again.

- Before: a hidden page whose connection dropped connected again within a second, and at once whenever the network came back. A laptop or phone that sleeps does both each time it wakes for a moment, so every tab left open had its shell read its screens, for nobody, and was cut off again: 32 times in eight hours, simulated, for a device that wakes every 15 minutes.
- Now: it waits 5 to 10 minutes, and connects at once when it is looked at: some 4 times in those eight hours. A press waiting on it has it connect within a second or two, as before.
- What a hidden page does by itself, such as its title or a sound, can be that much older after its connection dropped, a deploy included. A connection that stands is kept as before. A page that must stay connected while its browser calls it hidden sets `env: { ...browserEnv(), visible: () => true }`.
- Somebody who signed out in another tab while a hidden page's connection was down sees its old screen for the moment it takes to connect when they look at it. Before, it had mostly been cleared by then.
- A device that sleeps for longer than `shellIdleMs` (30 minutes unless set) comes back to a new shell: what was opened and typed and not saved is gone. That was so before where the device never woke in between, and not where it woke often enough for its pages to connect. An app that sets `shellIdleMs` under ten minutes sees this for any hidden page whose connection dropped.

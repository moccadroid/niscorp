---
'@niscorp/nova': patch
---

A server that draws the same screens again and again can have nova keep them, and a definition is checked once.

- New: `keptCanvasTreeOf(shell, canvasId)`. What `canvasTreeOf` answers, and the same object as before while nothing the canvas is drawn from changed. The tree is to read only. `render()`, `getCanvasRenderTree()`, `flattenRenderTree()` and `canvasTreeOf()` draw at every call, as before.
- An action, a fragment or a layout that is frozen all the way down is read by its schema once, and not again for every shell made with it. moss freezes an app's definitions, so a server that makes a shell for each person checks them once. One that is not frozen is read every time, as before.

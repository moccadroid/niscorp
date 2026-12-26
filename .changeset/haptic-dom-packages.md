---
'@niscorp/haptic': patch
---

Haptic's own `domutils` is 4.1.2 (was 4.0.2) and its `css-what` 8.1.0 (was 8.0.0), which close the advisories against the older ones: a deeply nested document or selector, or a crafted feed, could exhaust the process. What haptic reads from a page is the same.

`npm audit` still names older copies of `domutils`, `css-what` and `parse5`. They come with `cheerio`, whose newest release (1.2.0) asks for them, and `parse5` with `jsdom` 25 too.

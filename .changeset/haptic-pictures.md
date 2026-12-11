---
'@niscorp/haptic': patch
---

Discovery learns an item's picture: the reader marks which field is the picture, and code finds the first image in the item's part of the page whose address no other item shows (skipping logos, spacers and lazy-loading placeholders). A field rule gains `picture: true`; the `nisc.haptic` grammar moves to version 2 with a marker migration, so an artifact written now is refused by haptic 0.3.0 and earlier. Two records that differ only in their pictures are one record.

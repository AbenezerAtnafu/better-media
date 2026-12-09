---
"@better-media/plugin-validation": minor
---

Misnamed files are no longer rejected as MIME spoofing. A PNG saved as `photo.jpeg` used to fail with "MIME spoofing detected: content is image/png but extension is .jpeg". Now, when both the real type and the extension's type are acceptable (in `allowedMimeTypes`, or plain images, audio or video when there's no list; never SVG), the file is accepted, recorded with its real MIME type, and the validation result gets a `mime-corrected` warning. Real spoofing (HTML named `.jpg`, an image named `.html`, a type you don't allow) is still rejected. The new `mimeMismatch: "reject"` option keeps the old behaviour.

`preventDuplicates` works again. It compared the matching record's id with the file's storage key, which never match, so a file being checked again (`files.reprocess()`, background validation) was reported as a duplicate of itself, and a file deleted earlier blocked uploading it again. It now ignores the file's own record and deleted records.

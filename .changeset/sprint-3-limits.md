---
"@better-media/framework": minor
---

Upload limits: `limits: { maxFileSizeBytes, maxStorageBytes, maxFilesPerMinute, resolveQuota }`. A violation throws a typed `QuotaExceededError` (with `quota`, `limit`, `scope`, `remainingBytes`, `retryAfterMs`) before anything is stored. Streams stop being read as soon as they pass the size limit. Storage and rate limits apply per scope: `metadata.ownerId` by default, or `resolveQuota` for per-tenant plans.

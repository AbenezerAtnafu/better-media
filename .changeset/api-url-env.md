---
"@better-media/plugin-cloud": minor
---

The cloud reporter, heartbeat and preview handler read `BETTER_MEDIA_API_URL` for a self-hosted API, so `endpoint` is no longer needed in code. Without it they report to `https://api.better-media.dev`, as before. An explicit `endpoint` or `apiUrl` still wins.

---
"@better-media/plugin-cloud": minor
---

Connection status: the reporter sends a heartbeat so the dashboard can show whether your app is connected.

- A hello when the framework sets up the reporter, a beat every minute (the API sets the pace), one after sending events when a beat is due (serverless), and a goodbye on `SIGTERM` / `SIGINT`.
- Sends only the reporter's version and mode, runtime and hosting platform, plugin names and whether `previewHandler` is mounted. Never file data, hostnames or environment values.
- Turn it off with `cloudReporter({ heartbeat: false })`. Against an API without heartbeats (404) it stops by itself.
- Answers **Test connection** from the dashboard: the request arrives with a heartbeat and the reporter replies with its instance id and measured round trip. Unknown request types are ignored. Turn off with `remoteCommands: false`.

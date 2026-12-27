# Eagle Voice Chat signalling service

Node.js 18+. No third-party packages are required.

```sh
export VOICE_TOKEN="use-a-long-random-secret-at-least-20-characters"
npm start
```

It listens on port 8080 (or `PORT`). Terminate TLS in a reverse proxy and point the mod's `SIGNAL_URL` at that HTTPS origin. The same `VOICE_TOKEN` must be entered in the mod's `SIGNAL_TOKEN` setting.

The service stores only short-lived online presence, queued signalling messages and current group membership in memory. It does not receive voice audio.

# PushBox - self-hosted Pushbullet alternative

## 1. Run the server
1. Edit `AUTH_TOKEN` in `docker-compose.yml` (long random string, e.g. `openssl rand -hex 24`).
2. `docker compose up -d --build` (or pull the prebuilt image from GHCR).
3. Open `http://<server-ip>:8080`, enter the token and a name for the device, and you're in.

Data lives in `./data`: `pushbox.db` (SQLite) plus `files/` for uploads. Existing `db.json` data is imported automatically on first start and renamed to `db.json.migrated`. Optional env vars: `MAX_FILE_MB`, `RETENTION_DAYS`, `PORT`. `/healthz` is used by the Docker healthcheck.

Housekeeping runs at startup and hourly: pushes older than `RETENTION_DAYS` are deleted with their files, and uploads that were never attached to a push are removed after 24 hours. A file is only deleted once no push references it. Files are served with a sandboxing Content-Security-Policy, so an untrusted SVG or HTML upload can't run scripts on the PushBox origin.

### Development
    cd server
    npm ci
    npm test

The tests start `server.js` against a temporary data folder and exercise the API, uploads, WebSocket events, migration and housekeeping. GitHub Actions runs them on every push and pull request, and the Docker image is only built when they pass.

## 2. Browser extension (Chrome / Edge / Brave)
Download `pushbox-extension-vX.Y.Z.zip` from the repo's **Releases** page and unzip it. Then go to `chrome://extensions`, enable Developer mode, choose Load unpacked, and select the unzipped folder (the one containing `manifest.json`). Open its Options page: server URL, token, device name, optional default device -> Save & test.

Actions:
- Toolbar icon: chat popup. The icon shows a count of unread pushes (cleared when you open the popup), or `!` while disconnected. Deleting a push takes two clicks.
- Right-click a page: push page, push screenshot of tab, push all tabs in window.
- Right-click a link, image or selected text: push link, push image (link or as an uploaded file), push selected text. Each can target all devices or one device; the default device is marked.
- Alt+Shift+U pushes the current tab and Alt+Shift+V pushes clipboard text (a URL becomes a link), both to the default device. Change keys at `chrome://extensions/shortcuts`.
- Incoming push notifications have Open and Copy buttons, and image pushes show a preview.
- Pushes that arrive while the browser is closed or offline are notified when it reconnects (one summary notification if more than 3).

## 3. Releasing the extension
Push a tag and GitHub Actions builds the zip and attaches it to a new release (the manifest version is set from the tag). The Docker image is built from the same tag.

    git tag v1.1.0
    git push origin v1.1.0

Tags must look like `v1.2.3` (numbers only) because Chrome requires numeric versions.

## 4. Android
Open your server URL in Chrome -> menu -> Install app / Add to Home screen. It then shows in Android's Share sheet, so you can share links and text straight to PushBox.

Serve over HTTPS (Nginx Proxy Manager, Caddy, Cloudflare Tunnel) for installability and the share target. Phone notifications only fire while the app is open or recently active; true background push would need Web Push or ntfy/UnifiedPush.

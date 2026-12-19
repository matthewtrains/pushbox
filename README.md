# PushBox – self-hosted Pushbullet alternative

## 1. Run the server
1. Edit `AUTH_TOKEN` in `docker-compose.yml` (long random string, e.g. `openssl rand -hex 24`).
2. `docker compose up -d --build`
3. Open `http://<server-ip>:8080`, enter the token and a name for the device, and you're in.

Data (pushes + uploaded files) lives in `./data`. Optional env vars: `MAX_FILE_MB`, `RETENTION_DAYS`, `PORT`.

## 2. Browser extension (Chrome / Edge / Brave)
1. `chrome://extensions` → enable Developer mode → Load unpacked → select the `extension` folder.
2. Open its Options page: server URL, token, device name → Save & test.
3. Click the toolbar icon for the chat popup. Right-click pages, links, images or selected text → "Push …" to a device. Shortcut: Alt+Shift+P pushes the current tab.

## 3. Android
Open your server URL in Chrome → menu → Install app / Add to Home screen. It then shows in Android's Share sheet, so you can share links and text straight to PushBox.

Note: serve over HTTPS (reverse proxy such as Nginx Proxy Manager/Caddy/Cloudflare Tunnel) for installability and for the share target. Phone notifications only fire while the app is open or recently active; true background push would need Web Push or ntfy/UnifiedPush.

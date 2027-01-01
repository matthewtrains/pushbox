# PushBox - self-hosted Pushbullet alternative

## 1. Run the server
1. Edit `AUTH_TOKEN` in `docker-compose.yml` (long random string, e.g. `openssl rand -hex 24`).
2. `docker compose up -d --build` (or pull the prebuilt image from GHCR).
3. Open `http://<server-ip>:8080`, enter the token and a name for the device, and you're in.

To update, change the image tag (e.g. `v1.3.0`) and redeploy. An exact tag is more reliable than `latest`, which TrueNAS and similar tools may not notice has changed. Every build also has a commit tag such as `sha-8f822cf`; to try a branch before merging, run the "Build Docker image" workflow on it and use its `sha-` tag. The running version is shown in the ⋮ menu, in the container log and at `/healthz`.

Data lives in `./data`: `pushbox.db` (SQLite) plus `files/` for uploads. Existing `db.json` data is imported automatically on first start and renamed to `db.json.migrated`. Optional env vars: `MAX_FILE_MB`, `RETENTION_DAYS`, `PORT`. `/healthz` is used by the Docker healthcheck.

Housekeeping runs at startup and hourly: pushes older than `RETENTION_DAYS` are deleted with their files, and uploads that were never attached to a push are removed after 24 hours. A file is only deleted once no push references it. Files are served with a sandboxing Content-Security-Policy, so an untrusted SVG or HTML upload can't run scripts on the PushBox origin.

### Development
    cd server
    npm ci
    npm test

The tests start `server.js` against a temporary data folder and exercise the API, uploads, WebSocket events, migration and housekeeping. GitHub Actions runs them on every push and pull request, and the Docker image is only built when they pass.

## 2. Browser extension (Chrome / Edge / Brave)
Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/fknjmnbnmgckfjmamlpajohpgmpomlmn); it updates itself. Then open its Options page: server URL, token, device name, optional default device -> Save & test.

To install without the store, download `pushbox-extension-vX.Y.Z.zip` from the repo's **Releases** page and unzip it. Then go to `chrome://extensions`, enable Developer mode, choose Load unpacked, and select the unzipped folder (the one containing `manifest.json`). Don't run both copies at once, or every notification appears twice.

Actions:
- Toolbar icon: chat popup. The icon shows a count of unread pushes (cleared when you open the popup), or `!` while disconnected. Deleting a push takes two clicks.
- Right-click a page: push page, push screenshot of tab, push all tabs in window.
- Right-click a link, image or selected text: push link, push image (link or as an uploaded file), push selected text. Each can target all devices or one device; the default device is marked.
- Alt+Shift+U pushes the current tab and Alt+Shift+V pushes clipboard text (a URL becomes a link), both to the default device. Change keys at `chrome://extensions/shortcuts`.
- Drag and drop: ⧉ in the popup opens PushBox in its own window, which stays open. Drop files or images on it to push them to the device chosen at the top; a dropped link is pushed as a link, and dropped text goes into the message box.
- 🔔 in the popup mutes this browser's notifications for an hour or until you turn them back on. Muted pushes still arrive and count as unread, on a grey badge.
- Incoming push notifications have Open and Copy buttons, and image pushes show a preview.
- Pushes that arrive while the browser is closed or offline are notified when it reconnects (one summary notification if more than 3).

## 3. Releasing
Push a tag and GitHub Actions builds the zip and the Android app and attaches them to a new release (the versions are set from the tag). The Docker image is built from the same tag and includes the app.

    git tag v1.1.0
    git push origin v1.1.0

The tag also sends the extension to the Chrome Web Store, where it goes live once Google approves it. Releases that don't change the extension are skipped, and a newer tag replaces a version that is still waiting for review. An update that adds a permission needs its reason filled in on the Privacy tab of the [developer dashboard](https://chrome.google.com/webstore/devconsole) first.

Tags must look like `v1.2.3` (numbers only) because Chrome requires numeric versions.

### Setting up store publishing (once)
Without this, tags still build everything else, and you upload the release zip in the dashboard yourself.

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Chrome Web Store API**.
2. Under **IAM & Admin -> Service Accounts**, create a service account. It needs no roles. On its **Keys** tab, add a JSON key; a file downloads.
3. In the developer dashboard, add the service account's email under **Account**. Copy the publisher ID from **Publisher -> Settings**.
4. In the GitHub repo, under **Settings -> Secrets and variables -> Actions**, add a *secret* `CWS_SERVICE_ACCOUNT` with the whole JSON file, and a *variable* `CWS_PUBLISHER_ID`. Then delete the file: it can publish updates to your extension.
5. Run the "Publish extension to Chrome Web Store" workflow on `main`. This only checks the login and shows the store status.

## 4. Android

### The app
On the phone, open your server URL in the browser, choose ⋮ and type `app` to download the APK that came with your server (it is also on the **Releases** page). Allow the browser to install apps when Android asks, open PushBox and enter the server address, token and a name for the phone. The app shows the same page as the browser and adds PushBox to the share menu for text, links and files.

**Updates.** The server carries the app version that belongs to it. After you update the server, the app offers its new version the next time you open it; ⋮ -> Check for updates does the same by hand. The first time, Android asks you to allow PushBox to install apps.

The app has no notifications yet. Until it does, keep the browser version below if you want them.

**Signing key.** Android only installs an update that is signed with the same key as the installed app, so the key must never change. The build reads it from two repository secrets (Settings -> Secrets and variables -> Actions): `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD`. Keep a copy somewhere safe: GitHub never shows secrets again, and if the key is lost, every phone has to uninstall the app and install it again. Without the secrets everything else still builds, only without the app.

**Development.** `android/` is a normal Gradle project (`./gradlew assembleDebug`). GitHub Actions builds it on every branch that touches it and runs `android/e2e/e2e.mjs` on an emulator: sign in, share, and update from an older build.

### Without the app
Open your server URL in Chrome -> menu -> Install app / Add to Home screen. It then shows in Android's Share sheet, so you can share links and text straight to PushBox.

Serve over HTTPS (Nginx Proxy Manager, Caddy, Cloudflare Tunnel) for installability and the share target.

### Notifications when the app is closed (Web Push)
Tap **Turn on** when PushBox offers it (phones), or choose ⋮ and type `notify` to switch it on or off for any device. It needs HTTPS, and the server needs outbound internet access to reach the browser's push service (Google for Chrome, Mozilla, Apple). On iPhone, add PushBox to the Home Screen first.

- The text is encrypted for your device, so the push service can't read it. Long text is shortened, and file pushes show only the name.
- The server creates its signing keys in `./data/vapid.json` on first start. Keep that file with your backups; if it is lost, devices re-subscribe the next time PushBox is opened on them.
- Forgetting a device (`forget NAME`) stops its notifications until PushBox is opened on it again. Changing `AUTH_TOKEN` cuts off every device until it signs in with the new token.
- If notifications arrive late, exclude Chrome from battery optimisation in Android's settings.
- Optional: set `VAPID_SUBJECT` to `mailto:you@your-domain` so a push service can contact you about problems.

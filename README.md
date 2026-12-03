# Nashik Kumbh Mela — News Sync

A small dashboard that collects Nashik Kumbh Mela headlines from Google News
(English, India) and refreshes them on a background schedule. Default: every
2 hours.

## Run on your own computer or server

You need **Node.js 18 or newer** (free from https://nodejs.org — choose the LTS
version). Nothing else to install.

### Windows

1. Install Node.js (LTS).
2. Unzip `nashik-kumbh-news-local.zip` to a folder, for example `C:\nashik-kumbh-news`.
3. Double-click `start.bat`. A black window opens and stays open: that is the
   server. Leave it open.
4. The dashboard opens in your browser by itself. If it does not, open
   http://127.0.0.1:3000 (see "If the dashboard does not open" below).

To open it on a phone or another computer on the same Wi-Fi, use
`http://YOUR-COMPUTER-IP:3000`. Windows may ask whether to allow Node through
the firewall: allow it for private networks. Find your IP with `ipconfig`.

### macOS or Linux

```
cd nashik-kumbh-news
./start.sh
```

The dashboard opens in your browser by itself. If it does not, open
http://127.0.0.1:3000.

### If port 3000 is already taken

- Windows: `set PORT=4000 && node server.js`
- macOS / Linux: `PORT=4000 node server.js`

Then open http://localhost:4000.

## If the dashboard does not open in the browser

1. **Keep the black window open.** Closing it stops the server.
2. **Type the address yourself** in the browser's address bar (the top bar
   where web addresses go, not the search box): `http://127.0.0.1:3000` and
   press Enter. If `localhost` does not work, `127.0.0.1` usually does.
3. **Try another browser** (Edge, Firefox) or a private window
   (Ctrl+Shift+N). A VPN or proxy add-on can block local pages; switch it off
   for this.
4. **Check that the server answers.** Open a second command window in the same
   folder and run `curl http://127.0.0.1:3000/api/health`.
   - `{"ok":true,...}` means the server is fine and the problem is in the browser.
   - An error means the server is not running: start it again with `start.bat`.
5. **Using another computer?** If the black window is on a different machine
   from the browser, `localhost` will not work. On the server, run `ipconfig`
   (Windows) or `hostname -I` (Linux) to find its IP address, then open
   `http://THAT-IP:3000` from the other computer. On Windows, allow the port
   through the firewall (Command Prompt as Administrator):

   ```
   netsh advfirewall firewall add rule name="Nashik Kumbh News" dir=in action=allow protocol=TCP localport=3000
   ```

## Keep it running all day

The news only updates while the server is running.

### Linux server (recommended)

Run these once from inside the unzipped folder. They create a background
service that starts at boot and restarts if it crashes.

```
sudo tee /etc/systemd/system/nashik-kumbh-news.service >/dev/null <<EOF
[Unit]
Description=Nashik Kumbh Mela News Sync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$USER
WorkingDirectory=$PWD
ExecStart=$(command -v node) $PWD/server.js
Environment=PORT=3000
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now nashik-kumbh-news
```

Check it: `systemctl status nashik-kumbh-news`
See the log: `journalctl -u nashik-kumbh-news -f`

A template is also included as `nashik-kumbh-news.service`.

### Windows

Use Task Scheduler so it starts with Windows:

1. Open **Task Scheduler** → **Create Task…**
2. **General**: Name it `Nashik Kumbh News`; tick **Run whether user is logged on or not**.
3. **Triggers** → **New…** → Begin the task: **At startup** → OK.
4. **Actions** → **New…**
   - Program/script: `C:\Program Files\nodejs\node.exe`
   - Add arguments: `C:\nashik-kumbh-news\server.js`
   - Start in: `C:\nashik-kumbh-news`
5. OK, then enter your Windows password.

If Node is installed somewhere else, find it with `where node`.

### macOS or Linux without systemd

```
npm install -g pm2
cd nashik-kumbh-news
pm2 start server.js --name nashik-kumbh-news
pm2 save
pm2 startup
```

## Put it on your own domain (optional)

`nginx-example.conf` shows how to publish the dashboard through nginx, with an
optional password. If the server is on the public internet, add the password
or restrict access, because anyone who can open the page can press Live Sync
and change the settings.

## What it does

- Pulls four Google News RSS searches: "Nashik Kumbh Mela", "Simhastha Kumbh
  Nashik", "Trimbakeshwar Kumbh Mela", "Nashik Kumbh 2027".
- Removes duplicates, drops anything older than 180 days, and keeps the newest
  400 headlines in `data/state.json`.
- Auto-syncs on the server every 2 hours, so it continues while the browser
  tab is closed, as long as the server process is running.
- Sync panel: Sync Mode (Both / Auto-Sync Only / Manual Only), Auto Interval
  (1 to 12 hours), Live Sync button, Refresh, and a countdown to the next
  auto-sync.
- Headlines that first appear in a sync are marked NEW until the next
  auto-sync. A manual sync adds to the NEW set without clearing it.
- Filters: search, source, time range (24 hours to all stored), NEW only.
- If a sync fails, the previous headlines stay and the server retries in 15
  minutes.

## Endpoints

| Method | Path            | Purpose                                             |
| ------ | --------------- | --------------------------------------------------- |
| GET    | `/`             | Dashboard, with the current state embedded in it    |
| GET    | `/api/state`    | Current settings, headlines, sync log (JSON)        |
| POST   | `/api/sync`     | Run a sync now (JSON)                               |
| POST   | `/api/settings` | Change `mode` / `intervalMinutes` (JSON)            |
| POST   | `/sync`         | Same as `/api/sync`, plain form fallback            |
| POST   | `/settings`     | Same as `/api/settings`, plain form fallback        |
| GET    | `/api/health`   | Liveness check                                      |

## Files

- `server.js` — fetch, parse, schedule, store, HTTP.
- `public/index.html` — dashboard (HTML, CSS, JavaScript in one file).
- `start.bat`, `start.sh` — start scripts for Windows and macOS/Linux; they also open the dashboard in the browser.
- `nashik-kumbh-news.service`, `nginx-example.conf` — optional server setup.
- `data/state.json` — saved settings, headlines and sync log (created on first run).

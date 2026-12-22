# FB Downloader: Backend (API)

Node.js + yt-dlp + FFmpeg. API only. The web page is in the separate **frontend** repo (Vercel).

## Deploy on Altare (Docker)

1. Push this folder to its own GitHub repo.
2. In Altare create a new app from that repo and choose **Dockerfile** (Docker) as the build type.
3. Set the app port to **3000** and make it public (https).
4. Add the environment variable **`ALLOWED_ORIGINS`** = your Vercel address, for example `https://fb-downloader.vercel.app` (no trailing slash).
5. Deploy. Open `https://<your-backend-address>/health`. You should see `{"ok":true,...}`.
6. Copy the backend address into the frontend's `config.js` (see the frontend README).

If Altare asks for a start command, use `./start.sh`.

## What the server does

| Route | Purpose |
|---|---|
| `GET /api/resolve?q=<link>` | Reads a Facebook link, returns the qualities |
| `GET /api/resolve/stream?q=<link>` | Same, with live progress |
| `POST /api/download` | Starts a download |
| `GET /api/jobs?ids=a,b` | Status of your own downloads |
| `GET /api/file/:id` | The finished file (the browser saves it) |
| `DELETE /api/jobs/:id` | Cancel / remove |
| `GET /health` | Health check |

Finished files are deleted from the server after 15 minutes (`FILE_TTL_MIN`).

## Public-server protections

Per visitor: link lookups (20/min), downloads (30/hour), running downloads (3 at once). Also a waiting-queue cap, a longest-video limit (60 min) and a CORS allow-list. All adjustable, see `.env.example`.

## Important: Facebook may block server addresses

Facebook often refuses requests from data-centre IPs ("login required" / rate limit). If lookups fail on the server but work on your PC:

1. Make sure yt-dlp is current (it updates itself on every start).
2. Export Facebook cookies from a browser as `cookies.txt` (use a spare Facebook account, never your main one), encode it (`base64 -w0 cookies.txt`, on Windows PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cookies.txt"))`) and put the result in the **`COOKIES_BASE64`** environment variable. Restart.

## Run locally

```
npm install
ALLOWED_ORIGINS=http://localhost:5500 npm start     (needs yt-dlp and ffmpeg installed)
```

## Notes

- Only Facebook links are accepted.
- Downloading videos you do not own may break Facebook's terms or copyright law. You are responsible for how the service is used.

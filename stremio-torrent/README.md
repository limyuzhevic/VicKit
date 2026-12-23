# vic-stremio-torrent

Tiny torrent-only companion for Vic's main Stremio server.

The main server (public link, settings, transcoding, cache) runs on Vic's
machine. Its network blocks BitTorrent peer connections, so only torrent
fetching runs here on Render free tier (512MB RAM is enough: the official
Stremio `server.js` engine capped at 256MB + a small secret-path proxy).

- Build downloads the official Stremio server v4.24.0 from dl.strem.io
- Only `/<TORRENT_SECRET>/<infoHash>/...` and `/create` are exposed
- `/healthz` for health checks and wake-up pings
- No transcoding here (ffmpeg disabled on purpose)

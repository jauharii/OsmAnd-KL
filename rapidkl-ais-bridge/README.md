# RapidKL to OsmAnd AIS Bridge

A lightweight, **zero-dependency** Node.js 22+ (ESM) bridge service that streams live RapidKL bus positions from the **MyRapid Bus Kiosk Pusher v7 WebSocket** directly into the **OsmAnd** mobile app using OsmAnd's built-in **Vessel tracker (AIS)** plugin over a TCP NMEA 0183 (`!AIVDM`) stream.

> **Important:** This service intentionally **never** emits `$GPRMC` or `$GPGGA` sentences, so OsmAnd never mistakes a bus coordinate for your phone's own GPS position.

## Architecture

```text
MyRapid Bus Kiosk (Pusher Protocol v7 WebSocket — auto-sharded pool)
  wss://myrapidbus.prasarana.com.my/avl/app/<KEY>?protocol=7&client=js&version=8.6.0&flash=false
  Header: Origin: https://myrapidbus.prasarana.com.my
        │
        ▼  (avl.data across all RapidKL KL + MRT Feeder route channels)
rapidkl-ais-bridge (Node.js 22+, zero npm dependencies)
  • Default ROUTES=ALL: dynamically discovers all rapid-bus-kl & rapid-bus-mrtfeeder
    routes from daily GTFS static feeds (with a complete bundled offline fallback catalog)
  • Automatically shards channels across WebSocket connections (MAX_CHANNELS_PER_SOCKET=100)
    with paced subscribe batching and dynamic updates on daily GTFS refresh
  • Parses MYT (+08:00) timestamps; drops stale (>5 min), future (>60 s), or invalid fixes
  • Daily GTFS static stops.txt enrichment (non-blocking fallback if offline)
  • Deterministic Malaysia MMSI (533XXXXXX) per bus plate
  • Encodes AIS Type 1 (168-bit position) & 2-part Type 5 (424-bit static/voyage) !AIVDM
  • Rate-limits Type 1 updates per bus (default 2 s) & replays active buses on connect
        │
        ▼  TCP NMEA 0183 stream (default 0.0.0.0:4001)
OsmAnd Mobile App (Vessel tracker / AIS plugin)
```

## Quick Start

### Node.js 22+ (22.4+ required for built-in `WebSocket` custom headers)

```bash
cd rapidkl-ais-bridge
cp .env.example .env   # optional: defaults to ROUTES=ALL (all KL + MRT feeder buses)
npm start
```

### Docker / Podman

```bash
cd rapidkl-ais-bridge
docker build -t rapidkl-ais-bridge .
docker run -d \
  --name rapidkl-ais-bridge \
  --restart unless-stopped \
  -p 127.0.0.1:4001:4001 \
  -e ROUTES=ALL \
  rapidkl-ais-bridge
```

To track only specific routes instead of all RapidKL buses, set for example `-e ROUTES=T2020,U2020`.

Replace `-p 127.0.0.1:4001:4001` with your LAN or Tailscale IP binding (for example `-p 100.x.y.z:4001:4001`) rather than exposing port `4001` to the public internet.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `ROUTES` | `ALL` | `ALL` (or `*`) for all RapidKL KL & MRT feeder routes discovered from GTFS + fallback catalog, or comma-separated IDs (e.g. `T2020,U2020`). |
| `INCLUDE_MRT_FEEDER` | `true` | Include `rapid-bus-mrtfeeder` routes when `ROUTES=ALL`. |
| `AIS_HOST` | `0.0.0.0` | TCP listen host. Bind to your Tailscale/LAN IP if desired. |
| `AIS_PORT` | `4001` | TCP listen port for OsmAnd clients. |
| `PUSHER_KEY` | `822d7c7ba5788a2509272e195c8c5e53226ec4cd` | MyRapid Pusher v7 app key. |
| `MIN_INTERVAL_MS` | `2000` | Minimum interval between Type 1 position broadcasts per bus. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent`. |
| `ROUTE_SHIP_TYPES` | `T2020:50,U2020:60` | Per-route AIS ship type overrides (`ROUTE:CODE,...`). |
| `DEFAULT_SHIP_TYPE` | `60` | Fallback ship type for unmapped trunk/other routes. |
| `TYPE5_INTERVAL_MS` | `60000` | Periodic Type 5 metadata rebroadcast interval (ms). |
| `STALE_TTL_MS` | `300000` | Drop packets older than this TTL and evict stale buses (ms). |
| `MAX_CHANNELS_PER_SOCKET` | `100` | Maximum Pusher channels subscribed per WebSocket shard. |
| `SUBSCRIBE_BATCH_SIZE` | `20` | Number of `pusher:subscribe` frames sent per paced batch. |
| `SUBSCRIBE_BATCH_DELAY_MS` | `100` | Delay (ms) between paced subscribe batches. |
| `GTFS_ENABLED` | `true` | Enable daily GTFS static `stops.txt` & `routes.txt` fetch from `api.data.gov.my`. |
| `GTFS_STARTUP_WAIT_MS` | `4000` | Max time (ms) to wait for initial GTFS route discovery before falling back to bundled catalog. |
| `GTFS_STOPS_URL` | `https://api.data.gov.my/gtfs-static/prasarana?category=rapid-bus-kl` | RapidKL KL GTFS static ZIP endpoint (also accepts comma-separated URLs). |
| `GTFS_MRT_FEEDER_URL` | `https://api.data.gov.my/gtfs-static/prasarana?category=rapid-bus-mrtfeeder` | MRT Feeder GTFS static ZIP endpoint (used when `INCLUDE_MRT_FEEDER=true`). |

### OsmAnd AIS Icon Colors (`ROUTE_SHIP_TYPES`)

In this repository's `AisObjectDrawable.java`, OsmAnd maps AIS `shipType` values as follows (with category defaults automatically applied):
- `50` (Pilot / Commercial, default for `T*` LRT/MRT feeders): light gray (`Color.LTGRAY`)
- `60` (Passenger, default for `U*` trunk routes): cyan (`Color.CYAN`)
- `40` (High-speed craft, default for `B*` BRT Sunway): blue (`Color.BLUE`)
- `36` (Sport / Sailing, default for `P*` PJ City & Nadiputra Putrajaya): yellow (`Color.YELLOW`)
- `90` (Other, default for `S*` Smart Selangor & shuttles): deep sky blue (`#00BFFF`)
- `51` (SAR): salmon (`#FA8072`)

Stationary buses (`speed === 0`) are encoded with navigational status `5` (*Moored*), so OsmAnd renders them at rest instead of moving triangles.

## Running the Self-Test

```bash
cd rapidkl-ais-bridge
npm test
```

The self-test (`test/self-test.js`) validates:
1. Type 1 (168-bit, `fillBits=0`, 28 armor chars) and 2-part Type 5 (424-bit, `fillBits=2`, 71 armor chars) `!AIVDM` encoding, CRLF termination, NMEA XOR checksums, OsmAnd sentence regex compatibility, and absence of `$GP*` GPS sentences.
2. Round-trip decoding of MMSI (`533XXXXXX`), lat/lon (within `0.0001°`, including negative coordinates), speed in knots, nav status (`0` moving / `5` moored), heading/COG, UTC second, call sign, vessel name, ship type, and sanitized/abbreviated destination.
3. MYT (`+08:00`) timestamp parsing, stale/future/invalid coordinate rejection, Type 1 rate limiting, Type 5 change/periodic triggers, and >5 min eviction.
4. `ROUTES=ALL` catalog loading (all 138 `rapid-bus-kl` + 5 extra kiosk + 91 `rapid-bus-mrtfeeder` routes with `INCLUDE_MRT_FEEDER` toggle), official route labels (`B1000`, `S0040`, `P0010`, `S6060`, `U1708`, `T3008`), category ship types, and plate-preserving 20-char `vesselName` formatting.
5. Pure-Node GTFS ZIP (`DEFLATE` and `STORE`) extraction and merging of `stops.txt` + `routes.txt` across multiple feeds, plus offline/partial failure resilience.
6. End-to-end mock Pusher v7 WebSocket tests verifying `Origin` header, subscriptions, `pusher:ping`/`pong`, live broadcast, instant replay on second TCP client connect, automatic reconnect + resubscription, WebSocket sharding (`PusherPool`), and dynamic route subscribe/unsubscribe (`setRoutes`).

## OsmAnd Setup Guide

1. **Enable the plugin**
   - Open `Main Menu → Plugins → Vessel tracker (AIS)` (labelled `AIS vessel tracker` in older OsmAnd versions) and toggle it **On**.
   - Open the plugin **Settings** (choose the profile you want to view buses in).

2. **Configure the TCP connection**
   - Tap **Connection** → select **TCP**.
   - **IP address / Host:** your server's LAN IP or **Tailscale IP** (recommended).
   - **Port:** `4001`.
   - Tap **Save**.
   - Leave **Use as location source** turned **OFF**.

3. **Disable CPA collision alarms**
   - Go to **Collision warning (CPA)** and switch **Collision warning** **OFF** so nearby or approaching buses do not flash red collision warnings.

4. **Set visibility timeouts**
   - Go to **Objects visibility**:
     - **Mark as outdated** (*Ship outdated timeout*): set to **`2–4 min`** so buses with temporarily lost signal are visibly crossed out quickly.
     - **Hide after** (*Timeout for visibility when ship is lost*): set to **`5 min`** to match the bridge's 5-minute stale eviction window.

5. **Run safely behind Tailscale (recommended)**
   - Do **not** port-forward TCP `4001` on your router or open it to the public internet (TCP NMEA 0183 has no built-in authentication or TLS).
   - Install Tailscale on both the server running `rapidkl-ais-bridge` and your phone.
   - Bind the bridge to the server's Tailscale IP (`AIS_HOST=100.x.y.z`) or restrict firewall access on port `4001` to the `tailscale0` interface.
   - Point OsmAnd's **Connection → TCP** host to the server's `100.x.y.z` Tailscale IP (or MagicDNS name) and port `4001`.

6. **Optional background updates**
   - Toggle **Run in background** on only if you want OsmAnd to keep the TCP socket open while switched away from the map.

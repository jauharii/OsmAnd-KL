import path from 'node:path';
import zlib from 'node:zlib';
import {
  DEFAULT_GTFS_REFRESH_MS,
  DEFAULT_GTFS_STOPS_URL,
} from './config.js';
import {
  EXTRA_KIOSK_ROUTES,
  FALLBACK_MRT_FEEDER_ROUTES,
  buildRouteCatalog,
} from './defaultRoutes.js';
import { sanitizeAisText } from './aisEncoder.js';

const EOCD_SIGNATURE = 0x06054b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_ZIP_COMMENT_LEN = 0xffff;

export function extractFileFromZip(buffer, targetBasename = 'stops.txt') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Invalid ZIP buffer: too short');
  }

  const minOffset = Math.max(0, buffer.length - 22 - MAX_ZIP_COMMENT_LEN);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: EOCD record not found');
  }

  const cdEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const targetLower = targetBasename.toLowerCase();

  let offset = cdOffset;
  for (let i = 0; i < cdEntries; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CD_HEADER_SIGNATURE) {
      throw new Error(`Invalid ZIP central directory header at offset ${offset}`);
    }

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const fileName = buffer.toString('utf8', offset + 46, offset + 46 + fileNameLen);
    offset += 46 + fileNameLen + extraLen + commentLen;

    if (path.posix.basename(fileName).toLowerCase() !== targetLower) {
      continue;
    }

    if (
      localHeaderOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE
    ) {
      throw new Error(`Invalid ZIP local header for ${fileName}`);
    }

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`Truncated ZIP entry data for ${fileName}`);
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    if (method === 0) {
      return Buffer.from(compressed);
    }
    if (method === 8) {
      return zlib.inflateRawSync(compressed);
    }
    throw new Error(`Unsupported ZIP compression method ${method} for ${fileName}`);
  }

  throw new Error(`ZIP entry not found: ${targetBasename}`);
}

function parseCsvRows(csvText) {
  const text = csvText.charCodeAt(0) === 0xfeff ? csvText.slice(1) : csvText;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

export function parseStopsCsv(csvText) {
  const rows = parseCsvRows(String(csvText ?? ''));
  const stops = new Map();
  if (rows.length < 2) return stops;

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const idIdx = headers.indexOf('stop_id');
  const nameIdx = headers.indexOf('stop_name');
  const codeIdx = headers.indexOf('stop_code');

  if (idIdx === -1 || nameIdx === -1) {
    throw new Error('stops.txt missing required stop_id or stop_name columns');
  }

  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i];
    const stopId = String(cols[idIdx] ?? '').trim();
    if (!stopId) continue;

    const rawName = sanitizeAisText(cols[nameIdx] ?? '');
    if (!rawName) continue;

    const stopCode = codeIdx >= 0 ? sanitizeAisText(cols[codeIdx] ?? '') : '';
    let displayName = rawName;
    if (
      stopCode &&
      stopCode !== stopId.toUpperCase() &&
      !rawName.includes(stopCode)
    ) {
      displayName = `${stopCode} ${rawName}`;
    }

    stops.set(stopId, displayName);
  }

  return stops;
}

export function parseRoutesCsv(csvText) {
  const rows = parseCsvRows(String(csvText ?? ''));
  const klRoutes = [];
  const mrtFeederRoutes = [];
  if (rows.length < 2) return { klRoutes, mrtFeederRoutes };

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const idIdx = headers.indexOf('route_id');
  const shortIdx = headers.indexOf('route_short_name');
  const longIdx = headers.indexOf('route_long_name');

  if (idIdx === -1) {
    throw new Error('routes.txt missing required route_id column');
  }

  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i];
    const routeId = String(cols[idIdx] ?? '').trim();
    if (!routeId) continue;

    const shortName = shortIdx >= 0 ? String(cols[shortIdx] ?? '').trim() : '';
    const longName = longIdx >= 0 ? String(cols[longIdx] ?? '').trim() : '';
    const label = (shortName || longName || routeId).trim();

    if (/^\d{8,}$/.test(routeId) && /^[A-Z]{0,3}\d+[A-Z]?$/i.test(shortName || longName)) {
      mrtFeederRoutes.push((shortName || longName).trim().toUpperCase());
    } else {
      klRoutes.push([routeId.toUpperCase(), (shortName || routeId).trim() || label]);
    }
  }

  return { klRoutes, mrtFeederRoutes };
}

export class StopsCache {
  constructor({
    url = DEFAULT_GTFS_STOPS_URL,
    urls = null,
    refreshMs = DEFAULT_GTFS_REFRESH_MS,
    enabled = true,
    includeMrtFeeder = true,
    onRoutesUpdated = null,
    timeoutMs = 30_000,
    logger = null,
    fetchImpl = globalThis.fetch,
  } = {}) {
    const configuredUrls = Array.isArray(urls) && urls.length > 0 ? urls : [url];
    this.urls = configuredUrls.map((u) => String(u ?? '').trim()).filter(Boolean);
    this.url = this.urls[0] ?? DEFAULT_GTFS_STOPS_URL;
    this.refreshMs = refreshMs;
    this.enabled = enabled;
    this.includeMrtFeeder = includeMrtFeeder;
    this.onRoutesUpdated = onRoutesUpdated;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.stops = new Map();
    this.routeLabels = new Map();
    this.discoveredRoutes = [];
    this.lastMrtFeederRoutes = [];
    this.timer = null;
    this.refreshing = false;
    this.initialRefreshPromise = null;
  }

  get size() {
    return this.stops.size;
  }

  getStopName(busstopId) {
    if (busstopId === null || busstopId === undefined) return null;
    const key = String(busstopId).trim();
    if (!key) return null;
    return this.stops.get(key) ?? null;
  }

  getRouteLabel(routeId) {
    if (routeId === null || routeId === undefined) return null;
    const key = String(routeId).trim().toUpperCase();
    if (!key) return null;
    return this.routeLabels.get(key) ?? null;
  }

  getDiscoveredRoutes() {
    return [...this.discoveredRoutes];
  }

  async refresh() {
    if (!this.enabled || this.refreshing || typeof this.fetchImpl !== 'function') {
      return false;
    }

    this.refreshing = true;
    try {
      const mergedStops = new Map();
      const allKlRoutes = [];
      const allMrtFeederRoutes = [];
      let succeededFeeds = 0;
      let sawRoutesFile = false;

      for (const feedUrl of this.urls) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          timer.unref?.();

          let response;
          try {
            response = await this.fetchImpl(feedUrl, { signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }

          if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
          }

          const buffer = Buffer.from(await response.arrayBuffer());
          const stopsBuf = extractFileFromZip(buffer, 'stops.txt');
          const feedStops = parseStopsCsv(stopsBuf.toString('utf8'));
          for (const [id, name] of feedStops) {
            mergedStops.set(id, name);
          }

          try {
            const routesBuf = extractFileFromZip(buffer, 'routes.txt');
            const parsed = parseRoutesCsv(routesBuf.toString('utf8'));
            allKlRoutes.push(...parsed.klRoutes);
            allMrtFeederRoutes.push(...parsed.mrtFeederRoutes);
            sawRoutesFile = true;
          } catch (routeErr) {
            if (!String(routeErr?.message ?? '').includes('ZIP entry not found')) {
              this.logger?.warn(`Failed to parse routes.txt from ${feedUrl}: ${routeErr.message}`);
            }
          }

          succeededFeeds += 1;
        } catch (feedErr) {
          this.logger?.warn(`GTFS feed refresh failed for ${feedUrl}: ${feedErr.message}`);
        }
      }

      if (succeededFeeds === 0) {
        this.logger?.warn('GTFS stops refresh failed for all feeds (continuing without blocking)');
        return false;
      }

      if (mergedStops.size > 0) {
        this.stops = mergedStops;
      }

      if (sawRoutesFile) {
        if (allMrtFeederRoutes.length > 0) {
          this.lastMrtFeederRoutes = allMrtFeederRoutes;
        }
        const effectiveMrtRoutes =
          allMrtFeederRoutes.length > 0
            ? allMrtFeederRoutes
            : this.lastMrtFeederRoutes.length > 0
              ? this.lastMrtFeederRoutes
              : FALLBACK_MRT_FEEDER_ROUTES;

        const catalog = buildRouteCatalog({
          klRoutes: allKlRoutes,
          extraRoutes: EXTRA_KIOSK_ROUTES,
          mrtFeederRoutes: effectiveMrtRoutes,
          includeMrtFeeder: this.includeMrtFeeder,
        });
        this.discoveredRoutes = catalog.routes;
        this.routeLabels = catalog.routeLabels;
        this.onRoutesUpdated?.({
          routes: [...this.discoveredRoutes],
          routeLabels: this.routeLabels,
        });
      }

      this.logger?.info(
        `Loaded ${this.stops.size} stops and ${this.discoveredRoutes.length} route channels from ${succeededFeeds} GTFS feed(s)`
      );
      return true;
    } catch (err) {
      this.logger?.warn(`GTFS stops refresh failed (continuing without blocking): ${err.message}`);
      return false;
    } finally {
      this.refreshing = false;
    }
  }

  start() {
    if (!this.enabled || this.timer) return this.initialRefreshPromise;
    // Non-blocking startup refresh so live WebSocket ingestion starts immediately.
    this.initialRefreshPromise = this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.refreshMs);
    this.timer.unref?.();
    return this.initialRefreshPromise;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

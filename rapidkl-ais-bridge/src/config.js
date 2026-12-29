import fs from 'node:fs';
import path from 'node:path';
import { buildRouteCatalog } from './defaultRoutes.js';

export const DEFAULT_PUSHER_HOST = 'myrapidbus.prasarana.com.my';
export const DEFAULT_PUSHER_ORIGIN = `https://${DEFAULT_PUSHER_HOST}`;
export const DEFAULT_PUSHER_KEY = '822d7c7ba5788a2509272e195c8c5e53226ec4cd';
export const DEFAULT_ROUTES_SETTING = 'ALL';
export const DEFAULT_GTFS_STOPS_URL =
  'https://api.data.gov.my/gtfs-static/prasarana?category=rapid-bus-kl';
export const DEFAULT_GTFS_MRT_FEEDER_URL =
  'https://api.data.gov.my/gtfs-static/prasarana?category=rapid-bus-mrtfeeder';
export const DEFAULT_GTFS_REFRESH_MS = 24 * 60 * 60 * 1000;

export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!key || Object.prototype.hasOwnProperty.call(process.env, key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }

  return true;
}

export function formatPublicRoute(routeId, routeLabels = null) {
  const normalized = String(routeId ?? '').trim().toUpperCase();
  if (!normalized) return '';

  if (routeLabels instanceof Map && routeLabels.has(normalized)) {
    const mapped = String(routeLabels.get(normalized) ?? '').trim().toUpperCase();
    if (mapped) {
      if (mapped.length > 12) {
        const parenCode = mapped.match(/\(([A-Z0-9]+)\)$/);
        if (parenCode) return parenCode[1];
      }
      return mapped;
    }
  }

  // Fallback heuristics for RapidKL internal route codes:
  // e.g. U2020 -> 202, U1708 -> 170, U202A -> 202A, T2020 -> T202, T3008 -> T300,
  // T7532 -> T753, T4001 -> T400B, P1010 -> P101, P0010 -> PJ01, B1000 -> SUNWAY LINE
  const urbanVariant = normalized.match(/^U(\d{3})[08]([A-Z]?)$/);
  if (urbanVariant) return `${urbanVariant[1]}${urbanVariant[2]}`;

  const urbanAlpha = normalized.match(/^U(\d{3}[A-Z]+)$/);
  if (urbanAlpha) return urbanAlpha[1];

  const feederVariant = normalized.match(/^T(\d{3})[082]([A-Z]?)$/);
  if (feederVariant) return `T${feederVariant[1]}${feederVariant[2]}`;

  const feederBranch = normalized.match(/^T(\d{3})[19]$/);
  if (feederBranch) return `T${feederBranch[1]}B`;

  const putrajaya = normalized.match(/^P(1\d{2})0$/);
  if (putrajaya) return `P${putrajaya[1]}`;

  const pjCity = normalized.match(/^P00(\d)0$/);
  if (pjCity) return `PJ0${pjCity[1]}`;

  if (normalized === 'B1000') return 'SUNWAY LINE';

  return normalized;
}

export function parseRouteShipTypes(raw) {
  const map = new Map([
    ['T2020', 50],
    ['U2020', 60],
  ]);

  if (!raw || typeof raw !== 'string') return map;

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [routeRaw, codeRaw] = trimmed.split(':');
    const route = String(routeRaw ?? '').trim().toUpperCase();
    const code = Number.parseInt(String(codeRaw ?? '').trim(), 10);
    if (route && Number.isInteger(code) && code >= 0 && code <= 255) {
      map.set(route, code);
    }
  }

  return map;
}

export function resolveShipType(routeId, routeShipTypes, defaultShipType = 60) {
  const normalized = String(routeId ?? '').trim().toUpperCase();
  if (routeShipTypes instanceof Map && routeShipTypes.has(normalized)) {
    return routeShipTypes.get(normalized);
  }
  if (/^T\d+/.test(normalized)) return 50; // LRT / MRT feeder
  if (/^B\d+/.test(normalized)) return 40; // BRT Sunway
  if (/^P\d+/.test(normalized)) return 36; // PJ City / Nadiputra Putrajaya
  if (/^S\d+/.test(normalized)) return 90; // Smart Selangor / special shuttles
  return defaultShipType;
}

function parsePositiveInt(raw, fallback, min = 0) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseRoutesConfig(raw, includeMrtFeeder) {
  const catalog = buildRouteCatalog({ includeMrtFeeder });
  const trimmed = String(raw ?? '').trim().toUpperCase();
  if (!trimmed || trimmed === 'ALL' || trimmed === '*') {
    return {
      routeMode: 'all',
      routes: catalog.routes,
      routeLabels: catalog.routeLabels,
    };
  }

  const seen = new Set();
  const routes = [];
  for (const part of String(raw).split(',')) {
    const route = part.trim().toUpperCase();
    if (route && !seen.has(route)) {
      seen.add(route);
      routes.push(route);
    }
  }

  if (routes.length === 0) {
    return {
      routeMode: 'all',
      routes: catalog.routes,
      routeLabels: catalog.routeLabels,
    };
  }

  return {
    routeMode: 'explicit',
    routes,
    routeLabels: catalog.routeLabels,
  };
}

export function loadConfig(env = process.env) {
  const pusherKey = String(env.PUSHER_KEY || DEFAULT_PUSHER_KEY).trim();
  const pusherHost = String(env.PUSHER_HOST || DEFAULT_PUSHER_HOST).trim();
  const pusherOrigin = String(env.PUSHER_ORIGIN || DEFAULT_PUSHER_ORIGIN).trim();
  const pusherUrl =
    String(env.PUSHER_URL || '').trim() ||
    `wss://${pusherHost}/avl/app/${encodeURIComponent(pusherKey)}?protocol=7&client=js&version=8.6.0&flash=false`;

  const includeMrtFeeder = parseBoolean(env.INCLUDE_MRT_FEEDER, true);
  const { routeMode, routes, routeLabels } = parseRoutesConfig(
    env.ROUTES ?? DEFAULT_ROUTES_SETTING,
    includeMrtFeeder
  );

  const explicitGtfsUrls = String(env.GTFS_STOPS_URL ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  const mrtFeederUrl = String(env.GTFS_MRT_FEEDER_URL || DEFAULT_GTFS_MRT_FEEDER_URL).trim();
  const gtfsUrls =
    explicitGtfsUrls.length > 0
      ? explicitGtfsUrls
      : [DEFAULT_GTFS_STOPS_URL, ...(includeMrtFeeder ? [mrtFeederUrl] : [])];

  const defaultShipType = Math.min(255, parsePositiveInt(env.DEFAULT_SHIP_TYPE, 60, 0));

  return Object.freeze({
    routeMode,
    includeMrtFeeder,
    routes,
    fallbackRouteLabels: routeLabels,
    aisHost: String(env.AIS_HOST || '0.0.0.0').trim(),
    aisPort: parsePositiveInt(env.AIS_PORT, 4001, 1),
    pusherKey,
    pusherHost,
    pusherOrigin,
    pusherUrl,
    minIntervalMs: parsePositiveInt(env.MIN_INTERVAL_MS, 2000, 0),
    type5IntervalMs: parsePositiveInt(env.TYPE5_INTERVAL_MS, 60_000, 1000),
    staleTtlMs: parsePositiveInt(env.STALE_TTL_MS, 300_000, 1000),
    maxFutureMs: parsePositiveInt(env.MAX_FUTURE_MS, 60_000, 0),
    gtfsEnabled: parseBoolean(env.GTFS_ENABLED, true),
    gtfsUrls: Object.freeze(gtfsUrls),
    gtfsStopsUrl: gtfsUrls[0],
    gtfsRefreshMs: parsePositiveInt(env.GTFS_REFRESH_MS, DEFAULT_GTFS_REFRESH_MS, 60_000),
    gtfsStartupWaitMs: parsePositiveInt(env.GTFS_STARTUP_WAIT_MS, 4000, 0),
    maxChannelsPerSocket: parsePositiveInt(env.MAX_CHANNELS_PER_SOCKET, 100, 1),
    subscribeBatchSize: parsePositiveInt(env.SUBSCRIBE_BATCH_SIZE, 20, 1),
    subscribeBatchDelayMs: parsePositiveInt(env.SUBSCRIBE_BATCH_DELAY_MS, 100, 0),
    routeShipTypes: parseRouteShipTypes(env.ROUTE_SHIP_TYPES),
    defaultShipType,
    logLevel: String(env.LOG_LEVEL || 'info').trim().toLowerCase(),
  });
}

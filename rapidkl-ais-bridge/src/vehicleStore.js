import {
  busNoToMmsi,
  encodeType1,
  encodeType5,
  formatDestination,
  normalizeBusNo,
  sanitizeAisText,
} from './aisEncoder.js';
import { formatPublicRoute, resolveShipType } from './config.js';

const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE_DT_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

export function parseGpsTimestamp(dtGps) {
  if (typeof dtGps !== 'string') return null;
  const trimmed = dtGps.trim();
  if (!trimmed) return null;

  let isoCandidate;
  if (TZ_SUFFIX_RE.test(trimmed)) {
    isoCandidate = trimmed.replace(' ', 'T');
  } else if (NAIVE_DT_RE.test(trimmed)) {
    // MyRapid timestamps are Malaysia Time (Asia/Kuala_Lumpur, UTC+08:00).
    isoCandidate = `${trimmed.replace(' ', 'T')}+08:00`;
  } else {
    return null;
  }

  const ms = Date.parse(isoCandidate);
  return Number.isFinite(ms) ? ms : null;
}

export class VehicleStore {
  constructor({
    routeShipTypes = new Map(),
    defaultShipType = 60,
    minIntervalMs = 2000,
    type5IntervalMs = 60_000,
    staleTtlMs = 300_000,
    maxFutureMs = 60_000,
    stopsCache = null,
    fallbackRouteLabels = null,
    logger = null,
  } = {}) {
    this.routeShipTypes = routeShipTypes;
    this.defaultShipType = defaultShipType;
    this.minIntervalMs = minIntervalMs;
    this.type5IntervalMs = type5IntervalMs;
    this.staleTtlMs = staleTtlMs;
    this.maxFutureMs = maxFutureMs;
    this.stopsCache = stopsCache;
    this.fallbackRouteLabels = fallbackRouteLabels;
    this.logger = logger;
    this.vehicles = new Map();
    this.seqCounter = 0;
  }

  get size() {
    return this.vehicles.size;
  }

  nextSeqId() {
    const seq = this.seqCounter;
    this.seqCounter = (this.seqCounter + 1) % 10;
    return seq;
  }

  resolvePublicRoute(route) {
    const liveLabel = this.stopsCache?.getRouteLabel?.(route);
    if (liveLabel) {
      return formatPublicRoute(route, new Map([[route, liveLabel]]));
    }
    return formatPublicRoute(route, this.fallbackRouteLabels);
  }

  buildVesselName(publicRoute, busNo) {
    const maxRouteLen = Math.max(4, 20 - 1 - busNo.length);
    const compactRoute = sanitizeAisText(publicRoute, maxRouteLen);
    return compactRoute ? `${compactRoute} ${busNo}` : busNo;
  }

  buildDestination(dir, busstopId) {
    const stopName = this.stopsCache ? this.stopsCache.getStopName(busstopId) : null;
    return formatDestination(dir, stopName);
  }

  ingest(rawPayload, { channelRoute = '', nowMs = Date.now() } = {}) {
    if (!rawPayload || typeof rawPayload !== 'object') {
      return { accepted: false, reason: 'invalid_payload' };
    }

    const busNo = normalizeBusNo(rawPayload.bus_no);
    if (!busNo) {
      return { accepted: false, reason: 'missing_bus_no' };
    }

    const gpsTimeMs = parseGpsTimestamp(rawPayload.dt_gps);
    if (gpsTimeMs === null) {
      return { accepted: false, reason: 'invalid_timestamp', busNo };
    }

    if (nowMs - gpsTimeMs > this.staleTtlMs) {
      return { accepted: false, reason: 'stale_packet', busNo };
    }

    if (gpsTimeMs - nowMs > this.maxFutureMs) {
      return { accepted: false, reason: 'future_packet', busNo };
    }

    const latitude = Number(rawPayload.latitude);
    const longitude = Number(rawPayload.longitude);
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      (latitude === 0 && longitude === 0)
    ) {
      return { accepted: false, reason: 'invalid_coordinates', busNo };
    }

    const route = String(rawPayload.route || channelRoute || '').trim().toUpperCase();
    const publicRoute = this.resolvePublicRoute(route);
    const dir = String(rawPayload.dir ?? '').trim();
    const busstopId =
      rawPayload.busstop_id === null || rawPayload.busstop_id === undefined
        ? ''
        : String(rawPayload.busstop_id).trim();

    const mmsi = busNoToMmsi(busNo);
    const shipType = resolveShipType(route, this.routeShipTypes, this.defaultShipType);
    const callSign = busNo.slice(0, 7);
    const vesselName = this.buildVesselName(publicRoute, busNo);
    const destination = this.buildDestination(dir, busstopId);
    const utcSeconds = new Date(gpsTimeMs).getUTCSeconds();

    const type1Sentence = encodeType1({
      mmsi,
      speedKmh: rawPayload.speed,
      latitude,
      longitude,
      angle: rawPayload.angle,
      utcSeconds,
    });

    const existing = this.vehicles.get(busNo);
    const isNew = !existing;
    const metadataChanged =
      !existing ||
      existing.route !== route ||
      existing.vesselName !== vesselName ||
      existing.dir !== dir ||
      existing.busstopId !== busstopId ||
      existing.destination !== destination ||
      existing.shipType !== shipType;
    const type5Due =
      isNew || metadataChanged || nowMs - existing.lastType5SentAtMs >= this.type5IntervalMs;
    const type1Due = isNew || nowMs - existing.lastType1SentAtMs >= this.minIntervalMs;

    let type5Sentences = existing?.lastType5Sentences ?? null;
    let lastType5SentAtMs = existing?.lastType5SentAtMs ?? 0;
    const sentences = [];

    if (type5Due) {
      type5Sentences = encodeType5({
        mmsi,
        callSign,
        vesselName,
        shipType,
        destination,
        seqId: this.nextSeqId(),
      });
      lastType5SentAtMs = nowMs;
      sentences.push(...type5Sentences);
    }

    let lastType1SentAtMs = existing?.lastType1SentAtMs ?? 0;
    if (type1Due) {
      lastType1SentAtMs = nowMs;
      sentences.push(type1Sentence);
    }

    this.vehicles.set(busNo, {
      busNo,
      mmsi,
      route,
      publicRoute,
      dir,
      busstopId,
      callSign,
      vesselName,
      shipType,
      destination,
      latitude,
      longitude,
      gpsTimeMs,
      receivedAtMs: nowMs,
      lastType1SentAtMs,
      lastType5SentAtMs,
      lastType1Sentence: type1Sentence,
      lastType5Sentences: type5Sentences,
    });

    return {
      accepted: true,
      isNew,
      busNo,
      mmsi,
      route,
      sentences,
    };
  }

  evictStale(nowMs = Date.now()) {
    let evicted = 0;
    for (const [busNo, record] of this.vehicles) {
      if (nowMs - record.receivedAtMs > this.staleTtlMs || nowMs - record.gpsTimeMs > this.staleTtlMs) {
        this.vehicles.delete(busNo);
        evicted += 1;
      }
    }
    if (evicted > 0) {
      this.logger?.debug(`Evicted ${evicted} stale vehicle(s); active=${this.vehicles.size}`);
    }
    return evicted;
  }

  collectPeriodicType5(nowMs = Date.now()) {
    this.evictStale(nowMs);
    const sentences = [];

    for (const record of this.vehicles.values()) {
      const publicRoute = this.resolvePublicRoute(record.route);
      const vesselName = this.buildVesselName(publicRoute, record.busNo);
      const destination = this.buildDestination(record.dir, record.busstopId);
      const metadataChanged =
        destination !== record.destination || vesselName !== record.vesselName;
      if (!metadataChanged && nowMs - record.lastType5SentAtMs < this.type5IntervalMs) {
        continue;
      }

      const type5 = encodeType5({
        mmsi: record.mmsi,
        callSign: record.callSign,
        vesselName,
        shipType: record.shipType,
        destination,
        seqId: this.nextSeqId(),
      });
      record.publicRoute = publicRoute;
      record.vesselName = vesselName;
      record.destination = destination;
      record.lastType5Sentences = type5;
      record.lastType5SentAtMs = nowMs;
      sentences.push(...type5);
    }

    return sentences;
  }

  getReplaySentences(nowMs = Date.now()) {
    this.evictStale(nowMs);
    const sentences = [];

    for (const record of this.vehicles.values()) {
      if (Array.isArray(record.lastType5Sentences)) {
        sentences.push(...record.lastType5Sentences);
      }
      if (record.lastType1Sentence) {
        sentences.push(record.lastType1Sentence);
      }
    }

    return sentences;
  }
}

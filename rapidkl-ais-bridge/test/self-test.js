import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  busNoToMmsi,
  computeNmeaChecksum,
  decodeAivdm,
  encodeType1,
  encodeType5,
  formatDestination,
} from '../src/aisEncoder.js';
import { RapidKlAisBridge } from '../src/bridge.js';
import {
  DEFAULT_GTFS_MRT_FEEDER_URL,
  DEFAULT_GTFS_STOPS_URL,
  formatPublicRoute,
  loadConfig,
  parseRouteShipTypes,
  resolveShipType,
} from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { extractFileFromZip, parseRoutesCsv, parseStopsCsv, StopsCache } from '../src/stopsCache.js';
import { parseGpsTimestamp, VehicleStore } from '../src/vehicleStore.js';

const OSMAND_SENTENCE_RE = /^[![][A-Z0-9]{3,10},[\x20-\x7F]*\*[A-F0-9]{2}\r\n$/;

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.method ?? 8;
    const dataBuf = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14); // CRC32 unused by extractor
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function sendWsText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function attachWsDecoder(socket, onText) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(offset + maskLen + len);
      if (opcode === 0x1) {
        onText(payload.toString('utf8'));
      } else if (opcode === 0x8) {
        socket.end();
        return;
      } else if (opcode === 0x9) {
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      }
    }
  });
}

function waitForSentences(socket, count, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const collected = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${count} sentences; got ${collected.length}: ${collected.join('')}`));
    }, timeoutMs);

    const onData = (chunk) => {
      buffered += chunk.toString('utf8');
      let idx;
      while ((idx = buffered.indexOf('\r\n')) !== -1) {
        const sentence = buffered.slice(0, idx + 2);
        buffered = buffered.slice(idx + 2);
        collected.push(sentence);
        if (collected.length >= count) {
          cleanup();
          resolve(collected);
          return;
        }
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
    };

    socket.on('data', onData);
    socket.on('error', onError);
  });
}

function assertValidAivdmSentence(sentence) {
  assert.ok(sentence.startsWith('!AIVDM,'), `Expected !AIVDM prefix: ${sentence}`);
  assert.ok(sentence.endsWith('\r\n'), `Expected CRLF ending: ${JSON.stringify(sentence)}`);
  assert.ok(!sentence.startsWith('$GP'), `Forbidden GPS sentence emitted: ${sentence}`);
  assert.ok(sentence.length <= 82, `Sentence exceeds NMEA 82-char limit (${sentence.length}): ${sentence}`);
  assert.match(sentence, OSMAND_SENTENCE_RE, `Sentence fails OsmAnd validator regex: ${sentence}`);

  const starIdx = sentence.indexOf('*');
  const body = sentence.slice(1, starIdx);
  const checksum = sentence.slice(starIdx + 1, starIdx + 3);
  assert.equal(checksum, computeNmeaChecksum(body), `Invalid checksum for ${sentence}`);
}

test('encodes and round-trip decodes T2020 and U2020 payloads (moving & moored)', () => {
  const t2020Payload = {
    dt_received: '2026-12-29 15:38:09',
    dt_gps: '2026-12-29 15:38:11',
    latitude: 3.21945,
    longitude: 101.7217916,
    dir: '02',
    speed: 31,
    angle: 275,
    route: 'T2020',
    bus_no: 'WC4436C',
    busstop_id: '1001831',
    is_inside_endstop: 'start',
    is_inside_shape: 1,
    engine_status: '1',
    source: 'traccar',
    region: 'rkl',
  };

  const u2020ParkedPayload = {
    dt_received: '2026-12-29 15:38:10',
    dt_gps: '2026-12-29 15:38:12',
    latitude: 3.210125,
    longitude: 101.700512,
    dir: '01',
    speed: 0,
    angle: 90,
    route: 'U2020',
    bus_no: 'WVC3485',
    busstop_id: null,
  };

  assert.equal(formatPublicRoute('T2020'), 'T202');
  assert.equal(formatPublicRoute('U2020'), '202');
  assert.equal(formatPublicRoute('U202A'), '202A');
  assert.equal(formatPublicRoute('T202A'), 'T202A');

  const stops = new StopsCache({ enabled: false });
  stops.stops = new Map([['1001831', 'KL195 LRT MELATI']]);

  const nowMs = Date.parse('2026-12-29T15:38:15+08:00');
  const store = new VehicleStore({
    routeShipTypes: parseRouteShipTypes('T2020:50,U2020:60'),
    stopsCache: stops,
  });

  // Check T2020 (moving)
  const r1 = store.ingest(t2020Payload, { nowMs });
  assert.equal(r1.accepted, true);
  assert.equal(r1.sentences.length, 3); // Type 5 (2 fragments) + Type 1 (1 fragment)
  for (const s of r1.sentences) {
    assertValidAivdmSentence(s);
  }

  const mmsi1 = busNoToMmsi('WC4436C');
  assert.equal(mmsi1, busNoToMmsi(' wc4436c '));
  assert.match(String(mmsi1), /^533\d{6}$/);

  const t1Fields = r1.sentences[2].split(',');
  assert.equal(t1Fields[5].length, 28);
  assert.ok(t1Fields[6].startsWith('0*'));

  const d5_1 = decodeAivdm(r1.sentences.slice(0, 2));
  assert.equal(d5_1.messageType, 5);
  assert.equal(d5_1.bitLength, 424);
  assert.equal(d5_1.fillBits, 2);
  assert.equal(d5_1.mmsi, mmsi1);
  assert.equal(d5_1.callSign, 'WC4436C');
  assert.equal(d5_1.vesselName, 'T202 WC4436C');
  assert.equal(d5_1.shipType, 50);
  assert.equal(d5_1.destination, 'D02 KL195 LRT MELATI');
  assert.equal(d5_1.epfdType, 1);
  assert.equal(d5_1.etaHour, 24);
  assert.equal(d5_1.etaMinute, 60);

  const d1_1 = decodeAivdm(r1.sentences[2]);
  assert.equal(d1_1.messageType, 1);
  assert.equal(d1_1.bitLength, 168);
  assert.equal(d1_1.fillBits, 0);
  assert.equal(d1_1.mmsi, mmsi1);
  assert.equal(d1_1.navStatus, 0);
  assert.equal(d1_1.rot, -128);
  assert.equal(d1_1.posAccuracy, 1);
  assert.ok(Math.abs(d1_1.sogKnots - 31 / 1.852) < 0.1);
  assert.ok(Math.abs(d1_1.latitude - 3.21945) < 0.0001);
  assert.ok(Math.abs(d1_1.longitude - 101.7217916) < 0.0001);
  assert.equal(d1_1.cog, 275);
  assert.equal(d1_1.trueHeading, 275);
  assert.equal(d1_1.timestamp, 11);

  // Check U2020 (parked/moored + unmapped/null busstop_id fallback)
  const r2 = store.ingest(u2020ParkedPayload, { nowMs });
  assert.equal(r2.accepted, true);
  assert.equal(r2.sentences.length, 3);
  for (const s of r2.sentences) {
    assertValidAivdmSentence(s);
  }

  const mmsi2 = busNoToMmsi('WVC3485');
  assert.match(String(mmsi2), /^533\d{6}$/);
  assert.notEqual(mmsi1, mmsi2);

  const d5_2 = decodeAivdm(r2.sentences.slice(0, 2));
  assert.equal(d5_2.callSign, 'WVC3485');
  assert.equal(d5_2.vesselName, '202 WVC3485');
  assert.equal(d5_2.shipType, 60);
  assert.equal(d5_2.destination, 'DIR 01');

  const d1_2 = decodeAivdm(r2.sentences[2]);
  assert.equal(d1_2.navStatus, 5);
  assert.equal(d1_2.sogKnots, 0);
  assert.ok(Math.abs(d1_2.latitude - 3.210125) < 0.0001);
  assert.ok(Math.abs(d1_2.longitude - 101.700512) < 0.0001);
  assert.equal(d1_2.cog, 90);
  assert.equal(d1_2.trueHeading, 90);
  assert.equal(d1_2.timestamp, 12);

  // Check negative two's complement coordinates and abbreviation formatting
  const negSentence = encodeType1({
    mmsi: 533000123,
    speedKmh: 20,
    latitude: -6.20876,
    longitude: -106.8456,
    angle: -5,
    utcSeconds: 59,
  });
  assertValidAivdmSentence(negSentence);
  const dNeg = decodeAivdm(negSentence);
  assert.ok(Math.abs(dNeg.latitude - -6.20876) < 0.0001);
  assert.ok(Math.abs(dNeg.longitude - -106.8456) < 0.0001);
  assert.equal(dNeg.cog, 355);
  assert.equal(dNeg.trueHeading, 355);
  assert.equal(dNeg.timestamp, 59);

  // Check null speed/angle do not coerce to 0
  const nullMotionSentence = encodeType1({
    mmsi: 533000124,
    speedKmh: null,
    latitude: 3.15,
    longitude: 101.7,
    angle: null,
    utcSeconds: 5,
  });
  const dNull = decodeAivdm(nullMotionSentence);
  assert.equal(dNull.navStatus, 15);
  assert.equal(dNull.sogKnots, 102.3);
  assert.equal(dNull.cog, 360);
  assert.equal(dNull.trueHeading, 511);

  // Destination truncation/abbreviation & Type 5 non-ASCII sanitization
  assert.equal(formatDestination('02', 'KL195 LRT TAMAN MELATI'), 'D02 KL195 LRT TMN ME');
  assert.equal(formatDestination('02', 'KAMPUNG JALAN STESEN 123'), 'D02 KG JLN STN 123');
  assert.equal(formatDestination('02', null), 'DIR 02');
  const sanitizedT5 = encodeType5({
    mmsi: 533000125,
    callSign: 'wvc@123',
    vesselName: 'T202 wvc@123!',
    shipType: 50,
    destination: 'D02 @Jalan_Ampang#1',
    seqId: 9,
  });
  for (const s of sanitizedT5) assertValidAivdmSentence(s);
  const dSan = decodeAivdm(sanitizedT5);
  assert.equal(dSan.callSign, 'WVC 123');
  assert.equal(dSan.vesselName, 'T202 WVC 123!');
  assert.equal(dSan.destination, 'D02 JALAN_AMPANG#1');
});

test('validates MYT timestamps, filters bad/stale packets, rate limits Type 1, and triggers Type 5', () => {
  const expectedMs = Date.parse('2026-12-29T07:38:11.000Z'); // 15:38:11 +08:00
  assert.equal(parseGpsTimestamp('2026-12-29 15:38:11'), expectedMs);
  assert.equal(parseGpsTimestamp('2026-12-29T07:38:11Z'), expectedMs);
  assert.equal(parseGpsTimestamp('not-a-timestamp'), null);

  const stops = new StopsCache({ enabled: false });
  stops.stops = new Map([
    ['1001831', 'KL195 LRT MELATI'],
    ['1001832', 'KL196 WANGSA MAJU'],
  ]);

  const store = new VehicleStore({
    routeShipTypes: parseRouteShipTypes('T2020:50,U2020:60'),
    minIntervalMs: 2000,
    type5IntervalMs: 60_000,
    staleTtlMs: 300_000,
    maxFutureMs: 60_000,
    stopsCache: stops,
  });

  const t0 = expectedMs + 4000;
  const base = {
    dt_gps: '2026-12-29 15:38:11',
    latitude: 3.21945,
    longitude: 101.72179,
    dir: '02',
    speed: 30,
    angle: 270,
    route: 'T2020',
    bus_no: 'WC4436C',
    busstop_id: '1001831',
  };

  assert.equal(
    store.ingest({ ...base, dt_gps: '2026-12-29 15:30:00' }, { nowMs: t0 }).reason,
    'stale_packet'
  );
  assert.equal(
    store.ingest({ ...base, dt_gps: '2026-12-29 15:40:00' }, { nowMs: t0 }).reason,
    'future_packet'
  );
  assert.equal(
    store.ingest({ ...base, latitude: 0, longitude: 0 }, { nowMs: t0 }).reason,
    'invalid_coordinates'
  );
  assert.equal(
    store.ingest({ ...base, latitude: 95 }, { nowMs: t0 }).reason,
    'invalid_coordinates'
  );

  // First packet emits Type 5 (2) + Type 1 (1)
  const first = store.ingest(base, { nowMs: t0 });
  assert.equal(first.sentences.length, 3);

  // Within 2s -> rate-limited
  const second = store.ingest(
    { ...base, dt_gps: '2026-12-29 15:38:12', latitude: 3.2195 },
    { nowMs: t0 + 1000 }
  );
  assert.equal(second.accepted, true);
  assert.equal(second.sentences.length, 0);

  // After 2s -> Type 1 only
  const third = store.ingest(
    { ...base, dt_gps: '2026-12-29 15:38:14', latitude: 3.2196 },
    { nowMs: t0 + 2500 }
  );
  assert.equal(third.sentences.length, 1);
  assert.equal(decodeAivdm(third.sentences[0]).messageType, 1);

  // Stop change -> emits Type 5 even before 60s
  const fourth = store.ingest(
    { ...base, dt_gps: '2026-12-29 15:38:15', busstop_id: '1001832' },
    { nowMs: t0 + 3000 }
  );
  assert.equal(fourth.sentences.length, 2);
  const dStop = decodeAivdm(fourth.sentences);
  assert.equal(dStop.messageType, 5);
  assert.equal(dStop.destination, 'D02 KL196 WANGSA MAJ');

  // After 60s -> periodic Type 5 emitted by maintenance sweep
  assert.equal(store.collectPeriodicType5(t0 + 30_000).length, 0);
  const periodic = store.collectPeriodicType5(t0 + 64_000);
  assert.equal(periodic.length, 2);
  assert.equal(decodeAivdm(periodic).messageType, 5);

  // After > 5 min -> evicted
  assert.equal(store.evictStale(t0 + 320_000), 1);
  assert.equal(store.size, 0);
  assert.equal(store.getReplaySentences(t0 + 320_000).length, 0);
});

test('extracts GTFS stops.txt from DEFLATE and STORE ZIPs and handles offline failure', async () => {
  const csvContent =
    '\uFEFFstop_id,stop_code,stop_name,stop_lat,stop_lon\r\n' +
    '1001831,KL195,"LRT Tmn Melati, Gombak",3.21945,101.72179\r\n' +
    '1001832,1001832,"KL196 ""Wangsa Maju""",3.205,101.73\n';

  const deflateZip = buildZip([
    { name: 'agency.txt', data: 'agency_id,agency_name\nRKL,RapidKL\n', method: 8 },
    { name: 'nested/stops.txt', data: csvContent, method: 8 },
  ]);
  const extractedDeflate = extractFileFromZip(deflateZip, 'stops.txt').toString('utf8');
  const mapDeflate = parseStopsCsv(extractedDeflate);
  assert.equal(mapDeflate.get('1001831'), 'KL195 LRT TMN MELATI, GOMBAK');
  assert.equal(mapDeflate.get('1001832'), 'KL196 "WANGSA MAJU"');

  const storeZip = buildZip([{ name: 'stops.txt', data: csvContent, method: 0 }]);
  const mapStore = parseStopsCsv(extractFileFromZip(storeZip, 'stops.txt').toString('utf8'));
  assert.equal(mapStore.size, 2);

  // Offline fetch failure is non-throwing and preserves cache
  const cache = new StopsCache({
    enabled: true,
    fetchImpl: async () => {
      throw new Error('ENETUNREACH');
    },
    logger: createLogger('silent'),
  });
  cache.stops = new Map([['1001831', 'CACHED STOP']]);
  const ok = await cache.refresh();
  assert.equal(ok, false);
  assert.equal(cache.getStopName('1001831'), 'CACHED STOP');
});

test('end-to-end mock Pusher v7 WebSocket -> bridge -> multiple TCP clients + reconnect', async () => {
  const receivedHeaders = [];
  const subscribedChannels = [];
  let pingCount = 0;
  let connectionCount = 0;
  let activeWsSocket = null;
  let resolveSecondConnect;
  const secondConnectPromise = new Promise((resolve) => {
    resolveSecondConnect = resolve;
  });
  let resolvePing;
  const pingPromise = new Promise((resolve) => {
    resolvePing = resolve;
  });
  let resolveInitialSubs;
  const initialSubsPromise = new Promise((resolve) => {
    resolveInitialSubs = resolve;
  });
  let resolveReconnectSubs;
  const reconnectSubsPromise = new Promise((resolve) => {
    resolveReconnectSubs = resolve;
  });

  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    receivedHeaders.push(req.headers);
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    connectionCount += 1;
    const connIndex = connectionCount;
    activeWsSocket = socket;
    const connSubs = [];

    if (connIndex === 2) {
      resolveSecondConnect();
    }

    attachWsDecoder(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.event === 'pusher:subscribe') {
        subscribedChannels.push(msg.data.channel);
        connSubs.push(msg.data.channel);
        sendWsText(
          socket,
          JSON.stringify({
            event: 'pusher_internal:subscription_succeeded',
            channel: msg.data.channel,
            data: '{}',
          })
        );
        if (connIndex === 1 && connSubs.length === 2) {
          resolveInitialSubs();
        } else if (connIndex === 2 && connSubs.length === 2) {
          resolveReconnectSubs();
        }
      } else if (msg.event === 'pusher:ping') {
        pingCount += 1;
        sendWsText(socket, JSON.stringify({ event: 'pusher:pong', data: '{}' }));
        resolvePing();
      }
    });

    sendWsText(
      socket,
      JSON.stringify({
        event: 'pusher:connection_established',
        data: JSON.stringify({ socket_id: `mock-${connIndex}`, activity_timeout: 30 }),
      })
    );
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const wsPort = server.address().port;

  const config = loadConfig({
    ROUTES: 'T2020,U2020',
    AIS_HOST: '127.0.0.1',
    AIS_PORT: '0',
    PUSHER_URL: `ws://127.0.0.1:${wsPort}/avl/app/testkey?protocol=7&client=js&version=8.6.0&flash=false`,
    GTFS_ENABLED: 'false',
    LOG_LEVEL: 'silent',
    MIN_INTERVAL_MS: '2000',
  });

  const bridge = new RapidKlAisBridge(config, {
    logger: createLogger('silent'),
    heartbeatIntervalMs: 80,
    baseReconnectDelayMs: 60,
    maxReconnectDelayMs: 200,
    pongTimeoutMs: 1000,
    maintenanceIntervalMs: 200,
  });

  let client1;
  let client2;
  try {
    const tcpAddr = await bridge.start();
    client1 = net.createConnection({ host: '127.0.0.1', port: tcpAddr.port });
    await new Promise((resolve) => client1.once('connect', resolve));

    await initialSubsPromise;
    await pingPromise;

    assert.equal(receivedHeaders[0].origin, 'https://myrapidbus.prasarana.com.my');
    assert.deepEqual(subscribedChannels.slice(0, 2), ['avl.route.T2020', 'avl.route.U2020']);
    assert.ok(pingCount >= 1);

    // Emit live T2020 and U2020 payloads with current MYT timestamp
    const nowMyt = new Date(Date.now() + 8 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');

    const client1Promise = waitForSentences(client1, 6);
    sendWsText(
      activeWsSocket,
      JSON.stringify({
        event: 'avl.data',
        channel: 'avl.route.T2020',
        data: JSON.stringify({
          dt_gps: nowMyt,
          latitude: 3.21945,
          longitude: 101.7217916,
          dir: '02',
          speed: 31,
          angle: 275,
          route: 'T2020',
          bus_no: 'WC4436C',
          busstop_id: '1001831',
        }),
      })
    );
    sendWsText(
      activeWsSocket,
      JSON.stringify({
        event: 'avl.data',
        channel: 'avl.route.U2020',
        data: JSON.stringify({
          dt_gps: nowMyt,
          latitude: 3.1951,
          longitude: 101.7012,
          dir: '01',
          speed: 0,
          angle: 180,
          route: 'U2020',
          bus_no: 'WVC3485',
          busstop_id: null,
        }),
      })
    );

    const liveSentences = await client1Promise;
    for (const s of liveSentences) assertValidAivdmSentence(s);

    assert.equal(decodeAivdm(liveSentences.slice(0, 2)).vesselName, 'T202 WC4436C');
    assert.equal(decodeAivdm(liveSentences[2]).navStatus, 0);
    assert.equal(decodeAivdm(liveSentences.slice(3, 5)).vesselName, '202 WVC3485');
    assert.equal(decodeAivdm(liveSentences[5]).navStatus, 5);

    // Connect a second TCP client and verify immediate replay of cached buses
    client2 = net.createConnection({ host: '127.0.0.1', port: tcpAddr.port });
    const replaySentences = await waitForSentences(client2, 6);
    for (const s of replaySentences) assertValidAivdmSentence(s);
    assert.equal(decodeAivdm(replaySentences.slice(0, 2)).vesselName, 'T202 WC4436C');
    assert.equal(decodeAivdm(replaySentences.slice(3, 5)).vesselName, '202 WVC3485');

    // Drop WS connection and verify reconnect + resubscribe
    activeWsSocket.destroy();
    await secondConnectPromise;
    await reconnectSubsPromise;
    assert.equal(connectionCount, 2);
    assert.deepEqual(subscribedChannels.slice(2, 4), ['avl.route.T2020', 'avl.route.U2020']);
  } finally {
    client1?.destroy();
    client2?.destroy();
    await bridge.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('default config subscribes to all KL and MRT feeder routes with INCLUDE_MRT_FEEDER toggle', () => {
  const cfgAll = loadConfig({});
  assert.equal(cfgAll.routeMode, 'all');
  assert.equal(cfgAll.includeMrtFeeder, true);
  assert.equal(cfgAll.routes.length, 325); // 138 KL + 5 extra kiosk + 91*2 MRT feeder
  for (const required of [
    'T2020', 'U2020', 'B1000', 'U1708', 'S0040', 'P1010',
    'S0130', 'S6080', 'T7532', 'T7802', 'T7812',
    'T100', 'T1000', 'T400', 'T4000', 'T852', 'T8520',
  ]) {
    assert.ok(cfgAll.routes.includes(required), `Missing route ${required} in default ALL catalog`);
  }
  assert.deepEqual([...cfgAll.gtfsUrls], [DEFAULT_GTFS_STOPS_URL, DEFAULT_GTFS_MRT_FEEDER_URL]);

  const cfgStar = loadConfig({ ROUTES: '*' });
  assert.equal(cfgStar.routeMode, 'all');
  assert.equal(cfgStar.routes.length, 325);

  const cfgNoMrt = loadConfig({ INCLUDE_MRT_FEEDER: 'false' });
  assert.equal(cfgNoMrt.routeMode, 'all');
  assert.equal(cfgNoMrt.routes.length, 143); // 138 KL + 5 extra kiosk
  assert.ok(!cfgNoMrt.routes.includes('T100'));
  assert.ok(!cfgNoMrt.routes.includes('T4000'));
  assert.deepEqual([...cfgNoMrt.gtfsUrls], [DEFAULT_GTFS_STOPS_URL]);

  const cfgExplicit = loadConfig({ ROUTES: 't2020, u2020, T2020' });
  assert.equal(cfgExplicit.routeMode, 'explicit');
  assert.deepEqual(cfgExplicit.routes, ['T2020', 'U2020']);
});

test('formats official route labels, category ship types, and plate-preserving vessel names', () => {
  const cfg = loadConfig({});
  assert.equal(formatPublicRoute('B1000', cfg.fallbackRouteLabels), 'SUNWAY LINE');
  assert.equal(formatPublicRoute('S0040', cfg.fallbackRouteLabels), 'AJ01');
  assert.equal(formatPublicRoute('P0010', cfg.fallbackRouteLabels), 'PJ01');
  assert.equal(formatPublicRoute('S6060', cfg.fallbackRouteLabels), 'PAVBJ');
  assert.equal(formatPublicRoute('U1708', cfg.fallbackRouteLabels), '170');
  assert.equal(formatPublicRoute('T3008', cfg.fallbackRouteLabels), 'T300');
  assert.equal(formatPublicRoute('T7532', cfg.fallbackRouteLabels), 'T753');
  assert.equal(formatPublicRoute('T4001', cfg.fallbackRouteLabels), 'T400B');
  assert.equal(formatPublicRoute('P1010', cfg.fallbackRouteLabels), 'P101');

  // Heuristic fallback without routeLabels map
  assert.equal(formatPublicRoute('B1000'), 'SUNWAY LINE');
  assert.equal(formatPublicRoute('P0010'), 'PJ01');
  assert.equal(formatPublicRoute('P1010'), 'P101');
  assert.equal(formatPublicRoute('U1708'), '170');
  assert.equal(formatPublicRoute('T3008'), 'T300');
  assert.equal(formatPublicRoute('T4001'), 'T400B');

  // Category ship type defaults
  assert.equal(resolveShipType('T2020', cfg.routeShipTypes), 50);
  assert.equal(resolveShipType('T400', cfg.routeShipTypes), 50);
  assert.equal(resolveShipType('U2020', cfg.routeShipTypes), 60);
  assert.equal(resolveShipType('U3000', cfg.routeShipTypes), 60);
  assert.equal(resolveShipType('B1000', cfg.routeShipTypes), 40);
  assert.equal(resolveShipType('P0010', cfg.routeShipTypes), 36);
  assert.equal(resolveShipType('P1010', cfg.routeShipTypes), 36);
  assert.equal(resolveShipType('S0040', cfg.routeShipTypes), 90);

  const stops = new StopsCache({ enabled: false });
  const store = new VehicleStore({
    routeShipTypes: cfg.routeShipTypes,
    fallbackRouteLabels: cfg.fallbackRouteLabels,
    stopsCache: stops,
  });

  const nowMs = Date.parse('2026-12-29T15:38:15+08:00');
  const s5010 = store.ingest(
    {
      dt_gps: '2026-12-29 15:38:11',
      latitude: 3.12,
      longitude: 101.62,
      dir: '01',
      speed: 25,
      angle: 100,
      route: 'S5010',
      bus_no: 'WC4436C',
    },
    { nowMs }
  );
  const d5010 = decodeAivdm(s5010.sentences.slice(0, 2));
  assert.equal(d5010.vesselName, 'MENARA PRASA WC4436C');
  assert.equal(d5010.shipType, 90);

  const s6060 = store.ingest(
    {
      dt_gps: '2026-12-29 15:38:11',
      latitude: 3.05,
      longitude: 101.67,
      dir: '01',
      speed: 18,
      angle: 45,
      route: 'S6060',
      bus_no: 'WVC3485',
    },
    { nowMs }
  );
  const d6060 = decodeAivdm(s6060.sentences.slice(0, 2));
  assert.equal(d6060.vesselName, 'PAVBJ WVC3485');

  // Dynamic route label upgrade via periodic Type 5 check
  stops.routeLabels = new Map([['S5010', 'MPJ']]);
  const updated = store.collectPeriodicType5(nowMs + 1000);
  assert.equal(updated.length, 2);
  assert.equal(decodeAivdm(updated).vesselName, 'MPJ WC4436C');
});

test('parseRoutesCsv and StopsCache merge stops.txt and routes.txt from multiple feeds', async () => {
  const klZip = buildZip([
    {
      name: 'stops.txt',
      data: 'stop_id,stop_name\n1001831,LRT Taman Melati\n',
      method: 8,
    },
    {
      name: 'routes.txt',
      data:
        'route_id,agency_id,route_short_name,route_long_name,route_type\n' +
        'U2020,rapidkl,202,Wira Damai ~ Lebuh Ampang,3\n' +
        'B1000,rapidkl,SUNWAY LINE,BRT USJ 7 - Setia Jaya,3\n' +
        'S6060,rapidkl,PAVILION BUKIT JALIL (PAVBJ),LRT Awan Besar ~ PavBJ,3\n',
      method: 8,
    },
  ]);

  const mrtZip = buildZip([
    {
      name: 'stops.txt',
      data: 'stop_id,stop_code,stop_name\n12000321,PJ785,Kompleks Muhibbah\n',
      method: 8,
    },
    {
      name: 'routes.txt',
      data:
        'route_id,agency_id,route_short_name,route_long_name,route_type\n' +
        '30000143,,,T117,3\n' +
        '30000057,,,T400,3\n',
      method: 8,
    },
  ]);

  const parsedMrt = parseRoutesCsv(
    'route_id,agency_id,route_short_name,route_long_name\n30000143,,,T117\n30000057,,,T400\n'
  );
  assert.deepEqual(parsedMrt.mrtFeederRoutes, ['T117', 'T400']);
  assert.equal(parsedMrt.klRoutes.length, 0);

  let updatedPayload = null;
  const cache = new StopsCache({
    urls: ['https://example.test/kl.zip', 'https://example.test/mrt.zip'],
    includeMrtFeeder: true,
    onRoutesUpdated: (payload) => {
      updatedPayload = payload;
    },
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => (url.includes('kl.zip') ? klZip : mrtZip),
    }),
    logger: createLogger('silent'),
  });

  const ok = await cache.refresh();
  assert.equal(ok, true);
  assert.equal(cache.getStopName('1001831'), 'LRT TAMAN MELATI');
  assert.equal(cache.getStopName('12000321'), 'PJ785 KOMPLEKS MUHIBBAH');
  assert.ok(updatedPayload);
  for (const r of ['U2020', 'B1000', 'S6060', 'S0130', 'T117', 'T1170', 'T400', 'T4000']) {
    assert.ok(updatedPayload.routes.includes(r), `Missing merged route ${r}`);
  }
  assert.equal(cache.getRouteLabel('B1000'), 'SUNWAY LINE');

  // Partial feed failure preserves MRT fallback routes
  let partialPayload = null;
  const partialCache = new StopsCache({
    urls: ['https://example.test/kl.zip', 'https://example.test/mrt-down.zip'],
    includeMrtFeeder: true,
    onRoutesUpdated: (payload) => {
      partialPayload = payload;
    },
    fetchImpl: async (url) => {
      if (url.includes('mrt-down')) throw new Error('ETIMEDOUT');
      return { ok: true, status: 200, arrayBuffer: async () => klZip };
    },
    logger: createLogger('silent'),
  });

  assert.equal(await partialCache.refresh(), true);
  assert.ok(partialPayload.routes.includes('T400'));
  assert.ok(partialPayload.routes.includes('T4000'));
});

test('PusherPool shards subscriptions across WebSockets, dynamically adds/removes routes, and streams across shards', async () => {
  const shardSockets = new Map();
  const channelToSocket = new Map();
  const allSubs = [];
  const allUnsubs = [];
  const origins = [];
  let resolveInitialSubs;
  const initialSubsPromise = new Promise((resolve) => {
    resolveInitialSubs = resolve;
  });
  let resolveDynamicUpdate;
  const dynamicUpdatePromise = new Promise((resolve) => {
    resolveDynamicUpdate = resolve;
  });

  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    origins.push(req.headers.origin);
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const id = shardSockets.size + 1;
    shardSockets.set(id, socket);

    attachWsDecoder(socket, (text) => {
      const msg = JSON.parse(text);
      if (msg.event === 'pusher:subscribe') {
        const ch = msg.data.channel;
        allSubs.push(ch);
        channelToSocket.set(ch, socket);
        sendWsText(
          socket,
          JSON.stringify({
            event: 'pusher_internal:subscription_succeeded',
            channel: ch,
            data: '{}',
          })
        );
        if (allSubs.length === 5) resolveInitialSubs();
        if (allSubs.includes('avl.route.T400') && allUnsubs.includes('avl.route.P0010')) {
          resolveDynamicUpdate();
        }
      } else if (msg.event === 'pusher:unsubscribe') {
        allUnsubs.push(msg.data.channel);
        if (allSubs.includes('avl.route.T400') && allUnsubs.includes('avl.route.P0010')) {
          resolveDynamicUpdate();
        }
      } else if (msg.event === 'pusher:ping') {
        sendWsText(socket, JSON.stringify({ event: 'pusher:pong', data: '{}' }));
      }
    });

    sendWsText(
      socket,
      JSON.stringify({
        event: 'pusher:connection_established',
        data: JSON.stringify({ socket_id: `shard-${id}`, activity_timeout: 30 }),
      })
    );
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const wsPort = server.address().port;

  const config = loadConfig({
    ROUTES: 'U2020,T2020,B1000,P0010,S0040',
    AIS_HOST: '127.0.0.1',
    AIS_PORT: '0',
    PUSHER_URL: `ws://127.0.0.1:${wsPort}/avl/app/testkey?protocol=7&client=js&version=8.6.0&flash=false`,
    GTFS_ENABLED: 'false',
    MAX_CHANNELS_PER_SOCKET: '2',
    SUBSCRIBE_BATCH_SIZE: '1',
    SUBSCRIBE_BATCH_DELAY_MS: '10',
    LOG_LEVEL: 'silent',
  });

  const bridge = new RapidKlAisBridge(config, {
    logger: createLogger('silent'),
    heartbeatIntervalMs: 5000,
    maintenanceIntervalMs: 5000,
  });

  let tcpClient;
  try {
    const tcpAddr = await bridge.start();
    assert.equal(bridge.pusherPool.shardCount, 3);
    assert.equal(bridge.pusherPool.routeCount, 5);

    tcpClient = net.createConnection({ host: '127.0.0.1', port: tcpAddr.port });
    await new Promise((resolve) => tcpClient.once('connect', resolve));

    await initialSubsPromise;
    assert.equal(shardSockets.size, 3);
    assert.ok(origins.every((o) => o === 'https://myrapidbus.prasarana.com.my'));
    for (const ch of [
      'avl.route.U2020',
      'avl.route.T2020',
      'avl.route.B1000',
      'avl.route.P0010',
      'avl.route.S0040',
    ]) {
      assert.ok(allSubs.includes(ch), `Expected subscription for ${ch}`);
    }

    // Dynamic update: drop P0010 and add T400
    bridge.pusherPool.setRoutes(['U2020', 'T2020', 'B1000', 'S0040', 'T400']);
    await dynamicUpdatePromise;
    assert.ok(allUnsubs.includes('avl.route.P0010'));
    assert.ok(allSubs.includes('avl.route.T400'));

    // Emit buses from 3 different shards
    const nowMyt = new Date(Date.now() + 8 * 3600 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');

    const sentencesPromise = waitForSentences(tcpClient, 9);
    sendWsText(
      channelToSocket.get('avl.route.U2020'),
      JSON.stringify({
        event: 'avl.data',
        channel: 'avl.route.U2020',
        data: JSON.stringify({
          dt_gps: nowMyt,
          latitude: 3.21,
          longitude: 101.70,
          dir: '01',
          speed: 22,
          angle: 10,
          route: 'U2020',
          bus_no: 'WAA1001',
        }),
      })
    );
    sendWsText(
      channelToSocket.get('avl.route.B1000'),
      JSON.stringify({
        event: 'avl.data',
        channel: 'avl.route.B1000',
        data: JSON.stringify({
          dt_gps: nowMyt,
          latitude: 3.07,
          longitude: 101.60,
          dir: '01',
          speed: 35,
          angle: 180,
          route: 'B1000',
          bus_no: 'WBB2002',
        }),
      })
    );
    sendWsText(
      channelToSocket.get('avl.route.S0040'),
      JSON.stringify({
        event: 'avl.data',
        channel: 'avl.route.S0040',
        data: JSON.stringify({
          dt_gps: nowMyt,
          latitude: 3.19,
          longitude: 101.76,
          dir: '02',
          speed: 15,
          angle: 90,
          route: 'S0040',
          bus_no: 'WCC3003',
        }),
      })
    );

    const sentences = await sentencesPromise;
    for (const s of sentences) assertValidAivdmSentence(s);

    const t5s = [
      decodeAivdm(sentences.slice(0, 2)),
      decodeAivdm(sentences.slice(3, 5)),
      decodeAivdm(sentences.slice(6, 8)),
    ];
    const byName = new Map(t5s.map((m) => [m.vesselName, m.shipType]));
    assert.equal(byName.get('202 WAA1001'), 60);
    assert.equal(byName.get('SUNWAY LINE WBB2002'), 40);
    assert.equal(byName.get('AJ01 WCC3003'), 90);
  } finally {
    tcpClient?.destroy();
    await bridge.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});

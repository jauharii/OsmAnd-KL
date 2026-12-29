import crypto from 'node:crypto';

const MALAYSIA_MID = 533;
const FRAG1_PAYLOAD_LEN = 56;

const ABBREVIATIONS = Object.freeze([
  [/\bTAMAN\b/g, 'TMN'],
  [/\bJALAN\b/g, 'JLN'],
  [/\bSTESEN\b/g, 'STN'],
  [/\bKAMPUNG\b/g, 'KG'],
  [/\bSEKOLAH\b/g, 'SEK'],
  [/\bKOMPLEKS\b/g, 'KOMP'],
  [/\bHOSPITAL\b/g, 'HOSP'],
  [/\bTERMINAL\b/g, 'TERM'],
  [/\bUNIVERSITI\b/g, 'UNI'],
]);

export function normalizeBusNo(busNo) {
  return String(busNo ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function busNoToMmsi(busNo) {
  const normalized = normalizeBusNo(busNo);
  const digest = crypto.createHash('sha256').update(normalized).digest();
  const suffix = digest.readUInt32BE(0) % 1_000_000;
  return MALAYSIA_MID * 1_000_000 + suffix;
}

export function sanitizeAisText(text, maxLen) {
  const raw = String(text ?? '').toUpperCase();
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    // ITU-R M.1371-4 6-bit ASCII allows 0x20..0x5F; reserve '@' (0x40) for padding.
    if (code >= 0x20 && code <= 0x5f && code !== 0x40) {
      out += raw[i];
    } else {
      out += ' ';
    }
  }
  const collapsed = out.replace(/\s+/g, ' ').trim();
  if (typeof maxLen === 'number' && maxLen >= 0) {
    return collapsed.slice(0, maxLen).trimEnd();
  }
  return collapsed;
}

export function formatDestination(dir, stopName) {
  let dirNorm = sanitizeAisText(dir);
  if (/^\d$/.test(dirNorm)) {
    dirNorm = dirNorm.padStart(2, '0');
  }

  let cleanStop = sanitizeAisText(stopName);
  if (!cleanStop) {
    return sanitizeAisText(dirNorm ? `DIR ${dirNorm}` : 'RAPIDKL', 20);
  }

  const prefix = dirNorm ? `D${dirNorm} ` : '';
  let candidate = `${prefix}${cleanStop}`;
  if (candidate.length > 20) {
    let abbreviated = cleanStop;
    for (const [pattern, replacement] of ABBREVIATIONS) {
      abbreviated = abbreviated.replace(pattern, replacement);
    }
    candidate = `${prefix}${abbreviated}`.replace(/\s+/g, ' ').trim();
  }
  return candidate.slice(0, 20).trimEnd();
}

export class BitWriter {
  constructor() {
    this.bits = [];
  }

  get length() {
    return this.bits.length;
  }

  writeUInt(value, bitCount) {
    const max = 2 ** bitCount - 1;
    let v = Math.round(Number(value));
    if (!Number.isFinite(v) || v < 0) v = 0;
    if (v > max) v = max;

    for (let i = bitCount - 1; i >= 0; i -= 1) {
      this.bits.push(Math.floor(v / 2 ** i) % 2);
    }
  }

  writeSInt(value, bitCount) {
    const min = -(2 ** (bitCount - 1));
    const max = 2 ** (bitCount - 1) - 1;
    let v = Math.round(Number(value));
    if (!Number.isFinite(v)) v = 0;
    if (v < min) v = min;
    if (v > max) v = max;

    const unsigned = v < 0 ? 2 ** bitCount + v : v;
    this.writeUInt(unsigned, bitCount);
  }

  writeSixBitString(str, charCount) {
    const clean = sanitizeAisText(str, charCount).padEnd(charCount, '@');
    for (let i = 0; i < charCount; i += 1) {
      const code = clean.charCodeAt(i);
      const sixBit = code >= 0x40 ? code - 0x40 : code;
      this.writeUInt(sixBit & 0x3f, 6);
    }
  }

  toSixBitArmor() {
    const bitLength = this.bits.length;
    const fillBits = (6 - (bitLength % 6)) % 6;
    const padded = fillBits > 0 ? [...this.bits, ...new Array(fillBits).fill(0)] : this.bits;

    let payload = '';
    for (let i = 0; i < padded.length; i += 6) {
      let val = 0;
      for (let j = 0; j < 6; j += 1) {
        val = val * 2 + padded[i + j];
      }
      payload += String.fromCharCode(val < 40 ? val + 48 : val + 56);
    }

    return { payload, fillBits, bitLength };
  }
}

export function computeNmeaChecksum(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    sum ^= body.charCodeAt(i) & 0xff;
  }
  return sum.toString(16).toUpperCase().padStart(2, '0');
}

export function frameAivdm({ fragCount, fragNum, seqId = '', channel = 'A', payload, fillBits }) {
  const body = `AIVDM,${fragCount},${fragNum},${seqId},${channel},${payload},${fillBits}`;
  return `!${body}*${computeNmeaChecksum(body)}\r\n`;
}

export function encodeType1({ mmsi, speedKmh, latitude, longitude, angle, utcSeconds }) {
  const writer = new BitWriter();

  const hasRawSpeed = speedKmh !== null && speedKmh !== undefined && speedKmh !== '';
  const speedVal = hasRawSpeed ? Number(speedKmh) : Number.NaN;
  const hasSpeed = Number.isFinite(speedVal) && speedVal >= 0;
  const navStatus = hasSpeed && speedVal === 0 ? 5 : hasSpeed && speedVal > 0 ? 0 : 15;
  const sog = hasSpeed ? Math.min(1022, Math.round((speedVal / 1.852) * 10)) : 1023;

  const hasRawAngle = angle !== null && angle !== undefined && angle !== '';
  const angleVal = hasRawAngle ? Number(angle) : Number.NaN;
  const hasAngle = Number.isFinite(angleVal);
  const cog = hasAngle ? Math.round((((angleVal % 360) + 360) % 360) * 10) % 3600 : 3600;
  const trueHeading = hasAngle ? Math.round(((angleVal % 360) + 360) % 360) % 360 : 511;

  const timestamp =
    Number.isInteger(utcSeconds) && utcSeconds >= 0 && utcSeconds <= 59 ? utcSeconds : 60;

  writer.writeUInt(1, 6); // Message Type 1
  writer.writeUInt(0, 2); // Repeat Indicator
  writer.writeUInt(mmsi, 30); // MMSI
  writer.writeUInt(navStatus, 4); // Navigational Status (0=underway, 5=moored)
  writer.writeSInt(-128, 8); // Rate of Turn (0x80 = not available)
  writer.writeUInt(sog, 10); // Speed Over Ground (0.1 knot)
  writer.writeUInt(1, 1); // Position Accuracy (1 = high)
  writer.writeSInt(Math.round(longitude * 600_000), 28); // Longitude (1/10000 min)
  writer.writeSInt(Math.round(latitude * 600_000), 27); // Latitude (1/10000 min)
  writer.writeUInt(cog, 12); // Course Over Ground (0.1 deg)
  writer.writeUInt(trueHeading, 9); // True Heading (deg)
  writer.writeUInt(timestamp, 6); // UTC seconds timestamp
  writer.writeUInt(0, 2); // Maneuver Indicator
  writer.writeUInt(0, 3); // Spare
  writer.writeUInt(0, 1); // RAIM flag
  writer.writeUInt(0, 19); // Radio status (SOTDMA)

  const { payload, fillBits, bitLength } = writer.toSixBitArmor();
  if (bitLength !== 168 || fillBits !== 0 || payload.length !== 28) {
    throw new Error(
      `Invalid Type 1 encoding: bitLength=${bitLength}, fillBits=${fillBits}, chars=${payload.length}`
    );
  }

  return frameAivdm({
    fragCount: 1,
    fragNum: 1,
    seqId: '',
    channel: 'A',
    payload,
    fillBits,
  });
}

export function encodeType5({ mmsi, callSign, vesselName, shipType, destination, seqId = 0 }) {
  const writer = new BitWriter();

  writer.writeUInt(5, 6); // Message Type 5
  writer.writeUInt(0, 2); // Repeat Indicator
  writer.writeUInt(mmsi, 30); // MMSI
  writer.writeUInt(0, 2); // AIS Version
  writer.writeUInt(0, 30); // IMO Number
  writer.writeSixBitString(callSign, 7); // Call Sign (42 bits)
  writer.writeSixBitString(vesselName, 20); // Vessel Name (120 bits)
  writer.writeUInt(shipType & 0xff, 8); // Ship and Cargo Type
  writer.writeUInt(0, 9); // Dimension to Bow
  writer.writeUInt(0, 9); // Dimension to Stern
  writer.writeUInt(0, 6); // Dimension to Port
  writer.writeUInt(0, 6); // Dimension to Starboard
  writer.writeUInt(1, 4); // EPFD Fix Type (1 = GPS)
  writer.writeUInt(0, 4); // ETA Month (0 = N/A)
  writer.writeUInt(0, 5); // ETA Day (0 = N/A)
  writer.writeUInt(24, 5); // ETA Hour (24 = N/A)
  writer.writeUInt(60, 6); // ETA Minute (60 = N/A)
  writer.writeUInt(0, 8); // Draught
  writer.writeSixBitString(destination, 20); // Destination (120 bits)
  writer.writeUInt(0, 1); // DTE (0 = data terminal ready)
  writer.writeUInt(0, 1); // Spare

  const { payload, fillBits, bitLength } = writer.toSixBitArmor();
  if (bitLength !== 424 || fillBits !== 2 || payload.length !== 71) {
    throw new Error(
      `Invalid Type 5 encoding: bitLength=${bitLength}, fillBits=${fillBits}, chars=${payload.length}`
    );
  }

  const seq = String(Math.abs(Number(seqId) || 0) % 10);
  const frag1Payload = payload.slice(0, FRAG1_PAYLOAD_LEN);
  const frag2Payload = payload.slice(FRAG1_PAYLOAD_LEN);

  return [
    frameAivdm({
      fragCount: 2,
      fragNum: 1,
      seqId: seq,
      channel: 'A',
      payload: frag1Payload,
      fillBits: 0,
    }),
    frameAivdm({
      fragCount: 2,
      fragNum: 2,
      seqId: seq,
      channel: 'A',
      payload: frag2Payload,
      fillBits,
    }),
  ];
}

function readUInt(bits, from, to) {
  let value = 0;
  for (let i = from; i < to; i += 1) {
    value = value * 2 + bits[i];
  }
  return value;
}

function readSInt(bits, from, to) {
  const width = to - from;
  const unsigned = readUInt(bits, from, to);
  const signBit = 2 ** (width - 1);
  return unsigned >= signBit ? unsigned - 2 ** width : unsigned;
}

function readSixBitString(bits, from, to) {
  let text = '';
  for (let i = from; i < to; i += 6) {
    const val = readUInt(bits, i, i + 6);
    text += String.fromCharCode(val < 0x20 ? val + 0x40 : val);
  }
  return text.replace(/@+$/, '').trim();
}

function parseNmeaSentence(raw) {
  if (typeof raw !== 'string' || !raw.endsWith('\r\n')) {
    throw new Error(`Sentence must be CRLF-terminated: ${JSON.stringify(raw)}`);
  }
  const line = raw.slice(0, -2);
  const match = line.match(/^!([\x20-\x29\x2B-\x7F]+)\*([0-9A-F]{2})$/);
  if (!match) {
    throw new Error(`Invalid NMEA AIVDM sentence syntax: ${line}`);
  }
  const [, body, checksum] = match;
  const expected = computeNmeaChecksum(body);
  if (checksum !== expected) {
    throw new Error(`Checksum mismatch: got ${checksum}, expected ${expected}`);
  }

  const parts = body.split(',');
  if (parts.length !== 7 || parts[0] !== 'AIVDM') {
    throw new Error(`Unexpected sentence fields: ${line}`);
  }

  return {
    fragCount: Number.parseInt(parts[1], 10),
    fragNum: Number.parseInt(parts[2], 10),
    seqId: parts[3],
    channel: parts[4],
    payload: parts[5],
    fillBits: Number.parseInt(parts[6], 10),
  };
}

export function decodeAivdm(input) {
  const rawList = Array.isArray(input) ? input : [input];
  if (rawList.length === 0) {
    throw new Error('No AIVDM sentences provided');
  }

  const parsed = rawList.map(parseNmeaSentence);
  const totalFragments = parsed[0].fragCount;
  const seqId = parsed[0].seqId;
  if (parsed.length !== totalFragments) {
    throw new Error(`Expected ${totalFragments} fragments, got ${parsed.length}`);
  }

  let combinedPayload = '';
  for (let i = 0; i < parsed.length; i += 1) {
    const f = parsed[i];
    if (f.fragCount !== totalFragments || f.fragNum !== i + 1) {
      throw new Error(`Fragment sequence mismatch at index ${i}`);
    }
    if (f.seqId !== seqId) {
      throw new Error(`Fragment seqId mismatch: ${f.seqId} !== ${seqId}`);
    }
    if (i < parsed.length - 1 && f.fillBits !== 0) {
      throw new Error(`Non-final fragment must have 0 fillBits, got ${f.fillBits}`);
    }
    combinedPayload += f.payload;
  }

  const fillBits = parsed[parsed.length - 1].fillBits;
  const bits = [];
  for (let i = 0; i < combinedPayload.length; i += 1) {
    const code = combinedPayload.charCodeAt(i);
    if (code < 0x30 || code > 0x77 || (code > 0x57 && code < 0x60)) {
      throw new Error(`Invalid AIS armor character: ${combinedPayload[i]}`);
    }
    const val = code < 0x60 ? code - 0x30 : code - 0x38;
    for (let b = 5; b >= 0; b -= 1) {
      bits.push((val >> b) & 1);
    }
  }

  const bitLength = bits.length - fillBits;
  const effectiveBits = bits.slice(0, bitLength);
  const messageType = readUInt(effectiveBits, 0, 6);
  const repeatIndicator = readUInt(effectiveBits, 6, 8);
  const mmsi = readUInt(effectiveBits, 8, 38);

  if (messageType === 1) {
    if (bitLength !== 168) {
      throw new Error(`Expected 168 bits for Type 1, got ${bitLength}`);
    }
    return {
      messageType,
      repeatIndicator,
      mmsi,
      bitLength,
      fillBits,
      navStatus: readUInt(effectiveBits, 38, 42),
      rot: readSInt(effectiveBits, 42, 50),
      sogKnots: readUInt(effectiveBits, 50, 60) / 10,
      posAccuracy: readUInt(effectiveBits, 60, 61),
      longitude: readSInt(effectiveBits, 61, 89) / 600_000,
      latitude: readSInt(effectiveBits, 89, 116) / 600_000,
      cog: readUInt(effectiveBits, 116, 128) / 10,
      trueHeading: readUInt(effectiveBits, 128, 137),
      timestamp: readUInt(effectiveBits, 137, 143),
      maneuverIndicator: readUInt(effectiveBits, 143, 145),
      raim: readUInt(effectiveBits, 148, 149),
    };
  }

  if (messageType === 5) {
    if (bitLength !== 424) {
      throw new Error(`Expected 424 bits for Type 5, got ${bitLength}`);
    }
    return {
      messageType,
      repeatIndicator,
      mmsi,
      bitLength,
      fillBits,
      aisVersion: readUInt(effectiveBits, 38, 40),
      imoNumber: readUInt(effectiveBits, 40, 70),
      callSign: readSixBitString(effectiveBits, 70, 112),
      vesselName: readSixBitString(effectiveBits, 112, 232),
      shipType: readUInt(effectiveBits, 232, 240),
      dimToBow: readUInt(effectiveBits, 240, 249),
      dimToStern: readUInt(effectiveBits, 249, 258),
      dimToPort: readUInt(effectiveBits, 258, 264),
      dimToStarboard: readUInt(effectiveBits, 264, 270),
      epfdType: readUInt(effectiveBits, 270, 274),
      etaMonth: readUInt(effectiveBits, 274, 278),
      etaDay: readUInt(effectiveBits, 278, 283),
      etaHour: readUInt(effectiveBits, 283, 288),
      etaMinute: readUInt(effectiveBits, 288, 294),
      draught: readUInt(effectiveBits, 294, 302) / 10,
      destination: readSixBitString(effectiveBits, 302, 422),
      dte: readUInt(effectiveBits, 422, 423),
    };
  }

  throw new Error(`Unsupported AIS message type in decoder: ${messageType}`);
}

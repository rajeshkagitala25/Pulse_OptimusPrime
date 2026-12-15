import type { NormalizedMarketTick } from '../core/v2Types.ts';

/**
 * Zero-dependency ESM TypeScript Proto3 wire decoder, encoder, and tick converter
 * matching Upstox's canonical `MarketDataFeedV3.proto`
 * (`package com.upstox.marketdatafeederv3udapi.rpc.proto`) byte-for-byte.
 */

export const FeedType = {
  initial_feed: 0,
  live_feed: 1,
  market_info: 2,
} as const;
export type FeedType = (typeof FeedType)[keyof typeof FeedType];

export const RequestMode = {
  ltpc: 0,
  full_d5: 1,
  option_greeks: 2,
  full_d30: 3,
} as const;
export type RequestMode = (typeof RequestMode)[keyof typeof RequestMode];

export const MarketStatus = {
  PRE_OPEN_START: 0,
  PRE_OPEN_END: 1,
  NORMAL_OPEN: 2,
  NORMAL_CLOSE: 3,
  CLOSING_START: 4,
  CLOSING_END: 5,
} as const;
export type MarketStatus = (typeof MarketStatus)[keyof typeof MarketStatus];

export class UpstoxProtoDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpstoxProtoDecodeError';
  }
}

export interface ProtoLTPC {
  ltp: number;
  ltt: number;
  ltq: number;
  cp: number;
  /** Present when `google.protobuf.DoubleValue iep = 5` is set on wire (even if 0). */
  iep?: number;
}

export interface ProtoQuote {
  bidQ: number;
  bidP: number;
  askQ: number;
  askP: number;
}

export interface ProtoMarketLevel {
  bidAskQuote: ProtoQuote[];
}

export interface ProtoOptionGreeks {
  delta: number;
  theta: number;
  gamma: number;
  vega: number;
  rho: number;
}

export interface ProtoOHLC {
  interval: string;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  ts: number;
}

export interface ProtoMarketOHLC {
  ohlc: ProtoOHLC[];
}

export interface ProtoMarketFullFeed {
  ltpc?: ProtoLTPC;
  marketLevel?: ProtoMarketLevel;
  optionGreeks?: ProtoOptionGreeks;
  marketOHLC?: ProtoMarketOHLC;
  atp: number;
  vtt: number;
  oi: number;
  iv: number;
  tbq: number;
  tsq: number;
  iep: number;
  rp: number;
  ieq: number;
  iiqTotal: number;
  iiqM: number;
  casEligible: boolean;
}

export interface ProtoIndexFullFeed {
  ltpc?: ProtoLTPC;
  marketOHLC?: ProtoMarketOHLC;
}

export interface ProtoFullFeed {
  marketFF?: ProtoMarketFullFeed;
  indexFF?: ProtoIndexFullFeed;
}

export interface ProtoFirstLevelWithGreeks {
  ltpc?: ProtoLTPC;
  firstDepth?: ProtoQuote;
  optionGreeks?: ProtoOptionGreeks;
  vtt: number;
  oi: number;
  iv: number;
}

export interface ProtoFeed {
  ltpc?: ProtoLTPC;
  fullFeed?: ProtoFullFeed;
  firstLevelWithGreeks?: ProtoFirstLevelWithGreeks;
  requestMode: RequestMode;
}

export interface ProtoStatusInfo {
  status: string;
  updatedTime: number;
}

export interface ProtoMarketInfo {
  segmentStatus: Record<string, MarketStatus>;
  casMarketStatus: Record<string, ProtoStatusInfo>;
  preOpenSessionStatus: Record<string, ProtoStatusInfo>;
}

export type MarketInfo = ProtoMarketInfo;

export interface ProtoFeedResponse {
  type: FeedType;
  feeds: Record<string, ProtoFeed>;
  currentTs: number;
  marketInfo?: ProtoMarketInfo;
}

// Concise input shapes for encodeFeedResponse (optional defaults for test fixtures & tooling)
export type ProtoLTPCInput = Partial<ProtoLTPC>;
export type ProtoQuoteInput = Partial<ProtoQuote>;
export type ProtoOptionGreeksInput = Partial<ProtoOptionGreeks>;
export type ProtoOHLCInput = Partial<ProtoOHLC>;
export interface ProtoMarketLevelInput {
  readonly bidAskQuote?: readonly ProtoQuoteInput[];
}
export interface ProtoMarketOHLCInput {
  readonly ohlc?: readonly ProtoOHLCInput[];
}
export interface ProtoMarketFullFeedInput {
  readonly ltpc?: ProtoLTPCInput;
  readonly marketLevel?: ProtoMarketLevelInput;
  readonly optionGreeks?: ProtoOptionGreeksInput;
  readonly marketOHLC?: ProtoMarketOHLCInput;
  readonly atp?: number;
  readonly vtt?: number;
  readonly oi?: number;
  readonly iv?: number;
  readonly tbq?: number;
  readonly tsq?: number;
  readonly iep?: number;
  readonly rp?: number;
  readonly ieq?: number;
  readonly iiqTotal?: number;
  readonly iiqM?: number;
  readonly casEligible?: boolean;
}
export interface ProtoIndexFullFeedInput {
  readonly ltpc?: ProtoLTPCInput;
  readonly marketOHLC?: ProtoMarketOHLCInput;
}
export interface ProtoFullFeedInput {
  readonly marketFF?: ProtoMarketFullFeedInput;
  readonly indexFF?: ProtoIndexFullFeedInput;
}
export interface ProtoFirstLevelWithGreeksInput {
  readonly ltpc?: ProtoLTPCInput;
  readonly firstDepth?: ProtoQuoteInput;
  readonly optionGreeks?: ProtoOptionGreeksInput;
  readonly vtt?: number;
  readonly oi?: number;
  readonly iv?: number;
}
export interface ProtoFeedInput {
  readonly ltpc?: ProtoLTPCInput;
  readonly fullFeed?: ProtoFullFeedInput;
  readonly firstLevelWithGreeks?: ProtoFirstLevelWithGreeksInput;
  readonly requestMode?: RequestMode;
}
export type ProtoStatusInfoInput = Partial<ProtoStatusInfo>;
export interface ProtoMarketInfoInput {
  readonly segmentStatus?: Readonly<Record<string, MarketStatus>>;
  readonly casMarketStatus?: Readonly<Record<string, ProtoStatusInfoInput>>;
  readonly preOpenSessionStatus?: Readonly<Record<string, ProtoStatusInfoInput>>;
}
export interface ProtoFeedResponseInput {
  readonly type?: FeedType;
  readonly feeds?: Readonly<Record<string, ProtoFeedInput>>;
  readonly currentTs?: number;
  readonly marketInfo?: ProtoMarketInfoInput;
}

const utf8Decoder = new TextDecoder('utf-8');
const utf8Encoder = new TextEncoder();

class ProtoReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos: number;
  private readonly end: number;

  constructor(bytes: Uint8Array, start = 0, end = bytes.byteLength) {
    this.bytes = bytes;
    // CRITICAL: Respect byteOffset & byteLength for Node Buffer pool slices
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
    this.end = end;
  }

  hasMore(): boolean {
    return this.pos < this.end;
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) {
        throw new UpstoxProtoDecodeError('Unexpected EOF while reading varint');
      }
      const byte = this.bytes[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new UpstoxProtoDecodeError('Varint exceeds 10 bytes');
  }

  readInt64(): number {
    // Lossless signed 64-bit two's-complement conversion (handles negative CAS iiqTotal & 13-digit ms timestamps)
    return Number(BigInt.asIntN(64, this.readVarintBigInt()));
  }

  readEnum(): number {
    return Number(BigInt.asIntN(32, this.readVarintBigInt()));
  }

  readBool(): boolean {
    return this.readVarintBigInt() !== 0n;
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readVarintBigInt();
    const wireType = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0 || fieldNumber > 0x1fffffff || !Number.isSafeInteger(fieldNumber)) {
      throw new UpstoxProtoDecodeError(`Invalid protobuf field number: ${fieldNumber}`);
    }
    if (wireType === 3 || wireType === 4 || wireType > 5) {
      throw new UpstoxProtoDecodeError(`Unsupported protobuf wire type: ${wireType}`);
    }
    return { fieldNumber, wireType };
  }

  expectWireType(actual: number, expected: number, fieldName: string): void {
    if (actual !== expected) {
      throw new UpstoxProtoDecodeError(
        `Wire type mismatch for ${fieldName}: expected ${expected}, got ${actual}`
      );
    }
  }

  readDouble(): number {
    if (this.pos + 8 > this.end) {
      throw new UpstoxProtoDecodeError('Truncated 64-bit double field');
    }
    const val = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return val;
  }

  readLength(): number {
    const raw = this.readVarintBigInt();
    if (raw < 0n || raw > BigInt(this.end - this.pos)) {
      throw new UpstoxProtoDecodeError(
        `Length-delimited field out of bounds: ${raw.toString()} > ${this.end - this.pos}`
      );
    }
    return Number(raw);
  }

  readSubReader(): ProtoReader {
    const len = this.readLength();
    const sub = new ProtoReader(this.bytes, this.pos, this.pos + len);
    this.pos += len;
    return sub;
  }

  readString(): string {
    const len = this.readLength();
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return utf8Decoder.decode(slice);
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBigInt();
        return;
      case 1:
        if (this.pos + 8 > this.end) {
          throw new UpstoxProtoDecodeError('Truncated 64-bit fixed field');
        }
        this.pos += 8;
        return;
      case 2: {
        const len = this.readLength();
        this.pos += len;
        return;
      }
      case 5:
        if (this.pos + 4 > this.end) {
          throw new UpstoxProtoDecodeError('Truncated 32-bit fixed field');
        }
        this.pos += 4;
        return;
      default:
        throw new UpstoxProtoDecodeError(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

class ProtoWriter {
  private readonly out: number[] = [];
  private readonly doubleBuf = new ArrayBuffer(8);
  private readonly doubleView = new DataView(this.doubleBuf);
  private readonly doubleBytes = new Uint8Array(this.doubleBuf);

  writeVarintBigInt(value: bigint): void {
    let u = BigInt.asUintN(64, value);
    while (u >= 0x80n) {
      this.out.push(Number((u & 0x7fn) | 0x80n));
      u >>= 7n;
    }
    this.out.push(Number(u));
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarintBigInt((BigInt(fieldNumber) << 3n) | BigInt(wireType));
  }

  writeInt64Field(fieldNumber: number, value: number | bigint | undefined): void {
    if (value === undefined || value === 0 || value === 0n) return;
    const big = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
    this.writeTag(fieldNumber, 0);
    this.writeVarintBigInt(BigInt.asUintN(64, big));
  }

  writeDoubleField(fieldNumber: number, value: number | undefined, forceEmit = false): void {
    if (value === undefined || (!forceEmit && value === 0)) return;
    this.writeTag(fieldNumber, 1);
    this.doubleView.setFloat64(0, value, true);
    for (let i = 0; i < 8; i++) {
      this.out.push(this.doubleBytes[i]);
    }
  }

  writeBoolField(fieldNumber: number, value: boolean | undefined): void {
    if (!value) return;
    this.writeTag(fieldNumber, 0);
    this.out.push(1);
  }

  writeEnumField(fieldNumber: number, value: number | undefined, forceEmit = false): void {
    if (value === undefined || (!forceEmit && value === 0)) return;
    this.writeTag(fieldNumber, 0);
    this.writeVarintBigInt(BigInt.asUintN(64, BigInt(Math.trunc(value))));
  }

  writeStringField(fieldNumber: number, value: string | undefined): void {
    if (!value) return;
    const encoded = utf8Encoder.encode(value);
    this.writeTag(fieldNumber, 2);
    this.writeVarintBigInt(BigInt(encoded.byteLength));
    for (let i = 0; i < encoded.byteLength; i++) {
      this.out.push(encoded[i]);
    }
  }

  writeSubMessage(fieldNumber: number, subBytes: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarintBigInt(BigInt(subBytes.byteLength));
    for (let i = 0; i < subBytes.byteLength; i++) {
      this.out.push(subBytes[i]);
    }
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

function toUint8Array(input: Uint8Array | ArrayBuffer): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

// ============================================================================
// Decoders (all 15 messages in MarketDataFeedV3.proto)
// ============================================================================

function decodeDoubleValueReader(reader: ProtoReader): number {
  let value = 0;
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 1, 'DoubleValue.value');
      value = reader.readDouble();
    } else {
      reader.skipField(wireType);
    }
  }
  return value;
}

export function decodeDoubleValue(input: Uint8Array | ArrayBuffer): number {
  return decodeDoubleValueReader(new ProtoReader(toUint8Array(input)));
}

export function encodeDoubleValue(value: number): Uint8Array {
  const writer = new ProtoWriter();
  writer.writeDoubleField(1, value);
  return writer.toUint8Array();
}

function decodeLTPC(reader: ProtoReader): ProtoLTPC {
  const out: ProtoLTPC = { ltp: 0, ltt: 0, ltq: 0, cp: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 1, 'LTPC.ltp');
        out.ltp = reader.readDouble();
        break;
      case 2:
        reader.expectWireType(wireType, 0, 'LTPC.ltt');
        out.ltt = reader.readInt64();
        break;
      case 3:
        reader.expectWireType(wireType, 0, 'LTPC.ltq');
        out.ltq = reader.readInt64();
        break;
      case 4:
        reader.expectWireType(wireType, 1, 'LTPC.cp');
        out.cp = reader.readDouble();
        break;
      case 5:
        reader.expectWireType(wireType, 2, 'LTPC.iep');
        out.iep = decodeDoubleValueReader(reader.readSubReader());
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeQuote(reader: ProtoReader): ProtoQuote {
  const out: ProtoQuote = { bidQ: 0, bidP: 0, askQ: 0, askP: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 0, 'Quote.bidQ');
        out.bidQ = reader.readInt64();
        break;
      case 2:
        reader.expectWireType(wireType, 1, 'Quote.bidP');
        out.bidP = reader.readDouble();
        break;
      case 3:
        reader.expectWireType(wireType, 0, 'Quote.askQ');
        out.askQ = reader.readInt64();
        break;
      case 4:
        reader.expectWireType(wireType, 1, 'Quote.askP');
        out.askP = reader.readDouble();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeMarketLevel(reader: ProtoReader): ProtoMarketLevel {
  const bidAskQuote: ProtoQuote[] = [];
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 2, 'MarketLevel.bidAskQuote');
      bidAskQuote.push(decodeQuote(reader.readSubReader()));
    } else {
      reader.skipField(wireType);
    }
  }
  return { bidAskQuote };
}

function decodeOptionGreeks(reader: ProtoReader): ProtoOptionGreeks {
  const out: ProtoOptionGreeks = { delta: 0, theta: 0, gamma: 0, vega: 0, rho: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 1, 'OptionGreeks.delta');
        out.delta = reader.readDouble();
        break;
      case 2:
        reader.expectWireType(wireType, 1, 'OptionGreeks.theta');
        out.theta = reader.readDouble();
        break;
      case 3:
        reader.expectWireType(wireType, 1, 'OptionGreeks.gamma');
        out.gamma = reader.readDouble();
        break;
      case 4:
        reader.expectWireType(wireType, 1, 'OptionGreeks.vega');
        out.vega = reader.readDouble();
        break;
      case 5:
        reader.expectWireType(wireType, 1, 'OptionGreeks.rho');
        out.rho = reader.readDouble();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeOHLC(reader: ProtoReader): ProtoOHLC {
  const out: ProtoOHLC = {
    interval: '',
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    vol: 0,
    ts: 0,
  };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'OHLC.interval');
        out.interval = reader.readString();
        break;
      case 2:
        reader.expectWireType(wireType, 1, 'OHLC.open');
        out.open = reader.readDouble();
        break;
      case 3:
        reader.expectWireType(wireType, 1, 'OHLC.high');
        out.high = reader.readDouble();
        break;
      case 4:
        reader.expectWireType(wireType, 1, 'OHLC.low');
        out.low = reader.readDouble();
        break;
      case 5:
        reader.expectWireType(wireType, 1, 'OHLC.close');
        out.close = reader.readDouble();
        break;
      case 6:
        reader.expectWireType(wireType, 0, 'OHLC.vol');
        out.vol = reader.readInt64();
        break;
      case 7:
        reader.expectWireType(wireType, 0, 'OHLC.ts');
        out.ts = reader.readInt64();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeMarketOHLC(reader: ProtoReader): ProtoMarketOHLC {
  const ohlc: ProtoOHLC[] = [];
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 2, 'MarketOHLC.ohlc');
      ohlc.push(decodeOHLC(reader.readSubReader()));
    } else {
      reader.skipField(wireType);
    }
  }
  return { ohlc };
}

function decodeMarketFullFeed(reader: ProtoReader): ProtoMarketFullFeed {
  const out: ProtoMarketFullFeed = {
    atp: 0,
    vtt: 0,
    oi: 0,
    iv: 0,
    tbq: 0,
    tsq: 0,
    iep: 0,
    rp: 0,
    ieq: 0,
    iiqTotal: 0,
    iiqM: 0,
    casEligible: false,
  };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'MarketFullFeed.ltpc');
        out.ltpc = decodeLTPC(reader.readSubReader());
        break;
      case 2:
        reader.expectWireType(wireType, 2, 'MarketFullFeed.marketLevel');
        out.marketLevel = decodeMarketLevel(reader.readSubReader());
        break;
      case 3:
        reader.expectWireType(wireType, 2, 'MarketFullFeed.optionGreeks');
        out.optionGreeks = decodeOptionGreeks(reader.readSubReader());
        break;
      case 4:
        reader.expectWireType(wireType, 2, 'MarketFullFeed.marketOHLC');
        out.marketOHLC = decodeMarketOHLC(reader.readSubReader());
        break;
      case 5:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.atp');
        out.atp = reader.readDouble();
        break;
      case 6:
        reader.expectWireType(wireType, 0, 'MarketFullFeed.vtt');
        out.vtt = reader.readInt64();
        break;
      case 7:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.oi');
        out.oi = reader.readDouble();
        break;
      case 8:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.iv');
        out.iv = reader.readDouble();
        break;
      case 9:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.tbq');
        out.tbq = reader.readDouble();
        break;
      case 10:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.tsq');
        out.tsq = reader.readDouble();
        break;
      case 11:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.iep');
        out.iep = reader.readDouble();
        break;
      case 12:
        reader.expectWireType(wireType, 1, 'MarketFullFeed.rp');
        out.rp = reader.readDouble();
        break;
      case 13:
        reader.expectWireType(wireType, 0, 'MarketFullFeed.ieq');
        out.ieq = reader.readInt64();
        break;
      case 14:
        reader.expectWireType(wireType, 0, 'MarketFullFeed.iiqTotal');
        out.iiqTotal = reader.readInt64();
        break;
      case 15:
        reader.expectWireType(wireType, 0, 'MarketFullFeed.iiqM');
        out.iiqM = reader.readInt64();
        break;
      case 16:
        reader.expectWireType(wireType, 0, 'MarketFullFeed.casEligible');
        out.casEligible = reader.readBool();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeIndexFullFeed(reader: ProtoReader): ProtoIndexFullFeed {
  const out: ProtoIndexFullFeed = {};
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'IndexFullFeed.ltpc');
        out.ltpc = decodeLTPC(reader.readSubReader());
        break;
      case 2:
        reader.expectWireType(wireType, 2, 'IndexFullFeed.marketOHLC');
        out.marketOHLC = decodeMarketOHLC(reader.readSubReader());
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeFullFeed(reader: ProtoReader): ProtoFullFeed {
  const out: ProtoFullFeed = {};
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'FullFeed.marketFF');
        out.marketFF = decodeMarketFullFeed(reader.readSubReader());
        delete out.indexFF;
        break;
      case 2:
        reader.expectWireType(wireType, 2, 'FullFeed.indexFF');
        out.indexFF = decodeIndexFullFeed(reader.readSubReader());
        delete out.marketFF;
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeFirstLevelWithGreeks(reader: ProtoReader): ProtoFirstLevelWithGreeks {
  const out: ProtoFirstLevelWithGreeks = { vtt: 0, oi: 0, iv: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'FirstLevelWithGreeks.ltpc');
        out.ltpc = decodeLTPC(reader.readSubReader());
        break;
      case 2:
        reader.expectWireType(wireType, 2, 'FirstLevelWithGreeks.firstDepth');
        out.firstDepth = decodeQuote(reader.readSubReader());
        break;
      case 3:
        reader.expectWireType(wireType, 2, 'FirstLevelWithGreeks.optionGreeks');
        out.optionGreeks = decodeOptionGreeks(reader.readSubReader());
        break;
      case 4:
        reader.expectWireType(wireType, 0, 'FirstLevelWithGreeks.vtt');
        out.vtt = reader.readInt64();
        break;
      case 5:
        reader.expectWireType(wireType, 1, 'FirstLevelWithGreeks.oi');
        out.oi = reader.readDouble();
        break;
      case 6:
        reader.expectWireType(wireType, 1, 'FirstLevelWithGreeks.iv');
        out.iv = reader.readDouble();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeFeed(reader: ProtoReader): ProtoFeed {
  const out: ProtoFeed = { requestMode: RequestMode.ltpc };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'Feed.ltpc');
        out.ltpc = decodeLTPC(reader.readSubReader());
        delete out.fullFeed;
        delete out.firstLevelWithGreeks;
        break;
      case 2:
        reader.expectWireType(wireType, 2, 'Feed.fullFeed');
        out.fullFeed = decodeFullFeed(reader.readSubReader());
        delete out.ltpc;
        delete out.firstLevelWithGreeks;
        break;
      case 3:
        reader.expectWireType(wireType, 2, 'Feed.firstLevelWithGreeks');
        out.firstLevelWithGreeks = decodeFirstLevelWithGreeks(reader.readSubReader());
        delete out.ltpc;
        delete out.fullFeed;
        break;
      case 4:
        reader.expectWireType(wireType, 0, 'Feed.requestMode');
        out.requestMode = reader.readEnum() as RequestMode;
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeStatusInfo(reader: ProtoReader): ProtoStatusInfo {
  const out: ProtoStatusInfo = { status: '', updatedTime: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 2, 'StatusInfo.status');
        out.status = reader.readString();
        break;
      case 2:
        reader.expectWireType(wireType, 0, 'StatusInfo.updatedTime');
        out.updatedTime = reader.readInt64();
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeSegmentStatusEntry(reader: ProtoReader): [string, MarketStatus] {
  let key = '';
  let value: MarketStatus = MarketStatus.PRE_OPEN_START;
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 2, 'MarketInfo.segmentStatus.key');
      key = reader.readString();
    } else if (fieldNumber === 2) {
      reader.expectWireType(wireType, 0, 'MarketInfo.segmentStatus.value');
      value = reader.readEnum() as MarketStatus;
    } else {
      reader.skipField(wireType);
    }
  }
  return [key, value];
}

function decodeStatusInfoMapEntry(reader: ProtoReader): [string, ProtoStatusInfo] {
  let key = '';
  let value: ProtoStatusInfo = { status: '', updatedTime: 0 };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 2, 'MarketInfo.statusMap.key');
      key = reader.readString();
    } else if (fieldNumber === 2) {
      reader.expectWireType(wireType, 2, 'MarketInfo.statusMap.value');
      value = decodeStatusInfo(reader.readSubReader());
    } else {
      reader.skipField(wireType);
    }
  }
  return [key, value];
}

function setSafeMapEntry<V>(record: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function decodeMarketInfo(reader: ProtoReader): ProtoMarketInfo {
  const out: ProtoMarketInfo = {
    segmentStatus: {},
    casMarketStatus: {},
    preOpenSessionStatus: {},
  };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1: {
        reader.expectWireType(wireType, 2, 'MarketInfo.segmentStatus');
        const [k, v] = decodeSegmentStatusEntry(reader.readSubReader());
        setSafeMapEntry(out.segmentStatus, k, v);
        break;
      }
      case 2: {
        reader.expectWireType(wireType, 2, 'MarketInfo.casMarketStatus');
        const [k, v] = decodeStatusInfoMapEntry(reader.readSubReader());
        setSafeMapEntry(out.casMarketStatus, k, v);
        break;
      }
      case 3: {
        reader.expectWireType(wireType, 2, 'MarketInfo.preOpenSessionStatus');
        const [k, v] = decodeStatusInfoMapEntry(reader.readSubReader());
        setSafeMapEntry(out.preOpenSessionStatus, k, v);
        break;
      }
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

function decodeFeedsMapEntry(reader: ProtoReader): [string, ProtoFeed] {
  let key = '';
  let value: ProtoFeed = { requestMode: RequestMode.ltpc };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      reader.expectWireType(wireType, 2, 'FeedResponse.feeds.key');
      key = reader.readString();
    } else if (fieldNumber === 2) {
      reader.expectWireType(wireType, 2, 'FeedResponse.feeds.value');
      value = decodeFeed(reader.readSubReader());
    } else {
      reader.skipField(wireType);
    }
  }
  return [key, value];
}

export function decodeFeedResponse(input: Uint8Array | ArrayBuffer): ProtoFeedResponse {
  const reader = new ProtoReader(toUint8Array(input));
  const out: ProtoFeedResponse = {
    type: FeedType.initial_feed,
    feeds: {},
    currentTs: 0,
  };
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        reader.expectWireType(wireType, 0, 'FeedResponse.type');
        out.type = reader.readEnum() as FeedType;
        break;
      case 2: {
        reader.expectWireType(wireType, 2, 'FeedResponse.feeds');
        const [k, v] = decodeFeedsMapEntry(reader.readSubReader());
        setSafeMapEntry(out.feeds, k, v);
        break;
      }
      case 3:
        reader.expectWireType(wireType, 0, 'FeedResponse.currentTs');
        out.currentTs = reader.readInt64();
        break;
      case 4:
        reader.expectWireType(wireType, 2, 'FeedResponse.marketInfo');
        out.marketInfo = decodeMarketInfo(reader.readSubReader());
        break;
      default:
        reader.skipField(wireType);
    }
  }
  return out;
}

// ============================================================================
// Encoders (byte-exact Proto3 encoding for round-trip testing & tooling)
// ============================================================================

function encodeLTPC(ltpc: ProtoLTPCInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeDoubleField(1, ltpc.ltp);
  w.writeInt64Field(2, ltpc.ltt);
  w.writeInt64Field(3, ltpc.ltq);
  w.writeDoubleField(4, ltpc.cp);
  if (ltpc.iep !== undefined) {
    w.writeSubMessage(5, encodeDoubleValue(ltpc.iep));
  }
  return w.toUint8Array();
}

function encodeQuote(q: ProtoQuoteInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeInt64Field(1, q.bidQ);
  w.writeDoubleField(2, q.bidP);
  w.writeInt64Field(3, q.askQ);
  w.writeDoubleField(4, q.askP);
  return w.toUint8Array();
}

function encodeMarketLevel(level: ProtoMarketLevelInput): Uint8Array {
  const w = new ProtoWriter();
  for (const quote of level.bidAskQuote ?? []) {
    w.writeSubMessage(1, encodeQuote(quote));
  }
  return w.toUint8Array();
}

function encodeOptionGreeks(greeks: ProtoOptionGreeksInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeDoubleField(1, greeks.delta);
  w.writeDoubleField(2, greeks.theta);
  w.writeDoubleField(3, greeks.gamma);
  w.writeDoubleField(4, greeks.vega);
  w.writeDoubleField(5, greeks.rho);
  return w.toUint8Array();
}

function encodeOHLC(bar: ProtoOHLCInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeStringField(1, bar.interval);
  w.writeDoubleField(2, bar.open);
  w.writeDoubleField(3, bar.high);
  w.writeDoubleField(4, bar.low);
  w.writeDoubleField(5, bar.close);
  w.writeInt64Field(6, bar.vol);
  w.writeInt64Field(7, bar.ts);
  return w.toUint8Array();
}

function encodeMarketOHLC(moh: ProtoMarketOHLCInput): Uint8Array {
  const w = new ProtoWriter();
  for (const bar of moh.ohlc ?? []) {
    w.writeSubMessage(1, encodeOHLC(bar));
  }
  return w.toUint8Array();
}

function encodeMarketFullFeed(mff: ProtoMarketFullFeedInput): Uint8Array {
  const w = new ProtoWriter();
  if (mff.ltpc !== undefined) w.writeSubMessage(1, encodeLTPC(mff.ltpc));
  if (mff.marketLevel !== undefined) w.writeSubMessage(2, encodeMarketLevel(mff.marketLevel));
  if (mff.optionGreeks !== undefined) w.writeSubMessage(3, encodeOptionGreeks(mff.optionGreeks));
  if (mff.marketOHLC !== undefined) w.writeSubMessage(4, encodeMarketOHLC(mff.marketOHLC));
  w.writeDoubleField(5, mff.atp);
  w.writeInt64Field(6, mff.vtt);
  w.writeDoubleField(7, mff.oi);
  w.writeDoubleField(8, mff.iv);
  w.writeDoubleField(9, mff.tbq);
  w.writeDoubleField(10, mff.tsq);
  w.writeDoubleField(11, mff.iep);
  w.writeDoubleField(12, mff.rp);
  w.writeInt64Field(13, mff.ieq);
  w.writeInt64Field(14, mff.iiqTotal);
  w.writeInt64Field(15, mff.iiqM);
  w.writeBoolField(16, mff.casEligible);
  return w.toUint8Array();
}

function encodeIndexFullFeed(iff: ProtoIndexFullFeedInput): Uint8Array {
  const w = new ProtoWriter();
  if (iff.ltpc !== undefined) w.writeSubMessage(1, encodeLTPC(iff.ltpc));
  if (iff.marketOHLC !== undefined) w.writeSubMessage(2, encodeMarketOHLC(iff.marketOHLC));
  return w.toUint8Array();
}

function encodeFullFeed(ff: ProtoFullFeedInput): Uint8Array {
  const w = new ProtoWriter();
  if (ff.marketFF !== undefined) {
    w.writeSubMessage(1, encodeMarketFullFeed(ff.marketFF));
  } else if (ff.indexFF !== undefined) {
    w.writeSubMessage(2, encodeIndexFullFeed(ff.indexFF));
  }
  return w.toUint8Array();
}

function encodeFirstLevelWithGreeks(flg: ProtoFirstLevelWithGreeksInput): Uint8Array {
  const w = new ProtoWriter();
  if (flg.ltpc !== undefined) w.writeSubMessage(1, encodeLTPC(flg.ltpc));
  if (flg.firstDepth !== undefined) w.writeSubMessage(2, encodeQuote(flg.firstDepth));
  if (flg.optionGreeks !== undefined) w.writeSubMessage(3, encodeOptionGreeks(flg.optionGreeks));
  w.writeInt64Field(4, flg.vtt);
  w.writeDoubleField(5, flg.oi);
  w.writeDoubleField(6, flg.iv);
  return w.toUint8Array();
}

function encodeFeed(feed: ProtoFeedInput): Uint8Array {
  const w = new ProtoWriter();
  if (feed.ltpc !== undefined) {
    w.writeSubMessage(1, encodeLTPC(feed.ltpc));
  } else if (feed.fullFeed !== undefined) {
    w.writeSubMessage(2, encodeFullFeed(feed.fullFeed));
  } else if (feed.firstLevelWithGreeks !== undefined) {
    w.writeSubMessage(3, encodeFirstLevelWithGreeks(feed.firstLevelWithGreeks));
  }
  w.writeEnumField(4, feed.requestMode);
  return w.toUint8Array();
}

function encodeStatusInfo(info: ProtoStatusInfoInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeStringField(1, info.status);
  w.writeInt64Field(2, info.updatedTime);
  return w.toUint8Array();
}

function encodeMarketInfo(info: ProtoMarketInfoInput): Uint8Array {
  const w = new ProtoWriter();
  for (const [seg, status] of Object.entries(info.segmentStatus ?? {})) {
    const entry = new ProtoWriter();
    entry.writeStringField(1, seg);
    entry.writeEnumField(2, status, true);
    w.writeSubMessage(1, entry.toUint8Array());
  }
  for (const [seg, statusInfo] of Object.entries(info.casMarketStatus ?? {})) {
    const entry = new ProtoWriter();
    entry.writeStringField(1, seg);
    entry.writeSubMessage(2, encodeStatusInfo(statusInfo));
    w.writeSubMessage(2, entry.toUint8Array());
  }
  for (const [seg, statusInfo] of Object.entries(info.preOpenSessionStatus ?? {})) {
    const entry = new ProtoWriter();
    entry.writeStringField(1, seg);
    entry.writeSubMessage(2, encodeStatusInfo(statusInfo));
    w.writeSubMessage(3, entry.toUint8Array());
  }
  return w.toUint8Array();
}

export function encodeFeedResponse(response: ProtoFeedResponseInput): Uint8Array {
  const w = new ProtoWriter();
  w.writeEnumField(1, response.type);
  for (const [instrumentKey, feed] of Object.entries(response.feeds ?? {})) {
    const entry = new ProtoWriter();
    entry.writeStringField(1, instrumentKey);
    entry.writeSubMessage(2, encodeFeed(feed));
    w.writeSubMessage(2, entry.toUint8Array());
  }
  w.writeInt64Field(3, response.currentTs);
  if (response.marketInfo !== undefined) {
    w.writeSubMessage(4, encodeMarketInfo(response.marketInfo));
  }
  return w.toUint8Array();
}

// ============================================================================
// Cumulative `vtt` -> Incremental Delta Volume Tracker & Tick Conversion
// ============================================================================

export class UpstoxVttDeltaTracker {
  private readonly prevVttByKey = new Map<string, number>();

  /**
   * Converts Upstox V3 cumulative `vtt` into incremental per-tick volume delta
   * compatible with `WsTickHub.updateBarBucket` (`existing.volume += tick.volume`).
   */
  nextVolume(
    instrumentKey: string,
    vtt: number | undefined,
    ltq: number | undefined,
    isInitialFeed = false
  ): number {
    const cleanLtq =
      typeof ltq === 'number' && Number.isFinite(ltq) && ltq > 0 ? Math.trunc(ltq) : 0;

    // Modes without cumulative vtt (LTPC-only, IndexFullFeed, or absent/0 vtt): fall back to ltq
    if (typeof vtt !== 'number' || !Number.isFinite(vtt) || vtt <= 0) {
      return isInitialFeed ? 0 : cleanLtq;
    }

    const cleanVtt = Math.trunc(vtt);
    const prev = this.prevVttByKey.get(instrumentKey);

    if (prev === undefined) {
      // First tick observed for this key: seed baseline, never dump full-day vtt into current bar
      this.prevVttByKey.set(instrumentKey, cleanVtt);
      return isInitialFeed ? 0 : cleanLtq;
    }

    if (cleanVtt < prev) {
      // New trading day rollover or broker counter reset
      this.prevVttByKey.set(instrumentKey, cleanVtt);
      return isInitialFeed ? 0 : cleanVtt;
    }

    // Normal monotonic increment (vtt === prev => quote/OI-only tick => delta 0; do NOT reuse stale ltq)
    // On initial_feed snapshots (e.g. after WS reconnect or change_mode), always re-seed baseline and emit 0.
    this.prevVttByKey.set(instrumentKey, cleanVtt);
    return isInitialFeed ? 0 : cleanVtt - prev;
  }

  getLastVtt(instrumentKey: string): number | undefined {
    return this.prevVttByKey.get(instrumentKey);
  }

  reset(instrumentKey?: string): void {
    if (instrumentKey !== undefined) {
      this.prevVttByKey.delete(instrumentKey);
    } else {
      this.prevVttByKey.clear();
    }
  }
}

export function normalizeUpstoxProtobufIv(rawIv: number | undefined): number | undefined {
  if (typeof rawIv !== 'number' || !Number.isFinite(rawIv) || rawIv <= 0) {
    return undefined;
  }
  // Upstox Protobuf iv is decimal fraction (e.g. 0.1314 = 13.14%), while REST /v2/option/chain is %
  if (rawIv <= 5) {
    return Math.round(rawIv * 1_000_000) / 10_000;
  }
  return Math.round(rawIv * 10_000) / 10_000;
}

export interface FeedConversionOptions {
  readonly vttTracker?: UpstoxVttDeltaTracker;
  readonly nowMs?: number;
}

function normalizeEpochMs(ts: number | undefined): number {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return 0;
  }
  return ts < 1e11 ? Math.trunc(ts * 1000) : Math.trunc(ts);
}

export function feedResponseToNormalizedTicks(
  response: ProtoFeedResponse,
  options?: FeedConversionOptions
): NormalizedMarketTick[] {
  if (response.type === FeedType.market_info) {
    return [];
  }

  const isInitial = response.type === FeedType.initial_feed;
  const fallbackNowMs = options?.nowMs ?? Date.now();
  const respTsMs = normalizeEpochMs(response.currentTs);
  const ticks: NormalizedMarketTick[] = [];

  for (const [instrumentKey, feed] of Object.entries(response.feeds)) {
    let ltpc: ProtoLTPC | undefined;
    let l1Quote: ProtoQuote | undefined;
    let greeks: ProtoOptionGreeks | undefined;
    let vtt: number | undefined;
    let rawOi = 0;
    let rawIv: number | undefined;

    if (feed.fullFeed?.marketFF) {
      const m = feed.fullFeed.marketFF;
      ltpc = m.ltpc;
      l1Quote = m.marketLevel?.bidAskQuote?.[0];
      greeks = m.optionGreeks;
      vtt = m.vtt;
      rawOi = m.oi;
      rawIv = m.iv;
    } else if (feed.fullFeed?.indexFF) {
      ltpc = feed.fullFeed.indexFF.ltpc;
    } else if (feed.firstLevelWithGreeks) {
      const f = feed.firstLevelWithGreeks;
      ltpc = f.ltpc;
      l1Quote = f.firstDepth;
      greeks = f.optionGreeks;
      vtt = f.vtt;
      rawOi = f.oi;
      rawIv = f.iv;
    } else if (feed.ltpc) {
      ltpc = feed.ltpc;
    }

    const ltp = ltpc?.ltp ?? 0;
    // Safety guard: never forward ltp <= 0 ticks into WsTickHub (would falsely trigger active SLs)
    if (!Number.isFinite(ltp) || ltp <= 0) {
      continue;
    }

    const bid =
      l1Quote !== undefined && Number.isFinite(l1Quote.bidP) && l1Quote.bidP > 0
        ? l1Quote.bidP
        : ltp;
    const ask =
      l1Quote !== undefined && Number.isFinite(l1Quote.askP) && l1Quote.askP > 0
        ? l1Quote.askP
        : ltp;

    const lttMs = normalizeEpochMs(ltpc?.ltt);
    const timestampMs = lttMs || respTsMs || fallbackNowMs;

    const fallbackLtq =
      typeof ltpc?.ltq === 'number' && Number.isFinite(ltpc.ltq) && ltpc.ltq > 0
        ? Math.trunc(ltpc.ltq)
        : 0;
    const volume = options?.vttTracker
      ? options.vttTracker.nextVolume(instrumentKey, vtt, ltpc?.ltq, isInitial)
      : isInitial
        ? 0
        : fallbackLtq;

    const oi = typeof rawOi === 'number' && Number.isFinite(rawOi) && rawOi > 0 ? rawOi : 0;
    const iv = normalizeUpstoxProtobufIv(rawIv);

    const safeDelta = greeks !== undefined && Number.isFinite(greeks.delta) ? greeks.delta : 0;
    const safeGamma = greeks !== undefined && Number.isFinite(greeks.gamma) ? greeks.gamma : 0;
    const safeTheta = greeks !== undefined && Number.isFinite(greeks.theta) ? greeks.theta : 0;
    const safeVega = greeks !== undefined && Number.isFinite(greeks.vega) ? greeks.vega : 0;
    const hasGreeks =
      greeks !== undefined &&
      (safeDelta !== 0 || safeGamma !== 0 || safeTheta !== 0 || safeVega !== 0);

    const prevClose =
      ltpc !== undefined && Number.isFinite(ltpc.cp) && ltpc.cp > 0 ? ltpc.cp : undefined;

    ticks.push({
      instrumentKey,
      ltp,
      ...(prevClose !== undefined ? { prevClose } : {}),
      bid,
      ask,
      volume,
      oi,
      timestampMs,
      ...(iv !== undefined ? { iv } : {}),
      ...(hasGreeks
        ? {
            delta: safeDelta,
            gamma: safeGamma,
            theta: safeTheta,
            vega: safeVega,
          }
        : {}),
    });
  }

  return ticks;
}

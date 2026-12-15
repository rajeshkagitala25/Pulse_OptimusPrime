import type { MarketConfig } from '../core/types.ts';

export const NIFTY50_MARKET: MarketConfig = {
  id: 'NIFTY50',
  name: 'NIFTY 50',
  shortName: 'NIFTY',
  exchange: 'NSE',
  yahooSymbol: '^NSEI',
  upstoxInstrumentKey: 'NSE_INDEX|Nifty 50',
  nseOptionSymbol: 'NIFTY',
  lotSize: 65,
  strikeStep: 50,
  itmOffsetPts: 100,
  tightWallPinPts: 150,
  minWallRunwayPts: 60,
  nearAtmRadiusPts: 300,
  masterWeight: 0.4,
  weeklyExpiryWeekday: 2, // Tuesday (NSE weekly expiry since Sep 2025)
  fallbackBaseSpot: 24650,
  heavyweights: [
    { symbol: 'HDFCBANK.NS', name: 'HDFC Bank', weightPct: 12.1 },
    { symbol: 'RELIANCE.NS', name: 'Reliance Ind.', weightPct: 9.4 },
    { symbol: 'ICICIBANK.NS', name: 'ICICI Bank', weightPct: 8.6 },
    { symbol: 'INFY.NS', name: 'Infosys', weightPct: 5.9 },
    { symbol: 'TCS.NS', name: 'TCS', weightPct: 4.3 },
  ],
  crossIndexRef: {
    label: 'BankNifty',
    yahooSymbol: '^NSEBANK',
  },
};

export const BANKNIFTY_MARKET: MarketConfig = {
  id: 'BANKNIFTY',
  name: 'BANK NIFTY',
  shortName: 'BANKNIFTY',
  exchange: 'NSE',
  yahooSymbol: '^NSEBANK',
  upstoxInstrumentKey: 'NSE_INDEX|Nifty Bank',
  nseOptionSymbol: 'BANKNIFTY',
  lotSize: 30,
  strikeStep: 100,
  itmOffsetPts: 300,
  tightWallPinPts: 300,
  minWallRunwayPts: 140,
  nearAtmRadiusPts: 600,
  masterWeight: 0.35,
  weeklyExpiryWeekday: 2, // Last Tuesday (NSE monthly expiry since Sep 2025)
  fallbackBaseSpot: 52300,
  heavyweights: [
    { symbol: 'HDFCBANK.NS', name: 'HDFC Bank', weightPct: 28.5 },
    { symbol: 'ICICIBANK.NS', name: 'ICICI Bank', weightPct: 23.8 },
    { symbol: 'SBIN.NS', name: 'SBI', weightPct: 11.4 },
    { symbol: 'KOTAKBANK.NS', name: 'Kotak Bank', weightPct: 10.1 },
    { symbol: 'AXISBANK.NS', name: 'Axis Bank', weightPct: 9.6 },
  ],
  crossIndexRef: {
    label: 'Nifty 50',
    yahooSymbol: '^NSEI',
  },
};

export const SENSEX_MARKET: MarketConfig = {
  id: 'SENSEX',
  name: 'BSE SENSEX',
  shortName: 'SENSEX',
  exchange: 'BSE',
  yahooSymbol: '^BSESN',
  upstoxInstrumentKey: 'BSE_INDEX|SENSEX',
  lotSize: 20,
  strikeStep: 100,
  itmOffsetPts: 400,
  tightWallPinPts: 350,
  minWallRunwayPts: 160,
  nearAtmRadiusPts: 700,
  masterWeight: 0.25,
  weeklyExpiryWeekday: 4, // Thursday (BSE weekly expiry since Sep 2025)
  fallbackBaseSpot: 81100,
  heavyweights: [
    { symbol: 'HDFCBANK.BO', name: 'HDFC Bank', weightPct: 14.2 },
    { symbol: 'RELIANCE.BO', name: 'Reliance Ind.', weightPct: 11.6 },
    { symbol: 'ICICIBANK.BO', name: 'ICICI Bank', weightPct: 10.1 },
    { symbol: 'INFY.BO', name: 'Infosys', weightPct: 7.4 },
    { symbol: 'LT.BO', name: 'Larsen & Toubro', weightPct: 5.2 },
  ],
  crossIndexRef: {
    label: 'Nifty 50',
    yahooSymbol: '^NSEI',
  },
};

export const DEFAULT_MARKETS: MarketConfig[] = [
  NIFTY50_MARKET,
  BANKNIFTY_MARKET,
  SENSEX_MARKET,
];

/**
 * Additional ready-to-register market blueprints demonstrating plug-and-play worker extensibility.
 */
export const OPTIONAL_MARKET_PRESETS: Record<string, MarketConfig> = {
  FINNIFTY: {
    id: 'FINNIFTY',
    name: 'NIFTY FIN SERVICE',
    shortName: 'FINNIFTY',
    exchange: 'NSE',
    yahooSymbol: 'NIFTY_FIN_SERVICE.NS',
    upstoxInstrumentKey: 'NSE_INDEX|Nifty Fin Service',
    nseOptionSymbol: 'FINNIFTY',
    lotSize: 65,
    strikeStep: 50,
    itmOffsetPts: 100,
    tightWallPinPts: 150,
    minWallRunwayPts: 60,
    nearAtmRadiusPts: 300,
    masterWeight: 0.2,
    weeklyExpiryWeekday: 2,
    fallbackBaseSpot: 23800,
    heavyweights: [
      { symbol: 'HDFCBANK.NS', name: 'HDFC Bank', weightPct: 31.2 },
      { symbol: 'ICICIBANK.NS', name: 'ICICI Bank', weightPct: 24.5 },
      { symbol: 'BAJFINANCE.NS', name: 'Bajaj Finance', weightPct: 9.8 },
      { symbol: 'SBIN.NS', name: 'SBI', weightPct: 8.6 },
      { symbol: 'KOTAKBANK.NS', name: 'Kotak Bank', weightPct: 8.2 },
    ],
    crossIndexRef: {
      label: 'BankNifty',
      yahooSymbol: '^NSEBANK',
    },
  },
  MIDCPNIFTY: {
    id: 'MIDCPNIFTY',
    name: 'NIFTY MIDCAP SELECT',
    shortName: 'MIDCPNIFTY',
    exchange: 'NSE',
    yahooSymbol: 'NIFTY_MID_SELECT.NS',
    upstoxInstrumentKey: 'NSE_INDEX|NIFTY MID SELECT',
    nseOptionSymbol: 'MIDCPNIFTY',
    lotSize: 120,
    strikeStep: 25,
    itmOffsetPts: 50,
    tightWallPinPts: 75,
    minWallRunwayPts: 35,
    nearAtmRadiusPts: 150,
    masterWeight: 0.15,
    weeklyExpiryWeekday: 1,
    fallbackBaseSpot: 12650,
    heavyweights: [
      { symbol: 'PERSISTENT.NS', name: 'Persistent Sys', weightPct: 6.4 },
      { symbol: 'CUMMINSIND.NS', name: 'Cummins India', weightPct: 6.1 },
      { symbol: 'COFORGE.NS', name: 'Coforge', weightPct: 5.8 },
      { symbol: 'INDIANB.NS', name: 'Indian Bank', weightPct: 5.4 },
      { symbol: 'VOLTAS.NS', name: 'Voltas', weightPct: 5.1 },
    ],
    crossIndexRef: {
      label: 'Nifty 50',
      yahooSymbol: '^NSEI',
    },
  },
};

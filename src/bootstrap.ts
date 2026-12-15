import {
  DataSourceRegistry,
  GateRegistry,
  MasterStrategyRegistry,
  WorkerRegistry,
} from './core/registries.ts';
import {
  BlackScholesCalibratedChainSource,
  CalibratedFallbackSpotSource,
} from './datasources/calibratedFallbackSource.ts';
import { NseFiiDiiMacroSource, NsePublicOptionChainSource } from './datasources/nsePublicSource.ts';
import { UpstoxOptionChainSource } from './datasources/upstoxOptionChainSource.ts';
import { YahooFinanceSpotSource } from './datasources/yahooFinanceSource.ts';
import { createDefaultFiveGates } from './gates/index.ts';
import { MasterTradingAgent } from './master/masterAgent.ts';
import { createDefaultMasterStrategies } from './master/strategies/index.ts';
import { DEFAULT_MARKETS } from './workers/markets.ts';

/**
 * Wires up the default PulseOptimus Master-Worker Trading Agent with:
 * - Multi-source priority data pipeline (Yahoo Finance, Upstox v2, NSE Public, Black-Scholes Calibrated Fallback)
 * - NiftyPulse V2 5-Gate evaluation pipeline
 * - 3 default Worker Agents: NIFTY 50, BANK NIFTY, BSE SENSEX
 * - 3 pluggable Master Decision Strategies
 */
export function createPulseOptimusEngine(): MasterTradingAgent {
  const dataSources = new DataSourceRegistry();
  dataSources.spotAndBars
    .register(new YahooFinanceSpotSource())
    .register(new CalibratedFallbackSpotSource());
  dataSources.optionChains
    .register(new UpstoxOptionChainSource())
    .register(new NsePublicOptionChainSource())
    .register(new BlackScholesCalibratedChainSource());
  dataSources.macroFlows.register(new NseFiiDiiMacroSource());

  const gates = new GateRegistry();
  for (const gate of createDefaultFiveGates()) {
    gates.register(gate);
  }

  const strategies = new MasterStrategyRegistry();
  const defaultStrategies = createDefaultMasterStrategies();
  defaultStrategies.forEach((s, idx) => {
    if (idx === 0) strategies.registerDefault(s);
    else strategies.register(s);
  });

  const workers = new WorkerRegistry();
  const master = new MasterTradingAgent({
    dataSources,
    gates,
    workers,
    strategies,
  });

  for (const market of DEFAULT_MARKETS) {
    master.registerMarket(market);
  }

  return master;
}

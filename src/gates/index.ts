import type { IGate } from '../core/types.ts';
import { DirectionBreadthGate } from './directionBreadthGate.ts';
import { ExecutionRiskGate } from './executionRiskGate.ts';
import { OpenInterestWallsGate } from './oiWallsGate.ts';
import { OptionPricingEdgeGate } from './optionPricingGate.ts';
import { RegimeSpeedGate } from './regimeSpeedGate.ts';

export {
  RegimeSpeedGate,
  DirectionBreadthGate,
  OpenInterestWallsGate,
  OptionPricingEdgeGate,
  ExecutionRiskGate,
};

/**
 * Returns the canonical NiftyPulse V2 5-Gate evaluation suite.
 * New custom gates can be inserted anywhere by picking an `order` (e.g., 25, 45, 60)
 * and registering with `engine.registries.gates.register(customGate)`.
 */
export function createDefaultFiveGates(): IGate[] {
  return [
    new RegimeSpeedGate(),
    new DirectionBreadthGate(),
    new OpenInterestWallsGate(),
    new OptionPricingEdgeGate(),
    new ExecutionRiskGate(),
  ];
}

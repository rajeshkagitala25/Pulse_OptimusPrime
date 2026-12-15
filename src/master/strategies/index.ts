import type { IMasterDecisionStrategy } from '../../core/types.ts';
import { BestConvictionSingleStrategy } from './bestConvictionSingle.ts';
import { ConsensusWeightedStrategy } from './consensusWeighted.ts';
import { ConservativeUnanimousStrategy } from './conservativeUnanimous.ts';

export {
  ConsensusWeightedStrategy,
  BestConvictionSingleStrategy,
  ConservativeUnanimousStrategy,
};

export function createDefaultMasterStrategies(): IMasterDecisionStrategy[] {
  return [
    new ConsensusWeightedStrategy(),
    new BestConvictionSingleStrategy(),
    new ConservativeUnanimousStrategy(),
  ];
}

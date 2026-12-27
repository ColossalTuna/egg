// The artifact lists behind the artifact pickers of the artifact explorer and the ascension planner.

import { allPossibleTiers, ei, useSearch, type AfxTier } from '../index';

export function cmpArtifactTiers(a1: AfxTier, a2: AfxTier): number {
  return Math.sign(a1.family.sort_key - a2.family.sort_key || a1.tier_number - a2.tier_number);
}

// Sorted on a copy, because `allPossibleTiers` belongs to lib and other modules read it.
export const artifacts = [...allPossibleTiers].sort(cmpArtifactTiers).map(artifact => ({
  ...artifact,
  display: `${artifact.name} (T${artifact.tier_number})`,
}));

// Tiers that exist at legendary rarity, the only ones the target picker offers.
export const legendaryArtifacts = artifacts.filter(
  artifact => artifact.effects?.some(rarity => rarity.afx_rarity === ei.ArtifactSpec.Rarity.LEGENDARY) ?? false
);

export const artifactIdToArtifact = new Map(artifacts.map(artifact => [artifact.id, artifact]));

const { search: searchArtifacts } = useSearch(artifacts, 'id', ['display']);
const { search: searchLegendaryArtifacts } = useSearch(legendaryArtifacts, 'id', ['display']);
export { searchArtifacts, searchLegendaryArtifacts };

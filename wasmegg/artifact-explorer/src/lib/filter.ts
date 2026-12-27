import { useSearch } from 'lib';
import { artifacts, artifactIdToArtifact, searchArtifacts } from 'lib/mission-optimizer/artifact-catalog';
import { missions } from 'lib/mission-optimizer/missions';
import { parseTankIds } from './tank-ids';
export { missions, artifacts, artifactIdToArtifact };

export const artifactIds = artifacts.map(artifact => artifact.id);

// The ids in a `/tank/:ids` link that name a real artifact. Links can be edited by hand, and
// `getArtifactTierPropsFromId` throws on an unknown id.
export function parseKnownTankIds(param: string | undefined | null): string[] {
  return parseTankIds(param).filter(id => artifactIdToArtifact.has(id));
}
export const missionIds = missions.map(mission => mission.missionTypeId);
export const missionIdToMission = new Map(missions.map(mission => [mission.missionTypeId, mission]));

const { search: searchMissions } = useSearch(missions, 'missionTypeId', ['name']);
export { searchArtifacts, searchMissions };

// The optimizer's artifact ids in the `/tank/:tankPlannerArtifactId/` route param, comma-separated. This format is
// fixed: shared and bookmarked links use it.

export function parseTankIds(param: string | undefined | null): string[] {
  if (!param) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const raw of param.split(',')) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function serializeTankIds(ids: string[]): string {
  return ids.join(',');
}

import type { CenterFileResolveResponse } from './types.ts';

export const CENTER_FILE_RESOLVE_BATCH_LIMIT = 32;

export function uniqueCenterFileIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

export async function resolveCenterFileBatches(
  uniqueIds: readonly string[],
  resolveBatch: (ids: string[]) => Promise<CenterFileResolveResponse>,
): Promise<CenterFileResolveResponse> {
  const result: CenterFileResolveResponse = { libraryId: '', items: [] };
  for (let offset = 0; offset < uniqueIds.length; offset += CENTER_FILE_RESOLVE_BATCH_LIMIT) {
    const batch = uniqueIds.slice(offset, offset + CENTER_FILE_RESOLVE_BATCH_LIMIT);
    const res = await resolveBatch(batch);
    if (!result.libraryId && res.libraryId) result.libraryId = res.libraryId;
    if (Array.isArray(res.items)) result.items.push(...res.items);
  }
  return result;
}

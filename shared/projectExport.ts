import type { CollagePage } from './types';

/** Photo ids placed in any frame on any page — the used-only bundle set. */
export function usedPhotoIds(pages: CollagePage[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const pg of pages ?? []) {
    for (const fr of pg.document?.frames ?? []) {
      if (fr.image?.photoId) ids.add(fr.image.photoId);
    }
  }
  return ids;
}

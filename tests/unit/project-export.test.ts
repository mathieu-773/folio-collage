import { describe, expect, it } from 'vitest';
import { usedPhotoIds } from '@shared/projectExport';

const page = (frames: Array<string | null>) => ({
  id: 'p', name: 'p',
  document: { frames: frames.map((photoId) => ({ image: photoId ? { photoId } : null })) },
}) as never;

describe('used-only bundle photo set', () => {
  it('collects placed photos across pages, deduped, ignores empty frames', () => {
    expect([...usedPhotoIds([page(['a', 'b', null]), page(['b', 'c'])])].sort())
      .toEqual(['a', 'b', 'c']);
  });
  it('empty project -> empty set', () => {
    expect(usedPhotoIds([]).size).toBe(0);
    expect(usedPhotoIds(undefined).size).toBe(0);
  });
});

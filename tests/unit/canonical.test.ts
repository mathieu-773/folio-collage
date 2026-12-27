import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../shared/canonical';

describe('canonicalJson', () => {
  it('ignores object key insertion order recursively', () => {
    const a = {
      title: 'T',
      photos: [{ id: 'p1', rating: 3, nested: { b: 2, a: 1 } }],
    };
    const b = {
      photos: [{ nested: { a: 1, b: 2 }, rating: 3, id: 'p1' }],
      title: 'T',
    };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('preserves array order, omits undefined props, and handles nulls', () => {
    expect(canonicalJson([{ b: 1, a: 2 }, { a: 3 }]))
      .toBe(canonicalJson([{ a: 2, b: 1 }, { a: 3 }]));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ a: null, b: undefined })).toBe('{"a":null}');
  });
});

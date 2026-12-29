import { describe, expect, it } from 'vitest';
import { ThumbCache } from './thumbs';

describe('ThumbCache', () => {
  it('asks about a row without a thumbnail once', () => {
    const c = new ThumbCache();
    c.fill([{ id: 'a', thumb: 'A' }]);
    expect(c.missing([{ id: 'a' }, { id: 'b' }, { id: 'c' }])).toEqual(['b', 'c']);
    expect(c.missing([{ id: 'b' }, { id: 'c' }, { id: 'd' }])).toEqual(['d']);
  });
  it('fills from a thumbs answer', () => {
    const c = new ThumbCache();
    c.missing([{ id: 'b' }]);
    c.learn({ b: 'B', c: '' });
    expect(c.fill([{ id: 'b' }, { id: 'c' }])).toEqual([{ id: 'b', thumb: 'B' }, { id: 'c' }]);
  });
});

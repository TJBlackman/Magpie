import { describe, expect, it } from 'vitest';
import { pickThumbs, withoutThumb } from './thumbs';

describe('withoutThumb', () => {
  it('drops the thumbnail and leaves the rest', () => {
    const row = { id: 'a', bytes: 5, thumb: 'data:image/jpeg;base64,xx' };
    const out = withoutThumb(row);
    expect(out).toEqual({ id: 'a', bytes: 5 });
    expect('thumb' in out).toBe(false);
    expect(row.thumb).toBe('data:image/jpeg;base64,xx');
  });
});

describe('pickThumbs', () => {
  const rows = [
    { id: 'a', thumb: 'A' },
    { id: 'b' },
    { id: 'c', thumb: 'C' },
  ];
  it('answers only the ids asked for that have one', () => {
    expect(pickThumbs(rows, ['a', 'b', 'zzz'])).toEqual({ a: 'A' });
  });
});

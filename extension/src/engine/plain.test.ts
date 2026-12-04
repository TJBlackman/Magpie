import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { box, boxes, mergeSink, passthroughSink, tsSink, type Box } from './mux';
import { fragmentsWithin, SampleIndex } from './plain';

const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u32 = (...words: number[]) => {
  const out = new Uint8Array(words.length * 4);
  words.forEach((w, i) => view(out).setUint32(i * 4, w >>> 0));
  return out;
};
const u64 = (n: number) => {
  const out = new Uint8Array(8);
  view(out).setBigUint64(0, BigInt(n));
  return out;
};
const text = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
};
const full = (type: string, version: number, flags: number, ...payload: Uint8Array[]) => box(type, u32((version << 24) | flags), ...payload);
const fourcc = (d: Uint8Array, at: number) => String.fromCharCode(d[at]!, d[at + 1]!, d[at + 2]!, d[at + 3]!);

/** The first box at `path` ('moov/trak/mdia') under the range given. */
function find(d: Uint8Array, start: number, end: number, path: string): Box | undefined {
  const [head, ...rest] = path.split('/');
  for (const b of boxes(d, start, end, head)) return rest.length ? find(d, b.body, b.end, rest.join('/')) : b;
  return undefined;
}

interface TrackSpec {
  id: number;
  handler: 'vide' | 'soun';
  timescale: number;
  /** trex defaults: duration, size, flags. */
  trex?: [number, number, number];
  /** elst rows: segment duration in the movie timescale, media time. */
  elst?: [number, number][];
}

const FTYP = box('ftyp', text('iso6'), u32(1), text('iso6'), text('cmfc'), text('avc1'), text('hlsf'));

/** An init segment: ftyp, then a moov with empty sample tables and an mvex. */
function initSegment(tracks: TrackSpec[], movie = 1000, withMvex = true): Uint8Array {
  const traks = tracks.map((t) =>
    box(
      'trak',
      full('tkhd', 0, 3, u32(0, 0, t.id, 0, 0), new Uint8Array(60)),
      ...(t.elst ? [box('edts', full('elst', 0, 0, u32(t.elst.length), ...t.elst.map(([d, m]) => u32(d, m, 0x10000))))] : []),
      box(
        'mdia',
        full('mdhd', 0, 0, u32(0, 0, t.timescale, 0, 0x55c40000)),
        full('hdlr', 0, 0, u32(0), text(t.handler), new Uint8Array(12), text('h\0')),
        box('minf', box('stbl', full('stsd', 0, 0, u32(1), box(t.handler === 'vide' ? 'avc1' : 'mp4a', new Uint8Array(20))), full('stts', 0, 0, u32(0)), full('stsc', 0, 0, u32(0)), full('stsz', 0, 0, u32(0, 0)), full('stco', 0, 0, u32(0)))),
      ),
    ),
  );
  const mvex = box('mvex', ...tracks.map((t) => full('trex', 0, 0, u32(t.id, 1, ...(t.trex ?? [0, 0, 0])))));
  return cat(FTYP, box('moov', full('mvhd', 0, 0, u32(0, 0, movie, 0), new Uint8Array(80)), ...traks, ...(withMvex ? [mvex] : [])));
}

/** duration, bytes, flags, composition offset. A field left out is not written per sample. */
interface SampleSpec {
  d?: number;
  bytes: Uint8Array;
  f?: number;
  c?: number;
}

interface TrafSpec {
  id: number;
  /** tfdt; left out when undefined. */
  time?: number;
  samples: SampleSpec[];
  /** tfhd defaults for duration and flags. */
  duration?: number;
  flags?: number;
  firstFlags?: number;
  /** trun version, 1 for signed composition offsets. */
  version?: number;
  /**
   * How the traf says where its bytes are: counted from the moof (the default), from an explicit
   * base_data_offset, or 'follow' with no offset at all, right after the traf before.
   */
  base?: 'moof' | 'explicit' | 'follow';
}

const NON_SYNC = 0x10000;
const KEY = 0x02000000;
const DEPENDS = 0x01000000;

/** A moof and its mdat for a file position `at`. Each traf's samples lie in the mdat in the order given. */
function fragment(at: number, sequence: number, trafs: TrafSpec[]): Uint8Array {
  const build = (moofSize: number) => {
    let inMdat = 0;
    return box(
      'moof',
      full('mfhd', 0, 0, u32(sequence)),
      ...trafs.map((t) => {
        const base = t.base ?? 'moof';
        let tf = base === 'moof' ? 0x20000 : base === 'explicit' ? 0x1 : 0;
        const fields: Uint8Array[] = [];
        if (base === 'explicit') fields.push(u64(at));
        if (t.duration !== undefined) (tf |= 0x8), fields.push(u32(t.duration));
        if (t.flags !== undefined) (tf |= 0x20), fields.push(u32(t.flags));
        const has = (k: 'd' | 'f' | 'c') => t.samples.some((s) => s[k] !== undefined);
        let tr = 0x200 | (base === 'follow' ? 0 : 0x1);
        if (t.firstFlags !== undefined) tr |= 0x4;
        if (has('d')) tr |= 0x100;
        if (has('f')) tr |= 0x400;
        if (has('c')) tr |= 0x800;
        const rows = t.samples.map((s) => u32(...(has('d') ? [s.d ?? 0] : []), s.bytes.byteLength, ...(has('f') ? [s.f ?? 0] : []), ...(has('c') ? [s.c ?? 0] : [])));
        const head = [u32(t.samples.length), ...(base === 'follow' ? [] : [u32(moofSize + 8 + inMdat)]), ...(t.firstFlags !== undefined ? [u32(t.firstFlags)] : [])];
        inMdat += t.samples.reduce((n, s) => n + s.bytes.byteLength, 0);
        return box('traf', full('tfhd', 0, tf, u32(t.id), ...fields), ...(t.time !== undefined ? [full('tfdt', 1, 0, u64(t.time))] : []), full('trun', t.version ?? 0, tr, ...head, ...rows));
      }),
    );
  };
  const moof = build(build(0).byteLength);
  return cat(moof, box('mdat', ...trafs.flatMap((t) => t.samples.map((s) => s.bytes))));
}

/** `n` samples of `size` bytes each, every byte of sample k holding `tag + k`. */
const filled = (n: number, size: number, tag: number, extra: Partial<SampleSpec> = {}): SampleSpec[] =>
  Array.from({ length: n }, (_, k) => ({ bytes: new Uint8Array(size).fill(tag + k), ...extra }));

/** Finish `bytes` the way OutputFile does. Null when the index refuses, with the reason. */
function finish(bytes: Uint8Array, chunk = bytes.byteLength): { file: Uint8Array | null; refused: string | null } {
  const index = new SampleIndex();
  for (let at = 0; at < bytes.byteLength; at += chunk) index.watch(bytes.subarray(at, Math.min(bytes.byteLength, at + chunk)));
  const plain = index.plain();
  if (!plain) return { file: null, refused: index.refused };
  const file = cat(bytes, plain.moov);
  file.set(plain.head);
  return { file, refused: null };
}

interface ReadSample {
  dts: number;
  cts: number;
  size: number;
  offset: number;
  sync: boolean;
  desc: number;
}

interface ReadTrack {
  id: number;
  handler: string;
  timescale: number;
  mdhd: number;
  tkhd: number;
  elst: [number, number][] | null;
  tables: string[];
  cttsVersion: number | null;
  samples: ReadSample[];
}

/** Every track of a plain MP4 with its samples, worked out from the sample tables alone. */
function readPlain(file: Uint8Array): { top: string[]; movie: { timescale: number; duration: number }; tracks: ReadTrack[] } {
  const dv = view(file);
  const top = [...boxes(file, 0, file.byteLength)];
  const moov = top.find((b) => b.type === 'moov')!;
  const mvhd = find(file, moov.body, moov.end, 'mvhd')!;
  const wide = (b: Box) => file[b.body] === 1;
  const duration = (b: Box, between: number) => (wide(b) ? Number(dv.getBigUint64(b.body + 20 + between)) : dv.getUint32(b.body + 12 + between));
  const tracks: ReadTrack[] = [];
  for (const trak of boxes(file, moov.body, moov.end, 'trak')) {
    const tkhd = find(file, trak.body, trak.end, 'tkhd')!;
    const mdhd = find(file, trak.body, trak.end, 'mdia/mdhd')!;
    const hdlr = find(file, trak.body, trak.end, 'mdia/hdlr')!;
    const stbl = find(file, trak.body, trak.end, 'mdia/minf/stbl')!;
    const elst = find(file, trak.body, trak.end, 'edts/elst');
    const rows = (type: string, width: number, lead = 1): { version: number; at: (i: number) => number; count: number } | null => {
      const b = find(file, stbl.body, stbl.end, type);
      if (!b) return null;
      const count = dv.getUint32(b.body + 4 * lead);
      expect(b.end - b.body).toBe(4 + 4 * lead + count * width);
      return { version: file[b.body]!, count, at: (i) => b.body + 4 + 4 * lead + i * width };
    };
    const stts = rows('stts', 8)!;
    const ctts = rows('ctts', 8);
    const stss = rows('stss', 4);
    const stsc = rows('stsc', 12)!;
    const stsz = rows('stsz', 4, 2)!;
    const stco = rows('stco', 4);
    const co64 = rows('co64', 8);
    const durations: number[] = [];
    for (let i = 0; i < stts.count; i++) for (let k = dv.getUint32(stts.at(i)); k > 0; k--) durations.push(dv.getUint32(stts.at(i) + 4));
    const offsets: number[] = [];
    if (ctts) for (let i = 0; i < ctts.count; i++) for (let k = dv.getUint32(ctts.at(i)); k > 0; k--) offsets.push(ctts.version ? dv.getInt32(ctts.at(i) + 4) : dv.getUint32(ctts.at(i) + 4));
    const syncs = stss ? new Set(Array.from({ length: stss.count }, (_, i) => dv.getUint32(stss.at(i)))) : null;
    const chunks = stco ? Array.from({ length: stco.count }, (_, i) => dv.getUint32(stco.at(i))) : Array.from({ length: co64!.count }, (_, i) => Number(dv.getBigUint64(co64!.at(i))));
    const samples: ReadSample[] = [];
    let dts = 0;
    for (let c = 0, run = 0; c < chunks.length; c++) {
      while (run + 1 < stsc.count && dv.getUint32(stsc.at(run + 1)) <= c + 1) run++;
      let offset = chunks[c]!;
      for (let k = dv.getUint32(stsc.at(run) + 4); k > 0; k--) {
        const n = samples.length;
        const size = dv.getUint32(stsz.at(n));
        samples.push({ dts, cts: dts + (offsets[n] ?? 0), size, offset, sync: syncs ? syncs.has(n + 1) : true, desc: dv.getUint32(stsc.at(run) + 8) });
        dts += durations[n]!;
        offset += size;
      }
    }
    expect(durations).toHaveLength(samples.length);
    expect(dv.getUint32(stsz.at(0) - 4)).toBe(samples.length);
    if (ctts) expect(offsets).toHaveLength(samples.length);
    tracks.push({
      id: dv.getUint32(tkhd.body + (wide(tkhd) ? 20 : 12)),
      handler: fourcc(file, hdlr.body + 8),
      timescale: dv.getUint32(mdhd.body + (wide(mdhd) ? 20 : 12)),
      mdhd: duration(mdhd, 4),
      tkhd: duration(tkhd, 8),
      elst: elst ? Array.from({ length: dv.getUint32(elst.body + 4) }, (_, i): [number, number] => [dv.getUint32(elst.body + 8 + i * 12), dv.getInt32(elst.body + 12 + i * 12)]) : null,
      tables: [...boxes(file, stbl.body, stbl.end)].map((b) => b.type),
      cttsVersion: ctts ? ctts.version : null,
      samples,
    });
  }
  return { top: top.map((b) => b.type), movie: { timescale: dv.getUint32(mvhd.body + (wide(mvhd) ? 20 : 12)), duration: duration(mvhd, 4) }, tracks };
}

/** The first byte of each sample of a track, read where the tables say it is. */
const firstBytes = (file: Uint8Array, track: ReadTrack) => track.samples.map((s) => file[s.offset]);

interface FragmentSample {
  track: number;
  dts: number;
  cts: number;
  size: number;
  offset: number;
  sync: boolean;
}

/** Every sample of a fragmented MP4, from its moofs: the reading plain() has to match. */
function readFragments(file: Uint8Array): Map<number, FragmentSample[]> {
  const dv = view(file);
  const out = new Map<number, FragmentSample[]>();
  const defaults = new Map<number, [number, number, number]>();
  const moov = find(file, 0, file.byteLength, 'moov')!;
  for (const trex of boxes(file, find(file, moov.body, moov.end, 'mvex')!.body, moov.end, 'trex')) defaults.set(dv.getUint32(trex.body + 4), [dv.getUint32(trex.body + 12), dv.getUint32(trex.body + 16), dv.getUint32(trex.body + 20)]);
  const next = new Map<number, number>();
  for (const moof of boxes(file, 0, file.byteLength, 'moof')) {
    for (const traf of boxes(file, moof.body, moof.end, 'traf')) {
      const tfhd = find(file, traf.body, traf.end, 'tfhd')!;
      const tf = dv.getUint32(tfhd.body) & 0xffffff;
      const id = dv.getUint32(tfhd.body + 4);
      let p = tfhd.body + 8;
      let base = moof.start;
      if (tf & 0x1) (base = Number(dv.getBigUint64(p))), (p += 8);
      if (tf & 0x2) p += 4;
      let [duration, size, flags] = defaults.get(id) ?? [0, 0, 0];
      if (tf & 0x8) (duration = dv.getUint32(p)), (p += 4);
      if (tf & 0x10) (size = dv.getUint32(p)), (p += 4);
      if (tf & 0x20) (flags = dv.getUint32(p)), (p += 4);
      const tfdt = find(file, traf.body, traf.end, 'tfdt');
      let dts = tfdt ? (file[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4)) : (next.get(id) ?? 0);
      for (const trun of boxes(file, traf.body, traf.end, 'trun')) {
        const tr = dv.getUint32(trun.body) & 0xffffff;
        const count = dv.getUint32(trun.body + 4);
        let q = trun.body + 8;
        let offset = base;
        if (tr & 0x1) (offset = base + dv.getInt32(q)), (q += 4);
        let firstFlags: number | null = null;
        if (tr & 0x4) (firstFlags = dv.getUint32(q)), (q += 4);
        for (let i = 0; i < count; i++) {
          let d = duration;
          let s = size;
          let f = i === 0 && firstFlags !== null ? firstFlags : flags;
          let c = 0;
          if (tr & 0x100) (d = dv.getUint32(q)), (q += 4);
          if (tr & 0x200) (s = dv.getUint32(q)), (q += 4);
          if (tr & 0x400) (f = dv.getUint32(q)), (q += 4);
          if (tr & 0x800) (c = file[trun.body] ? dv.getInt32(q) : dv.getUint32(q)), (q += 4);
          const list = out.get(id) ?? [];
          out.set(id, list);
          list.push({ track: id, dts, cts: dts + c, size: s, offset, sync: !(f & NON_SYNC) && ((f >>> 24) & 3) !== 1 });
          dts += d;
          offset += s;
        }
      }
      next.set(id, dts);
    }
  }
  return out;
}

const VIDEO: TrackSpec = { id: 1, handler: 'vide', timescale: 90000 };
const AUDIO: TrackSpec = { id: 2, handler: 'soun', timescale: 48000 };

describe('SampleIndex', () => {
  /** Two fragments a track, the video's and the audio's in moofs of their own, as a merged recording has them. */
  function recording(): Uint8Array {
    const init = initSegment([VIDEO, AUDIO]);
    const parts: Uint8Array[] = [init];
    const at = () => parts.reduce((n, p) => n + p.byteLength, 0);
    const video = (time: number, tag: number) => fragment(at(), 0, [{ id: 1, time, duration: 3000, flags: NON_SYNC | DEPENDS, firstFlags: KEY, samples: filled(3, 100, tag) }]);
    const audio = (time: number, tag: number) => fragment(at(), 0, [{ id: 2, time, duration: 1024, samples: filled(4, 10, tag) }]);
    // styp and prft before each fragment, as a CMAF packager writes them.
    for (const [v, a] of [
      [0, 1920],
      [9000, 1920 + 4096],
    ] as const) {
      parts.push(box('styp', text('msdh'), u32(0)), box('prft', new Uint8Array(24)), video(v, 10 + v / 3000));
      parts.push(box('styp', text('msdh'), u32(0)), audio(a, a === 1920 ? 100 : 104));
    }
    return cat(...parts);
  }

  it('turns a recording into ftyp, free space, one mdat and a moov whose tables find every sample', () => {
    const bytes = recording();
    const { file } = finish(bytes);
    expect(file).not.toBeNull();
    const read = readPlain(file!);
    expect(read.top).toEqual(['ftyp', 'free', 'mdat', 'moov']);
    // Nothing between the first fragment and the moov has moved or changed.
    const initLength = initSegment([VIDEO, AUDIO]).byteLength;
    expect(file!.subarray(initLength, bytes.byteLength)).toEqual(bytes.subarray(initLength));
    const [mdat, moov] = [...boxes(file!, 0, file!.byteLength)].slice(2) as [Box, Box];
    expect(mdat.body).toBe(initLength);
    expect(mdat.end).toBe(bytes.byteLength);
    expect(moov.start).toBe(bytes.byteLength);
    expect(find(file!, moov.body, moov.end, 'mvex')).toBeUndefined();

    const [video, audio] = read.tracks as [ReadTrack, ReadTrack];
    expect(video.handler).toBe('vide');
    expect(video.samples.map((s) => s.dts)).toEqual([0, 3000, 6000, 9000, 12000, 15000]);
    expect(video.samples.map((s) => s.sync)).toEqual([true, false, false, true, false, false]);
    expect(video.samples.map((s) => s.size)).toEqual([100, 100, 100, 100, 100, 100]);
    expect(firstBytes(file!, video)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(video.tables).toEqual(['stsd', 'stts', 'stss', 'stsc', 'stsz', 'stco']);
    expect(video.mdhd).toBe(18000);
    expect(video.elst).toBeNull();

    expect(audio.handler).toBe('soun');
    expect(audio.samples.map((s) => s.dts)).toEqual([0, 1024, 2048, 3072, 4096, 5120, 6144, 7168]);
    expect(firstBytes(file!, audio)).toEqual([100, 101, 102, 103, 104, 105, 106, 107]);
    // Every audio sample is a place to start, so there is no stss.
    expect(audio.tables).toEqual(['stsd', 'stts', 'stsc', 'stsz', 'stco']);
    expect(audio.mdhd).toBe(8192);
    // The audio's first fragment starts 40 ms after the video's: an empty edit that long, in the movie timescale.
    expect(audio.elst).toEqual([
      [40, -1],
      [171, 0],
    ]);
    expect(audio.tkhd).toBe(211);
    expect(video.tkhd).toBe(200);
    expect(read.movie).toEqual({ timescale: 1000, duration: 211 });
  });

  it('keeps the length of the ftyp and names only brands a plain MP4 has', () => {
    const { file } = finish(recording());
    const ftyp = find(file!, 0, file!.byteLength, 'ftyp')!;
    expect(ftyp.end).toBe(FTYP.byteLength);
    expect(fourcc(file!, ftyp.body)).toBe('isom');
    expect([0, 4, 8, 12].map((i) => fourcc(file!, ftyp.body + 8 + i))).toEqual(['iso6', 'isom', 'avc1', 'isom']);
  });

  it('reads the same file whatever the size of the writes', () => {
    const bytes = recording();
    const whole = finish(bytes).file!;
    for (const chunk of [1, 7, 13, 64, 1000]) expect(finish(bytes, chunk).file).toEqual(whole);
  });

  it('lengthens the last sample before a gap, and shortens it where two fragments overlap', () => {
    const init = initSegment([VIDEO]);
    const a = fragment(init.byteLength, 1, [{ id: 1, time: 0, duration: 3000, samples: filled(2, 8, 1) }]);
    // 4500 ticks are missing before the second fragment; the third starts 1000 ticks before the second ends.
    const b = fragment(init.byteLength + a.byteLength, 2, [{ id: 1, time: 10500, duration: 3000, samples: filled(2, 8, 3) }]);
    const c = fragment(init.byteLength + a.byteLength + b.byteLength, 3, [{ id: 1, time: 15500, duration: 3000, samples: filled(2, 8, 5) }]);
    const [track] = readPlain(finish(cat(init, a, b, c)).file!).tracks as [ReadTrack];
    expect(track.samples.map((s) => s.dts)).toEqual([0, 3000, 10500, 13500, 15500, 18500]);
    expect(track.mdhd).toBe(21500);
  });

  it('carries an overlap longer than a sample forward, and takes it out of the next gap', () => {
    const init = initSegment([AUDIO]);
    const a = fragment(init.byteLength, 1, [{ id: 2, time: 0, duration: 1024, samples: filled(2, 8, 1) }]);
    // Starts 1500 ticks before the first ends: its last sample can give up 1023 of them.
    const b = fragment(init.byteLength + a.byteLength, 2, [{ id: 2, time: 548, duration: 1024, samples: filled(2, 8, 3) }]);
    // A gap of 4000 ticks by the fragments' clock, of which 477 are already used up.
    const c = fragment(init.byteLength + a.byteLength + b.byteLength, 3, [{ id: 2, time: 6596, duration: 1024, samples: filled(1, 8, 5) }]);
    const [track] = readPlain(finish(cat(init, a, b, c)).file!).tracks as [ReadTrack];
    expect(track.samples.map((s) => s.dts)).toEqual([0, 1024, 1025, 2049, 6596]);
  });

  it('takes sample flags from the trun, the first sample flags, the tfhd and the trex, in that order', () => {
    const init = initSegment([{ ...VIDEO, trex: [3000, 0, NON_SYNC] }]);
    const parts = [init];
    const at = () => parts.reduce((n, p) => n + p.byteLength, 0);
    // From the trex alone: nothing is a keyframe. Then the first sample flags mark one.
    parts.push(fragment(at(), 1, [{ id: 1, time: 0, firstFlags: KEY, samples: filled(2, 4, 1) }]));
    // The tfhd says all are keyframes; then a trun that flags each sample itself.
    parts.push(fragment(at(), 2, [{ id: 1, time: 6000, flags: 0, samples: filled(2, 4, 3) }]));
    parts.push(fragment(at(), 3, [{ id: 1, time: 12000, flags: 0, firstFlags: KEY, samples: filled(3, 4, 5).map((s, i) => ({ ...s, f: i === 1 ? KEY : DEPENDS })) }]));
    const [track] = readPlain(finish(cat(...parts)).file!).tracks as [ReadTrack];
    // DEPENDS without the non sync bit is still not a keyframe.
    expect(track.samples.map((s) => s.sync)).toEqual([true, false, true, true, false, true, false]);
    expect(track.samples.map((s) => s.dts)).toEqual([0, 3000, 6000, 9000, 12000, 15000, 18000]);
  });

  it('writes composition offsets, signed when a trun has negative ones, and none for a track without any', () => {
    const init = initSegment([VIDEO, AUDIO]);
    const a = fragment(init.byteLength, 1, [
      { id: 1, time: 0, duration: 3000, samples: filled(2, 4, 1) },
      { id: 2, time: 0, duration: 1024, samples: filled(2, 4, 9) },
    ]);
    const b = fragment(init.byteLength + a.byteLength, 2, [{ id: 1, time: 6000, duration: 3000, version: 1, samples: [3000, -3000, 0].map((c, k) => ({ bytes: new Uint8Array(4).fill(3 + k), c })) }]);
    const [video, audio] = readPlain(finish(cat(init, a, b)).file!).tracks as [ReadTrack, ReadTrack];
    expect(video.cttsVersion).toBe(1);
    expect(video.samples.map((s) => s.cts - s.dts)).toEqual([0, 0, 3000, -3000, 0]);
    expect(audio.cttsVersion).toBeNull();
  });

  it('finds the bytes of a traf by its moof, by an explicit base, and after the traf before it', () => {
    for (const base of ['moof', 'explicit', 'follow'] as const) {
      const init = initSegment([VIDEO, AUDIO]);
      const a = fragment(init.byteLength, 1, [
        { id: 1, time: 0, duration: 3000, samples: filled(2, 6, 1), base: base === 'follow' ? undefined : base },
        { id: 2, time: 0, duration: 1024, samples: filled(3, 5, 11), base },
      ]);
      const { file } = finish(cat(init, a));
      const [video, audio] = readPlain(file!).tracks as [ReadTrack, ReadTrack];
      expect(firstBytes(file!, video)).toEqual([1, 2]);
      expect(firstBytes(file!, audio)).toEqual([11, 12, 13]);
    }
  });

  it('keeps the edits of the init: an empty one adds to the start, and the media time stays', () => {
    const init = initSegment([{ ...VIDEO, elst: [[0, 3000]] }, { ...AUDIO, elst: [[25, -1], [0, 1024]] }]);
    const a = fragment(init.byteLength, 1, [
      { id: 1, time: 0, duration: 3000, samples: filled(4, 4, 1) },
      { id: 2, time: 480, duration: 1024, samples: filled(4, 4, 9) },
    ]);
    const [video, audio] = readPlain(finish(cat(init, a)).file!).tracks as [ReadTrack, ReadTrack];
    // 9000 of 12000 ticks play, from 3000 on.
    expect(video.elst).toEqual([[100, 3000]]);
    // 25 ms from the init and 10 ms from the fragment's own start; 3072 of 4096 samples play.
    expect(audio.elst).toEqual([
      [35, -1],
      [64, 1024],
    ]);
  });

  it('starts the earliest track at 0 when every fragment starts late', () => {
    const init = initSegment([VIDEO, AUDIO]);
    const a = fragment(init.byteLength, 1, [
      { id: 1, time: 900000, duration: 3000, samples: filled(2, 4, 1) },
      { id: 2, time: 480000 + 4800, duration: 1024, samples: filled(2, 4, 9) },
    ]);
    const [video, audio] = readPlain(finish(cat(init, a)).file!).tracks as [ReadTrack, ReadTrack];
    expect(video.elst).toBeNull();
    expect(audio.elst?.[0]).toEqual([100, -1]);
  });

  it('leaves out a track no fragment carried', () => {
    const init = initSegment([VIDEO, AUDIO]);
    const a = fragment(init.byteLength, 1, [{ id: 1, time: 0, duration: 3000, samples: filled(2, 4, 1) }]);
    const read = readPlain(finish(cat(init, a)).file!);
    expect(read.tracks.map((t) => t.handler)).toEqual(['vide']);
  });

  it('writes version 1 headers and 64 bit chunk offsets when the numbers need them', () => {
    // A movie timescale as fine as the track's, so the mvhd and the tkhd outgrow 32 bits with the mdhd.
    const init = initSegment([VIDEO], 90000);
    const index = new SampleIndex();
    index.watch(init);
    // Three samples of 2^31 ticks each, in a fragment that sits past 4 GiB: only the box headers pass through.
    const first = fragment(init.byteLength, 1, [{ id: 1, time: 0, duration: 0x80000000, samples: filled(3, 4, 1) }]);
    index.watch(first);
    const hole = 0x1_0000_0000;
    const header = new Uint8Array(16);
    view(header).setUint32(0, 1);
    header.set(text('free'), 4);
    view(header).setBigUint64(8, BigInt(hole));
    index.watch(header);
    for (let left = hole - 16; left > 0; left -= 1 << 24) index.watch(new Uint8Array(Math.min(left, 1 << 24)));
    const at = init.byteLength + first.byteLength + hole;
    index.watch(fragment(at, 2, [{ id: 1, time: 0x180000000, duration: 3000, samples: filled(1, 4, 9) }]));
    const plain = index.plain()!;
    const moov = plain.moov;
    const mdhd = find(moov, 0, moov.byteLength, 'moov/trak/mdia/mdhd')!;
    expect(moov[mdhd.body]).toBe(1);
    expect(Number(view(moov).getBigUint64(mdhd.body + 24))).toBe(0x180000000 + 3000);
    expect(view(moov).getUint32(mdhd.body + 20)).toBe(90000);
    const tkhd = find(moov, 0, moov.byteLength, 'moov/trak/tkhd')!;
    expect(moov[tkhd.body]).toBe(1);
    expect(view(moov).getUint32(tkhd.body + 20)).toBe(1);
    expect(Number(view(moov).getBigUint64(tkhd.body + 28))).toBe(0x180000000 + 3000);
    // What followed the duration in the version 0 box still follows it: the tkhd is 12 bytes longer, no more.
    expect(tkhd.end - tkhd.body).toBe(4 + 20 + 60 + 12);
    const mvhd = find(moov, 0, moov.byteLength, 'moov/mvhd')!;
    expect(moov[mvhd.body]).toBe(1);
    expect(view(moov).getUint32(mvhd.body + 20)).toBe(90000);
    expect(Number(view(moov).getBigUint64(mvhd.body + 24))).toBe(0x180000000 + 3000);
    const co64 = find(moov, 0, moov.byteLength, 'moov/trak/mdia/minf/stbl/co64')!;
    expect(Number(view(moov).getBigUint64(co64.body + 16))).toBeGreaterThan(hole);
    // The mdat header at the end of the head covers everything up to the moov.
    expect(Number(view(plain.head).getBigUint64(plain.head.byteLength - 8))).toBe(at + fragment(at, 2, [{ id: 1, time: 0, duration: 3000, samples: filled(1, 4, 9) }]).byteLength - (init.byteLength - 16));
  });

  describe('leaves the file as it is', () => {
    const init = initSegment([VIDEO]);
    const one = (at: number, time = 0) => fragment(at, 1, [{ id: 1, time, duration: 3000, firstFlags: KEY, flags: NON_SYNC, samples: filled(2, 4, 1) }]);

    it('when it is not an MP4', () => {
      const ts = new Uint8Array(376).fill(0xff);
      ts[0] = ts[188] = 0x47;
      expect(finish(ts)).toEqual({ file: null, refused: 'not an MP4' });
    });

    it('when it is a plain MP4 already, with no mvex', () => {
      expect(finish(cat(initSegment([VIDEO], 1000, false), box('mdat', new Uint8Array(8)))).refused).toMatch(/not fragmented/);
    });

    it('when it has no fragments', () => {
      expect(finish(init).file).toBeNull();
    });

    it('when a second init segment follows, as where a stream changes its tracks', () => {
      const a = one(init.byteLength);
      expect(finish(cat(init, a, init, one(init.byteLength * 2 + a.byteLength, 6000))).refused).toMatch(/second ftyp/);
      expect(finish(cat(init, a, init.subarray(FTYP.byteLength))).refused).toMatch(/second moov/);
    });

    it('when a moof points at bytes outside the mdat after it', () => {
      // Built for another place in the file, with an explicit base that is now wrong.
      const moved = fragment(4096, 1, [{ id: 1, time: 0, duration: 3000, samples: filled(2, 4, 1), base: 'explicit' }]);
      expect(finish(cat(init, moved)).refused).toMatch(/not in the mdat/);
    });

    it('when it ends in the middle of a box', () => {
      const a = one(init.byteLength);
      expect(finish(cat(init, a).subarray(0, init.byteLength + a.byteLength - 3)).file).toBeNull();
      expect(finish(cat(init, a).subarray(0, init.byteLength + 20)).file).toBeNull();
    });

    it('when a fragment names a track the moov does not have', () => {
      expect(finish(cat(init, fragment(init.byteLength, 1, [{ id: 7, time: 0, duration: 3000, samples: filled(1, 4, 1) }]))).refused).toMatch(/track the moov does not have/);
    });

    it('when no video sample is marked as a keyframe', () => {
      expect(finish(cat(init, fragment(init.byteLength, 1, [{ id: 1, time: 0, duration: 3000, flags: NON_SYNC, samples: filled(2, 4, 1) }]))).file).toBeNull();
    });
  });
});

describe('fragmentsWithin', () => {
  it('gives back the fragments of a finished file behind its ftyp and moov, and leaves a fragmented file alone', () => {
    const init = initSegment([VIDEO]);
    const a = fragment(init.byteLength, 1, [{ id: 1, time: 0, duration: 3000, samples: filled(2, 4, 1) }]);
    const bytes = cat(init, a);
    expect(fragmentsWithin(bytes)).toBe(bytes);
    const within = fragmentsWithin(finish(bytes).file!);
    expect([...boxes(within, 0, within.byteLength)].map((b) => b.type)).toEqual(['ftyp', 'moov', 'moof', 'mdat']);
    expect(within.subarray(within.byteLength - a.byteLength)).toEqual(a);
  });
});

const media = fileURLToPath(new URL('../../../testsite/public/media/', import.meta.url));
const fixture = (path: string) => new Uint8Array(readFileSync(join(media, path)));
const segments = (dir: string, pattern: RegExp) =>
  readdirSync(join(media, dir))
    .filter((f) => pattern.test(f))
    .sort()
    .map((f) => fixture(`${dir}/${f}`));

/** The leading empty edit of each track of an init segment, in the movie timescale. */
function emptyEdits(init: Uint8Array): Map<number, number> {
  const dv = view(init);
  const out = new Map<number, number>();
  const moov = find(init, 0, init.byteLength, 'moov')!;
  for (const trak of boxes(init, moov.body, moov.end, 'trak')) {
    const tkhd = find(init, trak.body, trak.end, 'tkhd')!;
    const elst = find(init, trak.body, trak.end, 'edts/elst');
    const empty = elst && init[elst.body] === 0 && dv.getUint32(elst.body + 4) > 0 && dv.getInt32(elst.body + 12) === -1 ? dv.getUint32(elst.body + 8) : 0;
    out.set(dv.getUint32(tkhd.body + (init[tkhd.body] === 1 ? 20 : 12)), empty);
  }
  return out;
}

/** The tables of the finished file must list the samples the fragments do: same count, times, sizes, places and keyframes. */
function expectSameSamples(fragmented: Uint8Array): void {
  const { file, refused } = finish(fragmented, 4099);
  expect(refused).toBeNull();
  const want = readFragments(fragmented);
  const read = readPlain(file!);
  expect(read.top).toEqual(['ftyp', 'free', 'mdat', 'moov']);
  expect(read.tracks.map((t) => t.id).sort()).toEqual([...want.keys()].sort());
  const earliest = Math.min(...read.tracks.map((t) => want.get(t.id)![0]!.dts / t.timescale));
  for (const track of read.tracks) {
    const samples = want.get(track.id)!;
    const first = samples[0]!.dts;
    expect(track.samples.length).toBe(samples.length);
    expect(track.samples.map((s) => [s.dts + first, s.cts + first, s.size, s.offset, s.sync])).toEqual(samples.map((s) => [s.dts, s.cts, s.size, s.offset, s.sync]));
    // Where the track starts against the earliest one, added to the empty edit its init had, in the movie timescale.
    const lead = emptyEdits(fragmented).get(track.id)! + Math.round((first / track.timescale - earliest) * read.movie.timescale);
    const empty = track.elst?.[0]?.[1] === -1 ? track.elst[0][0] : 0;
    expect(Math.abs(empty - lead)).toBeLessThanOrEqual(1);
    if (track.handler === 'vide') expect(track.samples[0]!.sync).toBe(true);
  }
}

describe.skipIf(!existsSync(join(media, 'hls-altaudio')) || !existsSync(join(media, 'hls-ts')) || !existsSync(join(media, 'hls-fmp4')))('SampleIndex on the fixture streams', () => {
  const collect = () => {
    const out: Uint8Array[] = [];
    return { out, write: async (c: Uint8Array) => void out.push(c.slice()) };
  };

  it('a merged pair, written by mergeSink', async () => {
    const { out, write } = collect();
    const video = segments('hls-altaudio/video', /^seg\d+\.m4s$/);
    const audio = segments('hls-altaudio/audio', /^seg\d+\.m4s$/);
    const sink = mergeSink(write, 20);
    await sink.setInits(fixture('hls-altaudio/video/init_1.mp4'), fixture('hls-altaudio/audio/init_0.mp4'));
    sink.anchor(Math.min(sink.startOf('video', video[0]!)!, sink.startOf('audio', audio[0]!)!));
    for (let i = 0; i < audio.length; i++) {
      if (video[i]) await sink.push('video', video[i]!);
      await sink.push('audio', audio[i]!);
    }
    const fragmented = cat(...out);
    expectSameSamples(fragmented);
    const read = readPlain(finish(fragmented).file!);
    expect(read.tracks.map((t) => [t.handler, t.samples.length])).toEqual([
      ['vide', 600],
      ['soun', 939],
    ]);
  });

  it('one fMP4 stream, written by passthroughSink', async () => {
    const { out, write } = collect();
    const dir = readdirSync(join(media, 'hls-fmp4', '720p'));
    const init = fixture(`hls-fmp4/720p/${dir.find((f) => /^init.*\.mp4$/.test(f))!}`);
    const sink = passthroughSink(write);
    for (const seg of segments('hls-fmp4/720p', /\.m4s$/)) await sink.push(seg, init);
    expectSameSamples(cat(...out));
  });

  it('MPEG-TS repackaged by mux.js, written by tsSink', async () => {
    const { out, write } = collect();
    const sink = tsSink(write, 20);
    for (const seg of segments('hls-ts', /^seg\d+\.ts$/)) await sink.push(seg, null);
    await sink.flush();
    const fragmented = cat(...out);
    expectSameSamples(fragmented);
    const read = readPlain(finish(fragmented).file!);
    expect(read.tracks.map((t) => t.handler).sort()).toEqual(['soun', 'vide']);
    expect(read.tracks.find((t) => t.handler === 'vide')!.samples).toHaveLength(600);
  });
});

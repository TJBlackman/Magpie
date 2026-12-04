import { box, boxes, type Box } from './mux';

/*
 * A recording is written as fragmented MP4: an init segment, then one moof and
 * mdat per fragment, each moof listing only its own samples. That form is safe
 * to append to for hours and plays wherever it stops, but a player has no
 * table of the whole file to seek by. VLC 3 reads a track's time (tfdt) only
 * from the first moof after a seek, so in a file whose video and audio have a
 * moof each, the track in the second moof keeps the time it had before the
 * seek and every one of its samples is dropped as late: the sound is gone
 * after a scrub, and the picture stutters while VLC waits for it.
 *
 * SampleIndex reads the moofs as they go by and keeps what a plain MP4 says
 * about every sample: size, duration, composition offset, whether it is a
 * keyframe, and where its bytes are. When the file is complete, plain() gives
 * a moov with those tables for the end of the file, and bytes for the start
 * that turn the init segment into free space and open one mdat over
 * everything between. The fragments stay where they are, as payload nothing
 * points at, and no sample moves.
 */

/** A moov or moof larger than this is not held to be read, and the file stays fragmented. */
const MAX_HELD = 64 * 1024 * 1024;

/** What turns a fragmented MP4 into a plain one once all of it is written. */
export interface PlainMp4 {
  /** Replaces the first bytes of the file, as many as it has. */
  head: Uint8Array;
  /** Goes after the last byte of the file. */
  moov: Uint8Array;
}

/** Numbers appended one at a time, in a typed array that doubles when full. */
class Grow {
  private items: Uint32Array | Float64Array;
  private readonly wide: boolean;
  length = 0;

  /** @param wide for numbers past 32 bits (file offsets) */
  constructor(wide = false) {
    this.wide = wide;
    this.items = wide ? new Float64Array(256) : new Uint32Array(256);
  }

  push(value: number): void {
    if (this.length === this.items.length) {
      const next = this.wide ? new Float64Array(this.length * 2) : new Uint32Array(this.length * 2);
      next.set(this.items);
      this.items = next;
    }
    this.items[this.length++] = value;
  }

  at(i: number): number {
    return this.items[i]!;
  }

  put(i: number, value: number): void {
    this.items[i] = value;
  }
}

/** Values in order, kept as runs of equal ones, which is how stts and ctts store them. */
class Runs {
  readonly counts = new Grow();
  readonly values = new Grow();

  push(value: number, count = 1): void {
    if (count <= 0) return;
    const last = this.counts.length - 1;
    if (last >= 0 && this.values.at(last) === value) this.counts.put(last, this.counts.at(last) + count);
    else {
      this.counts.push(count);
      this.values.push(value);
    }
  }

  last(): number {
    return this.values.at(this.values.length - 1);
  }

  /** Give the last value pushed another value. */
  setLast(value: number): void {
    const last = this.counts.length - 1;
    if (this.counts.at(last) === 1) this.values.put(last, value);
    else {
      this.counts.put(last, this.counts.at(last) - 1);
      this.counts.push(1);
      this.values.push(value);
    }
  }
}

interface Track {
  id: number;
  /** Where its trak starts in the init's moov. */
  trak: number;
  timescale: number;
  video: boolean;
  /** The trex defaults: sample description index, duration, size and flags. */
  desc: number;
  duration: number;
  size: number;
  flags: number;
  /** The init's leading empty edit, in the movie timescale, and the media time its first real edit plays from. */
  empty: number;
  mediaTime: number;
  samples: number;
  sizes: Grow;
  durations: Runs;
  /** Composition offsets, once a sample has one. Negative ones are kept as their 32 bit pattern. */
  offsets: Runs | null;
  negative: boolean;
  /** Numbers of the samples a decoder can start at, counted from 1. */
  syncs: Grow;
  allSync: boolean;
  /** One chunk per trun: where its bytes start in the file, its sample count and its sample description. */
  chunkOffsets: Grow;
  chunkSamples: Grow;
  chunkDescs: Grow;
  /** The first fragment's decode time, in the track's timescale. */
  first: number;
  /** The decode time the next sample has by the fragments' own count. */
  next: number;
  /** Sum of the durations as written here. */
  media: number;
  /** Ticks `media` runs ahead of the fragments' clock, after fragments that overlapped by more than a sample. */
  ahead: number;
}

/** Brands a plain MP4 may keep in its ftyp. The others name kinds of fragment (dash, cmfc, hlsf, msdh). */
const PLAIN_BRAND = /^(isom|iso[2-9]|mp4[12]|avc[1-4]|hvc1|hev1|av01|vp09|M4A |M4V )$/;

export class SampleIndex {
  /** Bytes seen so far, which is where the next one lands in the file. */
  private pos = 0;
  /** Bytes of the current box still to pass by unread (an mdat, or a box nothing here needs). */
  private skip = 0;
  /** A box header, kept until all 8 or 16 bytes of it have come. */
  private header = new Uint8Array(16);
  private headerLen = 0;
  /** A ftyp, moov or moof being collected whole. */
  private held: { type: string; start: number; data: Uint8Array; have: number } | null = null;
  /** Why the file is not one this can index. Set once, and nothing is read after. */
  private why: string | null = null;
  private ftyp: Uint8Array | null = null;
  private moov: Uint8Array | null = null;
  private tracks = new Map<number, Track>();
  /** Byte ranges the last moof points at, until the mdat that holds them has come. */
  private open: { start: number; end: number }[] = [];

  /** The reason the file stays fragmented, for tests and logs. Null while it can still become a plain MP4. */
  get refused(): string | null {
    return this.why;
  }

  /** Take note of the next bytes of the file. Every byte must pass through here, in order. */
  watch(chunk: Uint8Array): void {
    if (this.why) return;
    try {
      this.read(chunk);
    } catch (e) {
      // A box cut short, or a field where the box has no room for one.
      this.why = e instanceof Error ? e.message : String(e);
    }
  }

  private stop(why: string): void {
    this.why ??= why;
  }

  private read(chunk: Uint8Array): void {
    let at = 0;
    const n = chunk.byteLength;
    while (at < n && !this.why) {
      if (this.skip > 0) {
        const take = Math.min(this.skip, n - at);
        this.skip -= take;
        this.pos += take;
        at += take;
        continue;
      }
      if (this.held) {
        const h = this.held;
        const take = Math.min(h.data.byteLength - h.have, n - at);
        h.data.set(chunk.subarray(at, at + take), h.have);
        h.have += take;
        this.pos += take;
        at += take;
        if (h.have === h.data.byteLength) {
          this.held = null;
          this.box(h.type, h.start, h.data);
        }
        continue;
      }
      // A header is 8 bytes, or 16 when its size field says 1 and the real size follows the type.
      const dv = view(this.header);
      const want = this.headerLen >= 8 && dv.getUint32(0) === 1 ? 16 : 8;
      const take = Math.min(want - this.headerLen, n - at);
      this.header.set(chunk.subarray(at, at + take), this.headerLen);
      this.headerLen += take;
      this.pos += take;
      at += take;
      if (this.headerLen < 8) continue;
      let size = dv.getUint32(0);
      if (size === 1) {
        if (this.headerLen < 16) continue;
        size = Number(dv.getBigUint64(8));
      }
      const headerLen = this.headerLen;
      this.headerLen = 0;
      const type = fourcc(this.header, 4);
      const start = this.pos - headerLen;
      // Size 0 means "to the end of the file", which a file that is still growing cannot say.
      if (size < headerLen || !Number.isSafeInteger(size)) return this.stop(`a ${type} box without a size`);
      if (start === 0 && type !== 'ftyp') return this.stop('not an MP4');
      if (type === 'ftyp' || type === 'moov' || type === 'moof') {
        if (size > MAX_HELD) return this.stop(`a ${type} box of ${size} bytes`);
        const data = new Uint8Array(size);
        data.set(this.header.subarray(0, headerLen));
        if (size === headerLen) this.box(type, start, data);
        else this.held = { type, start, data, have: headerLen };
      } else {
        if (type === 'mdat') this.mdat(start + headerLen, start + size);
        this.skip = size - headerLen;
      }
    }
  }

  private box(type: string, start: number, data: Uint8Array): void {
    if (type === 'ftyp') {
      // A second ftyp is a second init segment: the stream changed its tracks, and one moov cannot describe both.
      if (start !== 0 || this.ftyp) return this.stop('a second ftyp');
      this.ftyp = data;
    } else if (type === 'moov') {
      if (this.moov) return this.stop('a second moov');
      if (!this.ftyp || start !== this.ftyp.byteLength) return this.stop('a moov that does not follow the ftyp');
      this.moov = data;
      this.learn(data);
    } else {
      if (!this.moov) return this.stop('a moof before the moov');
      if (this.open.length) return this.stop('a moof whose samples are not in the mdat after it');
      this.fragment(start, data);
    }
  }

  /** Every range the last moof named must lie in the mdat that follows it. */
  private mdat(body: number, end: number): void {
    for (const r of this.open) if (r.start < body || r.end > end) return this.stop('a moof whose samples are not in the mdat after it');
    this.open.length = 0;
  }

  /** The tracks of the init segment, with the defaults its mvex gives their samples. */
  private learn(moov: Uint8Array): void {
    const dv = view(moov);
    const self = first(moov, 0, moov.byteLength)!;
    const mvex = first(moov, self.body, self.end, 'mvex');
    if (!mvex) return this.stop('no mvex: the file is not fragmented');
    const defaults = new Map<number, { desc: number; duration: number; size: number; flags: number }>();
    for (const t of boxes(moov, mvex.body, mvex.end, 'trex')) {
      if (t.body + 24 > t.end) continue;
      defaults.set(dv.getUint32(t.body + 4), { desc: dv.getUint32(t.body + 8) || 1, duration: dv.getUint32(t.body + 12), size: dv.getUint32(t.body + 16), flags: dv.getUint32(t.body + 20) });
    }
    for (const trak of boxes(moov, self.body, self.end, 'trak')) {
      const tkhd = first(moov, trak.body, trak.end, 'tkhd');
      const mdia = first(moov, trak.body, trak.end, 'mdia');
      const mdhd = mdia && first(moov, mdia.body, mdia.end, 'mdhd');
      const hdlr = mdia && first(moov, mdia.body, mdia.end, 'hdlr');
      const minf = mdia && first(moov, mdia.body, mdia.end, 'minf');
      const stbl = minf && first(moov, minf.body, minf.end, 'stbl');
      if (!tkhd || !mdhd || !hdlr || !stbl || !first(moov, stbl.body, stbl.end, 'stsd')) return this.stop('a track without its headers');
      const id = dv.getUint32(tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12));
      const timescale = dv.getUint32(mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12));
      if (!timescale || this.tracks.has(id)) return this.stop('a track without a timescale or an id of its own');
      // Samples listed in the init make the file a plain MP4 already, or one with fragments after it.
      for (const name of ['stts', 'stco', 'co64', 'stsz']) {
        const b = first(moov, stbl.body, stbl.end, name);
        if (b && dv.getUint32(b.body + (name === 'stsz' ? 8 : 4)) !== 0) return this.stop('samples listed in the moov');
      }
      const d = defaults.get(id) ?? { desc: 1, duration: 0, size: 0, flags: 0 };
      this.tracks.set(id, {
        id,
        trak: trak.start,
        timescale,
        video: fourcc(moov, hdlr.body + 8) === 'vide',
        ...d,
        ...edits(moov, trak),
        samples: 0,
        sizes: new Grow(),
        durations: new Runs(),
        offsets: null,
        negative: false,
        syncs: new Grow(),
        allSync: true,
        chunkOffsets: new Grow(true),
        chunkSamples: new Grow(),
        chunkDescs: new Grow(),
        first: 0,
        next: 0,
        media: 0,
        ahead: 0,
      });
    }
    if (!this.tracks.size) this.stop('no tracks');
  }

  /** One moof, which starts at byte `start` of the file: its samples go into their tracks' tables. */
  private fragment(start: number, data: Uint8Array): void {
    const dv = view(data);
    const self = first(data, 0, data.byteLength)!;
    /** Where the previous traf's data ended: the base for a traf that names none (ISO 14496-12, 8.8.7). */
    let previousEnd: number | null = null;
    for (const traf of boxes(data, self.body, self.end, 'traf')) {
      const tfhd = first(data, traf.body, traf.end, 'tfhd');
      if (!tfhd) return this.stop('a traf without a tfhd');
      const flags = dv.getUint32(tfhd.body) & 0xffffff;
      const track = this.tracks.get(dv.getUint32(tfhd.body + 4));
      if (!track) return this.stop('a fragment of a track the moov does not have');
      let p = tfhd.body + 8;
      const field = (bit: number, fallback: number) => {
        if (!(flags & bit)) return fallback;
        p += 4;
        return dv.getUint32(p - 4);
      };
      let base: number = flags & 0x20000 || previousEnd === null ? start : previousEnd;
      if (flags & 0x1) {
        base = Number(dv.getBigUint64(p));
        p += 8;
      }
      const desc = field(0x2, track.desc);
      const duration = field(0x8, track.duration);
      const size = field(0x10, track.size);
      const sampleFlags = field(0x20, track.flags);

      const tfdt = first(data, traf.body, traf.end, 'tfdt');
      const time = !tfdt ? null : data[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4);
      let timed = false;

      /** Where the previous trun's data ended: a trun without an offset of its own carries on from there. */
      let end: number = base;
      for (const trun of boxes(data, traf.body, traf.end, 'trun')) {
        const tr = dv.getUint32(trun.body) & 0xffffff;
        const signed = data[trun.body] !== 0;
        const count = dv.getUint32(trun.body + 4);
        let q = trun.body + 8;
        const offset = tr & 0x1 ? base + dv.getInt32(q) : end;
        if (tr & 0x1) q += 4;
        const firstFlags = tr & 0x4 ? dv.getUint32(q) : null;
        if (tr & 0x4) q += 4;
        const row = (tr & 0x100 ? 4 : 0) + (tr & 0x200 ? 4 : 0) + (tr & 0x400 ? 4 : 0) + (tr & 0x800 ? 4 : 0);
        if (q + count * row > trun.end) return this.stop('a trun shorter than its sample count');
        if (count && !timed) {
          timed = true;
          if (!this.meet(track, time)) return;
        }
        let bytes = 0;
        for (let i = 0; i < count; i++) {
          const d = tr & 0x100 ? dv.getUint32(q) : duration;
          if (tr & 0x100) q += 4;
          const s = tr & 0x200 ? dv.getUint32(q) : size;
          if (tr & 0x200) q += 4;
          const f = tr & 0x400 ? dv.getUint32(q) : i === 0 && firstFlags !== null ? firstFlags : sampleFlags;
          if (tr & 0x400) q += 4;
          const c = !(tr & 0x800) ? 0 : signed ? dv.getInt32(q) : dv.getUint32(q);
          if (tr & 0x800) q += 4;
          add(track, d, s, f, c);
          bytes += s;
        }
        end = offset + bytes;
        if (!count) continue;
        if (!Number.isSafeInteger(offset) || offset < 0) return this.stop('a trun that points before the file');
        track.chunkOffsets.push(offset);
        track.chunkSamples.push(count);
        track.chunkDescs.push(desc);
        if (bytes) this.open.push({ start: offset, end });
      }
      previousEnd = end;
    }
  }

  /**
   * A fragment of `track` starts at decode time `time`. A plain MP4 has no
   * such times, only each sample's duration, so where the fragment does not
   * start at the end of the one before, the last sample before it takes up the
   * difference: longer over a gap, shorter where the two overlap.
   */
  private meet(track: Track, time: number | null): boolean {
    if (time !== null && !Number.isSafeInteger(time)) {
      this.stop('a decode time past 53 bits');
      return false;
    }
    if (track.samples === 0) {
      track.first = time ?? 0;
      track.next = track.first;
      return true;
    }
    if (time === null || time === track.next) return true;
    const last = track.durations.last();
    // The change that puts the next sample where the fragment says, and the part of it one sample can take.
    const want = time - track.next - track.ahead;
    const change = Math.max(want, 1 - last);
    if (last + change > 0xffffffff) {
      this.stop('a gap too long for one sample to cover');
      return false;
    }
    track.durations.setLast(last + change);
    track.media += change;
    track.ahead = change - want;
    track.next = time;
    return true;
  }

  /**
   * The moov and the first bytes of a plain MP4 that holds every sample seen,
   * or null when the file has to stay as it is: not a fragmented MP4, cut
   * short, or built in a way the tables here cannot describe.
   */
  plain(): PlainMp4 | null {
    if (this.why || !this.ftyp || !this.moov || this.skip > 0 || this.held || this.headerLen > 0 || this.open.length) return null;
    const tracks = [...this.tracks.values()].filter((t) => t.samples > 0);
    if (!tracks.length) return null;
    // A video with no keyframe marked cannot be sought in at all, and one with none unmarked has no flags to go by.
    if (tracks.some((t) => t.video && !t.allSync && t.syncs.length === 0)) return null;

    const init = this.moov;
    const self = first(init, 0, init.byteLength)!;
    const mvhd = first(init, self.body, self.end, 'mvhd');
    if (!mvhd) return null;
    const movie = view(init).getUint32(mvhd.body + (init[mvhd.body] === 1 ? 20 : 12));
    if (!movie) return null;

    // Tracks keep their offsets from each other, and the earliest starts the file.
    const earliest = Math.min(...tracks.map((t) => t.first / t.timescale));
    const byTrak = new Map<number, { track: Track; empty: number; played: number }>();
    for (const track of tracks) {
      const empty = track.empty + Math.round((track.first / track.timescale - earliest) * movie);
      const played = Math.round((Math.max(0, track.media - track.mediaTime) / track.timescale) * movie);
      byTrak.set(track.trak, { track, empty, played });
    }
    const length = Math.max(...[...byTrak.values()].map((t) => t.empty + t.played));

    const moov = rebuilt(init, self, (c) => {
      if (c.type === 'mvhd') return [timed(init, c, length)];
      if (c.type === 'mvex') return [];
      if (c.type !== 'trak') return null;
      const t = byTrak.get(c.start);
      // A track the init announced and no fragment carried.
      if (!t) return [];
      return [
        rebuilt(init, c, (k) => {
          if (k.type === 'edts') return [];
          if (k.type === 'tkhd') return [timed(init, k, t.empty + t.played), ...editList(t.empty, t.played, t.track.mediaTime)];
          if (k.type !== 'mdia') return null;
          return [
            rebuilt(init, k, (m) => {
              if (m.type === 'mdhd') return [timed(init, m, t.track.media)];
              if (m.type !== 'minf') return null;
              return [rebuilt(init, m, (s) => (s.type === 'stbl' ? [sampleTable(init, s, t.track)] : null))];
            }),
          ];
        }),
      ];
    });

    // ftyp, free space where the init's moov was, and the header of an mdat that runs to the new moov.
    const taken = this.ftyp.byteLength + init.byteLength;
    const free = init.byteLength - 16;
    if (free < 8) return null;
    const head = new Uint8Array(taken);
    head.set(plainBrands(this.ftyp));
    const dv = view(head);
    dv.setUint32(this.ftyp.byteLength, free);
    put(head, this.ftyp.byteLength + 4, 'free');
    dv.setUint32(taken - 16, 1);
    put(head, taken - 12, 'mdat');
    dv.setBigUint64(taken - 8, BigInt(this.pos - (taken - 16)));
    return { head, moov };
  }
}

/**
 * The fragmented MP4 a file finished by plain() still holds: its ftyp, its
 * moov, then the fragments from inside its mdat, in their order. A file that
 * was left fragmented comes back as it is. For tests and tools that read a
 * recording fragment by fragment; byte offsets inside the fragments still
 * count from the start of the file as saved.
 */
export function fragmentsWithin(file: Uint8Array): Uint8Array {
  const top = [...boxes(file, 0, file.byteLength)];
  if (top.map((b) => b.type).join() !== 'ftyp,free,mdat,moov') return file;
  const [ftyp, , mdat, moov] = top as [Box, Box, Box, Box];
  const out = new Uint8Array(ftyp.end - ftyp.start + (moov.end - moov.start) + (mdat.end - mdat.body));
  out.set(file.subarray(ftyp.start, ftyp.end));
  out.set(file.subarray(moov.start, moov.end), ftyp.end - ftyp.start);
  out.set(file.subarray(mdat.body, mdat.end), ftyp.end - ftyp.start + (moov.end - moov.start));
  return out;
}

function add(track: Track, duration: number, size: number, flags: number, offset: number): void {
  track.sizes.push(size);
  track.durations.push(duration);
  if (offset !== 0 && !track.offsets) {
    track.offsets = new Runs();
    track.offsets.push(0, track.samples);
  }
  track.offsets?.push(offset >>> 0);
  if (offset < 0) track.negative = true;
  // Bit 16 is sample_is_non_sync_sample; sample_depends_on 1 says the same of a sample whose muxer left the bit clear.
  if (!(flags & 0x10000) && ((flags >>> 24) & 3) !== 1) track.syncs.push(track.samples + 1);
  else track.allSync = false;
  track.samples++;
  track.next += duration;
  track.media += duration;
}

/** The leading empty edits of a trak, summed, and the media time of the edit after them. */
function edits(data: Uint8Array, trak: Box): { empty: number; mediaTime: number } {
  const dv = view(data);
  const edts = first(data, trak.body, trak.end, 'edts');
  const elst = edts && first(data, edts.body, edts.end, 'elst');
  let empty = 0;
  if (!elst) return { empty, mediaTime: 0 };
  const v1 = data[elst.body] === 1;
  const size = v1 ? 20 : 12;
  const count = dv.getUint32(elst.body + 4);
  for (let i = 0, at = elst.body + 8; i < count && at + size <= elst.end; i++, at += size) {
    const time = v1 ? Number(dv.getBigInt64(at + 8)) : dv.getInt32(at + 4);
    if (time >= 0) return { empty, mediaTime: time };
    empty += v1 ? Number(dv.getBigUint64(at)) : dv.getUint32(at);
  }
  return { empty, mediaTime: 0 };
}

/** An edts that starts the track `empty` ticks into the movie and plays it from `mediaTime`. None when it starts at 0 from 0. */
function editList(empty: number, played: number, mediaTime: number): Uint8Array[] {
  if (!empty && !mediaTime) return [];
  const rows: [number, number][] = empty ? [[empty, -1]] : [];
  rows.push([played, mediaTime]);
  const wide = rows.some(([duration, time]) => duration > 0xffffffff || time > 0x7fffffff);
  const size = wide ? 20 : 12;
  const body = new Uint8Array(8 + rows.length * size);
  const dv = view(body);
  dv.setUint32(0, wide ? 0x01000000 : 0);
  dv.setUint32(4, rows.length);
  rows.forEach(([duration, time], i) => {
    const at = 8 + i * size;
    if (wide) {
      dv.setBigUint64(at, BigInt(duration));
      dv.setBigInt64(at + 8, BigInt(time));
    } else {
      dv.setUint32(at, duration);
      dv.setInt32(at + 4, time);
    }
    // media_rate 1.0, as 16.16 fixed point.
    dv.setUint32(at + size - 4, 0x00010000);
  });
  return [box('edts', box('elst', body))];
}

/** The stbl of a plain MP4: the init's stsd, then the tables of every sample of `track`. */
function sampleTable(init: Uint8Array, stbl: Box, track: Track): Uint8Array {
  const stsd = first(init, stbl.body, stbl.end, 'stsd')!;
  const parts = [init.subarray(stsd.start, stsd.end)];

  const d = track.durations;
  parts.push(table('stts', 0, [d.counts.length], d.counts.length, 8, (dv, at, i) => (dv.setUint32(at, d.counts.at(i)), dv.setUint32(at + 4, d.values.at(i)))));

  const o = track.offsets;
  if (o) parts.push(table('ctts', track.negative ? 1 : 0, [o.counts.length], o.counts.length, 8, (dv, at, i) => (dv.setUint32(at, o.counts.at(i)), dv.setUint32(at + 4, o.values.at(i)))));

  // Without an stss every sample is one a decoder can start at.
  if (!track.allSync) parts.push(table('stss', 0, [track.syncs.length], track.syncs.length, 4, (dv, at, i) => dv.setUint32(at, track.syncs.at(i))));

  // stsc lists a chunk only where its sample count or description differs from the chunk before.
  const starts: number[] = [];
  for (let i = 0; i < track.chunkSamples.length; i++) {
    if (i === 0 || track.chunkSamples.at(i) !== track.chunkSamples.at(i - 1) || track.chunkDescs.at(i) !== track.chunkDescs.at(i - 1)) starts.push(i);
  }
  parts.push(
    table('stsc', 0, [starts.length], starts.length, 12, (dv, at, i) => {
      const chunk = starts[i]!;
      dv.setUint32(at, chunk + 1);
      dv.setUint32(at + 4, track.chunkSamples.at(chunk));
      dv.setUint32(at + 8, track.chunkDescs.at(chunk));
    }),
  );

  parts.push(table('stsz', 0, [0, track.samples], track.samples, 4, (dv, at, i) => dv.setUint32(at, track.sizes.at(i))));

  const chunks = track.chunkOffsets.length;
  let far = false;
  for (let i = 0; i < chunks && !far; i++) far = track.chunkOffsets.at(i) > 0xffffffff;
  parts.push(
    far
      ? table('co64', 0, [chunks], chunks, 8, (dv, at, i) => dv.setBigUint64(at, BigInt(track.chunkOffsets.at(i))))
      : table('stco', 0, [chunks], chunks, 4, (dv, at, i) => dv.setUint32(at, track.chunkOffsets.at(i))),
  );
  return box('stbl', ...parts);
}

/** A full box: version, the words of `lead`, then `rows` rows of `width` bytes each, written by `fill`. */
function table(type: string, version: number, lead: number[], rows: number, width: number, fill: (dv: DataView, at: number, row: number) => void): Uint8Array {
  const out = new Uint8Array(12 + lead.length * 4 + rows * width);
  const dv = view(out);
  dv.setUint32(0, out.byteLength);
  put(out, 4, type);
  dv.setUint32(8, version << 24);
  lead.forEach((word, i) => dv.setUint32(12 + i * 4, word));
  let at = 12 + lead.length * 4;
  for (let row = 0; row < rows; row++, at += width) fill(dv, at, row);
  return out;
}

/**
 * A copy of an mvhd, tkhd or mdhd with `duration` in it. All three start with
 * a creation and a modification time; mvhd and mdhd then have the timescale
 * and tkhd the track id and a reserved word, and the duration follows. A
 * version 0 box whose duration needs more than 32 bits becomes version 1.
 */
function timed(data: Uint8Array, b: Box, duration: number): Uint8Array {
  const between = b.type === 'tkhd' ? 8 : 4;
  const body = b.body - b.start;
  const out = data.slice(b.start, b.end);
  if (data[b.body] === 1) {
    view(out).setBigUint64(body + 20 + between, BigInt(duration));
    return out;
  }
  if (duration <= 0xffffffff) {
    view(out).setUint32(body + 12 + between, duration);
    return out;
  }
  const old = data.subarray(b.body, b.end);
  const from = view(old);
  const wide = new Uint8Array(old.byteLength + 12);
  const to = view(wide);
  to.setUint32(0, (from.getUint32(0) & 0xffffff) | 0x01000000);
  to.setBigUint64(4, BigInt(from.getUint32(4)));
  to.setBigUint64(12, BigInt(from.getUint32(8)));
  wide.set(old.subarray(12, 12 + between), 20);
  to.setBigUint64(20 + between, BigInt(duration));
  wide.set(old.subarray(16 + between), 28 + between);
  return box(b.type, wide);
}

/** A copy of box `b` with each child `swap` answers for replaced by what it returns. */
function rebuilt(data: Uint8Array, b: Box, swap: (child: Box) => Uint8Array[] | null): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const c of boxes(data, b.body, b.end)) parts.push(...(swap(c) ?? [data.subarray(c.start, c.end)]));
  return box(b.type, ...parts);
}

/** The ftyp with the same length and only brands a plain MP4 has: the major one isom, and isom in place of each fragment brand. */
function plainBrands(ftyp: Uint8Array): Uint8Array {
  const out = ftyp.slice();
  const self = first(out, 0, out.byteLength);
  if (!self || self.body + 8 > self.end) return out;
  put(out, self.body, 'isom');
  view(out).setUint32(self.body + 4, 0x200);
  for (let at = self.body + 8; at + 4 <= self.end; at += 4) if (!PLAIN_BRAND.test(fourcc(out, at))) put(out, at, 'isom');
  return out;
}

function first(data: Uint8Array, start: number, end: number, type?: string): Box | null {
  for (const b of boxes(data, start, end, type)) return b;
  return null;
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function fourcc(data: Uint8Array, at: number): string {
  return String.fromCharCode(data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
}

function put(data: Uint8Array, at: number, type: string): void {
  for (let i = 0; i < 4; i++) data[at + i] = type.charCodeAt(i);
}

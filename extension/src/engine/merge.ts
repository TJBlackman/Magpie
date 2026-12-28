/**
 * The two track merge as the engine runs it: Merger turns fetched segments of
 * a video side and an optional audio side into one fMP4 file, and mergePass
 * fetches both sides and writes them in playlist order. Kept apart from
 * engine.ts, which needs the browser, so scripts/merge-check.ts can run this
 * exact code under Node on the fixture files.
 */
import type { HlsSegment } from '../core/hls';
import { orderedPool } from './fetcher';
import {
  mergeSink,
  passthroughSink,
  sniffContainer,
  startOf,
  trackTimescales,
  tsTrackProducer,
  type MergeSink,
  type Side,
  type Sink,
  type TrackOutput,
  type TsTrackProducer,
  type Write,
} from './mux';

/** Segment fetches in flight for one stream. */
export const PARALLEL = 4;
/** How far fetches may run ahead of the writer, in segments. */
export const WINDOW = 12;
/**
 * Fetches in flight for the audio side of a video and audio pair. The video
 * side keeps PARALLEL, so a pair fetches its video as fast as a single stream
 * would; audio is a few percent of the bytes and keeps up with 2. Six in all is
 * what browsers allow per host over HTTP/1.1.
 */
export const AUDIO_PARALLEL = 2;
export const SIDES: readonly Side[] = ['video', 'audio'];

export type Container = 'fmp4' | 'ts';

export function containerName(c: Container): string {
  return c === 'ts' ? 'MPEG-TS' : 'fMP4';
}

/**
 * The writing end of a download or recording made of a video stream and a
 * separate audio stream, or of one stream alone. A side is fMP4, written with
 * the init segment the caller fetched, or MPEG-TS, which a tsTrackProducer
 * turns into an init and fragments one segment at a time. Two sides go through
 * mergeSink, one through passthroughSink. The joined init needs both inits,
 * and an MPEG-TS side has its init only once its first segment is through
 * mux.js, so the init is written just before the first fragment, anchored at
 * the earlier of the two sides' next fragments.
 */
export class Merger {
  private readonly producers: Partial<Record<Side, TsTrackProducer>> = {};
  private readonly inits: Partial<Record<Side, Uint8Array>>;
  private readonly sniffed = new Set<Side>();
  private merge: MergeSink | null = null;
  private single: Sink | null = null;
  /** Where in the file the fragments after a cut of both sides start, until the first of them is written (see cut). */
  private cutAt: number | null = null;
  // Plain fields, not constructor parameter properties: Node strips types from merge-check but does not transform those.
  private readonly write: Write;
  private readonly durationSec: number;
  private readonly containers: Partial<Record<Side, Container>>;

  constructor(write: Write, durationSec: number, containers: Partial<Record<Side, Container>>, inits: Partial<Record<Side, Uint8Array>>) {
    this.write = write;
    this.durationSec = durationSec;
    this.containers = containers;
    this.inits = { ...inits };
    for (const side of SIDES) if (containers[side] === 'ts') this.producers[side] = tsTrackProducer(side, durationSec);
  }

  /** The init written at offset 0 of the current file, null before its first fragment. */
  get firstInit(): Uint8Array | null {
    return (this.merge ?? this.single)?.firstInit ?? null;
  }

  /**
   * Where a fragment of `side` starts on the stream's own clock, in seconds:
   * its first decode time, read with the timescale of the side's init. Null
   * before the side has an init, and for a fragment without a tfdt.
   */
  startSec(side: Side, fragment: Uint8Array): number | null {
    const init = this.inits[side];
    const timescale = init ? [...trackTimescales(init).values()][0] : undefined;
    return timescale ? startOf(fragment, timescale) : null;
  }

  /**
   * One fetched segment of `side` as the fragments to push, in order. The
   * first segment of a side must be the container its playlist named. An
   * MPEG-TS side's first segment must carry the side's track, and later ones
   * the same codec settings, since the joined init is written once.
   */
  async fragments(side: Side, data: Uint8Array): Promise<Uint8Array[]> {
    const container = this.containers[side];
    if (!container) throw new Error(`This download has no ${side} side`);
    if (!this.sniffed.has(side)) {
      this.sniffed.add(side);
      const found = sniffContainer(data);
      if (found !== 'unknown' && found !== container) {
        throw new Error(`The ${side} playlist names ${containerName(container)} segments, but they are ${containerName(found)}`);
      }
    }
    const producer = this.producers[side];
    return producer ? this.take(side, await producer.push(data)) : [data];
  }

  private take(side: Side, out: TrackOutput): Uint8Array[] {
    if (out.init) {
      // A producer made after a cut builds its init again: the same bytes for the same codec settings.
      const had = this.inits[side];
      if (had && !sameBytes(had, out.init)) throw new Error(`The MPEG-TS ${side} changes its codec settings partway through, which a merged file cannot follow`);
      this.inits[side] = had ?? out.init;
    } else if (!this.inits[side]) {
      throw new Error(`The MPEG-TS ${side} segments carry no ${side} track`);
    }
    return out.fragments;
  }

  /**
   * Write one fragment of `side`. `heads` are the fragments each side has up
   * next, this one included: a new file is anchored at the earlier of them,
   * so both tracks shift by the same seconds.
   */
  async push(side: Side, fragment: Uint8Array, heads: Partial<Record<Side, Uint8Array[] | null>>): Promise<void> {
    if (!this.containers.audio) {
      this.single ??= passthroughSink(this.write);
      return this.single.push(fragment, this.inits[side] ?? null);
    }
    if (!this.merge) {
      const { video, audio } = this.inits;
      if (!video || !audio) throw new Error('The merge needs the init segments of both sides before the first fragment');
      const sink = mergeSink(this.write, this.durationSec);
      await sink.setInits(video, audio);
      this.anchor(sink, heads);
      this.merge = sink;
      // A new file starts at 0 by itself.
      this.cutAt = null;
    } else if (this.cutAt !== null) {
      this.merge.discontinuity(this.cutAt);
      this.anchor(this.merge, heads);
      this.cutAt = null;
    }
    await this.merge.push(side, fragment);
  }

  /** Pin the sink's time 0, or the place a cut carries on from, to the earlier of the fragments the sides have up next. */
  private anchor(sink: MergeSink, heads: Partial<Record<Side, Uint8Array[] | null>>): void {
    const starts = SIDES.flatMap((s) => {
      const first = heads[s]?.[0];
      const t = first ? sink.startOf(s, first) : null;
      return t === null ? [] : [t];
    });
    if (starts.length) sink.anchor(Math.min(...starts));
  }

  /**
   * The stream's clock jumps before the next segment (an EXT-X-DISCONTINUITY,
   * a stream that restarted, a playlist found again at another address): what
   * follows starts `atSec` seconds into the file whatever its timestamps say.
   * Without `side` both sides jump together, and the first fragment written
   * after the cut anchors both at the earlier of the fragments the sides have
   * up next, so they keep their offset from each other. With `side` only that
   * side jumps, for a stream whose sides do not change clocks together. Call
   * it once every segment from before the cut has been pushed.
   */
  async cut(atSec: number, side?: Side): Promise<void> {
    for (const s of side ? [side] : SIDES) {
      const producer = this.producers[s];
      if (!producer) continue;
      // What mux.js still holds belongs before the cut, and a transmuxer places every segment against the
      // first one it saw, so the segments after the cut go through a new one.
      const fragments = this.take(s, await producer.flush());
      for (const fragment of fragments) await this.push(s, fragment, { [s]: fragments });
      this.producers[s] = tsTrackProducer(s, this.durationSec);
    }
    if (this.single) return this.single.discontinuity(atSec);
    // Nothing written yet: the first fragments anchor the file anyway.
    if (!this.merge) return;
    if (side) this.merge.place(side, atSec);
    else this.cutAt = atSec;
  }

  /** Write what mux.js still holds, then flush the sink. Call after the last segment of a file. */
  async finish(): Promise<void> {
    for (const side of SIDES) {
      const producer = this.producers[side];
      if (!producer) continue;
      const fragments = this.take(side, await producer.flush());
      for (const fragment of fragments) await this.push(side, fragment, { [side]: fragments });
    }
    await (this.merge ?? this.single)?.flush();
  }

  /** Start the next file (a recording saved in parts): the same inits again, and its own time 0. */
  restart(): void {
    this.merge = null;
    this.single = null;
    this.cutAt = null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** One side of a merge pass: its segments in playlist order and how to fetch one. */
export interface PassSide {
  segments: HlsSegment[];
  /** A segment's bytes, or null to leave it out. Throwing fails the pass. */
  fetch(index: number, signal: AbortSignal): Promise<Uint8Array | null>;
  /**
   * Segments before which this side's clock jumps while the other side's
   * does not: the index, and the seconds into the file where that segment
   * starts (see Merger.cut with a side). A jump both sides share goes between
   * two passes instead.
   */
  cuts?: Map<number, number>;
}

export interface PassHooks {
  /** Stop a live pass at a failed segment, leaving both cursors for the next reload. */
  missing?(side: Side, index: number): void;
  /** Before a segment's fragments are written. */
  before?(side: Side, index: number): Promise<void>;
  /** After a segment was written (`pushed`) or left out, in the order they go out. */
  after(side: Side, index: number, pushed: boolean): void;
  /**
   * Asks the pass to begin both sides together: a side's leading segments
   * that end before the other side's first one begins are left out, each
   * reported here in place of `after`. Two live windows rarely begin at the
   * same moment, and what one side has alone would be picture without sound,
   * or the reverse. Only the fragments' own timestamps tell, so this is found
   * out once both first segments are fetched.
   */
  trim?(side: Side, index: number): void;
  /** With `trim`: called once the two first segments overlap, with where each starts on the stream's clock, in seconds. */
  aligned?(starts: Record<Side, number>): void;
}

/** Seconds two fragments may touch or overlap by and still count as one ending before the other begins. */
const TRIM_SLACK = 0.05;
/** Sides whose first fragments are further apart than this many seconds are on clocks of their own, and nothing is trimmed. */
const TRIM_MAX = 120;

/**
 * Fetch each side's segments through a pool of its own and write them by
 * playlist start, the side whose next segment starts first, ties to video.
 * Playlist time, not tfdt: it keeps its order where a stream's clock jumps.
 * One side alone goes in order. A child AbortController per pass stops the
 * other side's fetches when one side fails, instead of leaving them to fail
 * unseen. A download makes one pass; a live recording one per MPD reload.
 */
export async function mergePass(merger: Merger, sides: Partial<Record<Side, PassSide>>, signal: AbortSignal, hooks: PassHooks): Promise<void> {
  const pass = new AbortController();
  const cancel = () => pass.abort();
  if (signal.aborted) pass.abort();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    const pools: Partial<Record<Side, { next: () => Promise<Uint8Array | null> }>> = {};
    for (const side of SIDES) {
      const s = sides[side];
      // The video gets the fetches a single stream would, the audio a few more beside it (see AUDIO_PARALLEL).
      const parallel = side === 'audio' ? AUDIO_PARALLEL : PARALLEL;
      if (s?.segments.length) pools[side] = orderedPool(s.segments.length, parallel, WINDOW, (i) => s.fetch(i, pass.signal), pass.signal);
    }
    /** A side's next segment as fragments, null fragments when it is left out; null when the side is done. */
    const pull = async (side: Side, index: number) => {
      const pool = pools[side];
      if (!pool || index >= sides[side]!.segments.length) return null;
      const data = await pool.next();
      // Every earlier segment of this side is written by now, so its clock can jump here.
      const cut = sides[side]!.cuts?.get(index);
      if (cut !== undefined) await merger.cut(cut, side);
      return { index, fragments: data ? await merger.fragments(side, data) : null };
    };
    const startOf = (side: Side, index: number) => sides[side]!.segments[index]!.start;
    let [v, a] = await Promise.all([pull('video', 0), pull('audio', 0)]);
    while (hooks.trim && v?.fragments?.length && a?.fragments?.length) {
      const vs = merger.startSec('video', v.fragments[0]!);
      const as = merger.startSec('audio', a.fragments[0]!);
      if (vs === null || as === null || Math.abs(vs - as) > TRIM_MAX) break;
      if (vs + sides.video!.segments[v.index]!.duration <= as + TRIM_SLACK) {
        hooks.trim('video', v.index);
        v = await pull('video', v.index + 1);
      } else if (as + sides.audio!.segments[a.index]!.duration <= vs + TRIM_SLACK) {
        hooks.trim('audio', a.index);
        a = await pull('audio', a.index + 1);
      } else {
        hooks.aligned?.({ video: vs, audio: as });
        break;
      }
    }
    while (v || a) {
      const side: Side = v && (!a || startOf('video', v.index) <= startOf('audio', a.index)) ? 'video' : 'audio';
      const next = (side === 'video' ? v : a)!;
      if (hooks.missing) {
        // Don't write the picture if its audio failed (or vice versa).
        // An earlier segment on the healthy side can still be written.
        for (const s of SIDES) {
          const head = s === 'video' ? v : a;
          if (head?.fragments === null && startOf(s, head.index) <= startOf(side, next.index) + TRIM_SLACK) {
            hooks.missing(s, head.index);
            return;
          }
        }
      }
      if (next.fragments) {
        await hooks.before?.(side, next.index);
        for (const fragment of next.fragments) await merger.push(side, fragment, { video: v?.fragments, audio: a?.fragments });
      }
      hooks.after(side, next.index, next.fragments !== null);
      if (side === 'video') v = await pull('video', next.index + 1);
      else a = await pull('audio', next.index + 1);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    pass.abort();
  }
}


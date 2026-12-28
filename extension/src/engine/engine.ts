import { audioOnlyVariant, liveStartIndex, parseHls, variantLabel, type ByteRange, type HlsRendition, type HlsSegment, type HlsVariant, type MediaPlaylist } from '../core/hls';
import { manifestUrl, sameStream } from '../core/detect';
import { availableRange, chooseAudio, parseMpd, utcTimingTime, videoLabel, type DashLive, type DashManifest, type DashRepresentation, type DashUtcTiming } from '../core/dash';
import { fmtDuration, languageName } from '../core/format';
import { segmentsFromSidx } from '../core/sidx';
import { buildFilename, withPart, withTimestamp } from '../core/filename';
import { err, ok, type Candidate, type Inspection, type Job, type MediaInfo, type Result, type Thumbnail, type Variant } from '../core/types';
import { DEFAULT_SETTINGS, normalizeSettings, type Settings } from '../core/settings';
import { makeEntry } from '../core/archive';
import { decryptSegment } from './crypto';
import { mp4Duration } from './duration';
import { fetchBytes, fetchRange, fetchText, HttpError, orderedPool, RangeIgnoredError } from './fetcher';
import { Merger, mergePass, PARALLEL, SIDES, WINDOW, type Container, type PassSide } from './merge';
import { boxes, passthroughSink, patchDurations, sniffContainer, trackHandlers, tsSink, tsStreamTypes, type Side, type Sink, type Write } from './mux';
import type { Platform } from './platform';
import { SampleIndex } from './plain';
import { OutputFile } from './store';
import { FILE_SAMPLE, SEGMENT_CAP, THUMB_TIMEOUT, fetchPrefix, frameFromMp4 } from './thumbnail';
import { withoutThumb } from '../core/thumbs';

/** A live recording starts this many seconds back, to cover what the player was showing. */
const LIVE_LEAD_IN = 30;
/**
 * Passes in a row of live DASH that had segments of one side to fetch and
 * loaded none of them, after which we look for another address,
 * once LIVE_DEAD_MS and LIVE_DEAD_SEGMENTS have passed as well (see
 * LiveCursor.endPass).
 */
const LIVE_MAX_FAILURES = 6;
/**
 * How long a live recording rides out a playlist or MPD that fails to load,
 * and how it looks for the stream elsewhere meanwhile (see relocate):
 * `silentMs` without usable media ends the recording, which saves what it has;
 * after `relocateMs` of failures (at once on an HTTP error, usually an expired
 * token) it looks for the stream's current address, and again every
 * `relocateMs`; and a playlist that answers without anything new for
 * `staleMs`, or three target durations if longer, is looked past the same way,
 * since the page may have moved on to another address. A dropped connection
 * or a VPN reconnecting takes well under `silentMs`. `holdMs`, or three target
 * durations if longer, is how long one side of a video and audio pair waits
 * at a change of clock (an EXT-X-DISCONTINUITY) for the other side to reach
 * its own, so that both carry on together.
 */
export interface LiveTiming {
  silentMs: number;
  relocateMs: number;
  staleMs: number;
  holdMs: number;
}
const LIVE_TIMING: LiveTiming = { silentMs: 5 * 60_000, relocateMs: 10_000, staleMs: 30_000, holdMs: 4000 };
/**
 * A live DASH side that loads nothing looks stalled only once this much
 * wall clock has passed too, and this many of its segment durations. Passes
 * run as often as once a second, so six of them alone end a stream whose
 * packager publishes a 7 s segment 6 s after the clock names it.
 */
const LIVE_DEAD_MS = 30_000;
const LIVE_DEAD_SEGMENTS = 3;
/**
 * Seconds between reloads of a live MPD: its minimumUpdatePeriod, this default
 * when it gives none, never more often than the floor and never less often
 * than the cap, so a recording notices Stop and the end of the stream in time.
 */
const MPD_RELOAD_DEFAULT = 2;
const MPD_RELOAD_MIN = 1;
const MPD_RELOAD_MAX = 10;
/** How long inspecting a live MPD waits for its UTCTiming time server before it trusts the local clock. */
const CLOCK_TIMEOUT = 3000;
const MAX_INSPECTIONS = 100;
/** How many playlists of a tab an inspection reads again while it looks for the other half of a stream (see Engine.pairLone). */
const MAX_HALVES = 4;
/**
 * How long an inspection is trusted, in milliseconds. Signed segment URLs
 * expire and a manifest can be replaced, so start() inspects again past this
 * age, and a DASH download that waited in the queue longer reads its MPD again
 * when it runs, as an HLS download reads its playlist again in run().
 */
const INSPECTION_MAX_AGE = 10 * 60 * 1000;
/**
 * Without OPFS (Firefox private windows) a recording lives in memory until it is
 * saved, and saving briefly needs about twice its size. Live recordings there
 * are saved in parts of this size so a long stream cannot use up the RAM.
 */
const MEMORY_PART_BYTES = 2 * 1024 ** 3;
const PART_NOTE = 'Firefox private windows keep recordings in memory, so this one is saved in parts of 2 GB as it goes.';

// Why a stream's separate audio cannot be merged into the file. A video without its sound is no use to anyone, so
// such a stream is refused with the reason (see noSound) and never saved as video alone.
const AUDIO_MASTER = 'The audio rendition points at another master playlist, so it cannot be merged.';
const audioUnreadable = (e: unknown) => `The audio rendition could not be read (${describe(e)}).`;
const AUDIO_EMPTY = 'The audio rendition lists no segments.';
const AUDIO_NO_INIT = 'The stream names fMP4 segments but no init segment, so its separate audio cannot be merged.';
const AUDIO_NEW_INIT = 'The stream switches to another init segment partway through, so its separate audio cannot be merged.';
const AUDIO_OTHER_KIND = 'The video is complete and its audio rendition is still live, so they cannot be merged.';
const NO_SOUND = 'Magpie does not save a video without its sound.';
const noSound = (problem: string) => `${problem} ${NO_SOUND}`;
// A media playlist seen without its master that carries one track only.
const VIDEO_ALONE = 'This playlist carries video only, and no playlist with its sound has shown up on the page. The file will have no sound unless the stream is silent anyway.';
const AUDIO_ALONE = 'This playlist carries sound only, without a picture.';
const DRM_MPD = 'The site locks this video with DRM, so Magpie can\'t save it.';
const DRM_INIT = 'The site locks this video with DRM (its first segment is encrypted), so Magpie can\'t save it.';
const DASH_NO_AUDIO = 'No audio representation in the MPD can be used (see above).';
// Live DASH: what cannot be recorded.
const LIVE_SEGMENT_BASE = 'This live MPD addresses its media with SegmentBase, which Magpie cannot record.';
const liveTs = (side: 'video' | 'audio') => `This live MPD serves its ${side} as MPEG-TS segments, which Magpie does not record yet.`;
// Why a live recording ended early. A recording that ends early saves what it has, and the reason becomes the job's
// note (liveEnded); one that ends before its first segment fails with the reason instead (nothingRecorded).
const LIVE_LEFT = 'A track the recording followed left the MPD';
const LIVE_PERIOD = 'The stream moved on to another Period (often an ad break or the next programme)';
const LIVE_RESTART = 'The stream restarted (its MPD has a new availabilityStartTime)';
const LIVE_NEW_INIT = 'The stream switched to another init segment';
const LIVE_TIMES_BACK = 'The stream restarted (its segment times went back)';
const LIVE_SILENT = 'The stream stopped answering';
const liveEnded = (why: string) => `${why}, so the recording ended there.`;
const nothingRecorded = (why: string | undefined) => (why ? `${why} before anything was recorded.` : 'No segments were recorded.');
const LIVE_GAP = 'Some seconds are missing: segments left the live window before they could be fetched.';
const LIVE_MOVED = 'The stream moved to a new address during the recording, and the recording followed it. A few seconds may be missing there.';
const LIVE_RESTARTED = 'The stream restarted during the recording.';
const LIVE_NEW_PART = 'The stream changed its format during the recording, so the recording carries on in a new part.';
const LIVE_AUDIO_SILENT = "The stream's sound stopped answering";
const LIVE_VIDEO_SILENT = "The stream's picture stopped answering";

/** Where a live recording writes, and how it starts a new part. */
interface LiveOutput {
  current(): OutputFile;
  /** Save the current file as a finished part and open the next one. */
  nextPart(): Promise<void>;
}
const LIVE_NOTE = 'Starts about 30 seconds back. If the stream drops, Magpie tries to reconnect for up to 5 minutes. Stop saves what you have.';

/**
 * One deadline per interruption. A new URL, a successful reload of a frozen
 * playlist and the other track still playing are not a recovery. Only new
 * media from the missing track counts. Keep the deadline on the job so it
 * survives closing and reopening the popup.
 */
class LiveRecovery {
  private readonly missing = new Set<Side>();
  private readonly last = { video: Date.now(), audio: Date.now() };
  private retrySignal: AbortSignal;

  constructor(
    private readonly job: Job,
    private readonly timing: LiveTiming,
    private readonly emit: () => void,
    private readonly signal: AbortSignal,
    private readonly stop: StopFlag,
  ) {
    this.retrySignal = signal;
  }

  get active() {
    return this.job.retryUntil !== undefined;
  }

  /** Stop can interrupt a retry, while Cancel still aborts the entire job. */
  get requestSignal() {
    return this.active ? this.retrySignal : this.signal;
  }

  /** Abandon only the network read on Stop. The writer must still finish
   * the MP4. Cancel continues to propagate through the whole pass. */
  fetch(read: PassSide['fetch']): PassSide['fetch'] {
    return async (index, signal) => {
      // Asked per segment: once the stream is back, the rest of a long pass is no longer held to the deadline.
      if (!this.active) return read(index, signal);
      const retry = this.retrySignal;
      try {
        return await read(index, AbortSignal.any([signal, retry]));
      } catch (e) {
        if (!retry.aborted || this.signal.aborted) throw e;
        return null;
      }
    };
  }

  async init(map: InitRef) {
    const signal = this.requestSignal;
    try {
      return await fetchBytes(map.uri, { signal, byteRange: map.byteRange });
    } catch (e) {
      if (!signal.aborted || this.signal.aborted) throw e;
      // initState treats network errors as an unreadable init for this pass.
      throw new TypeError('Stopped waiting for the init segment');
    }
  }

  get expired() {
    return this.job.retryUntil !== undefined && Date.now() >= this.job.retryUntil;
  }

  waitMs(ms: number) {
    return this.job.retryUntil === undefined ? ms : Math.max(0, Math.min(ms, this.job.retryUntil - Date.now()));
  }

  quietMs(side: Side) {
    return Date.now() - this.last[side];
  }

  lost(side: Side, since = Date.now()) {
    this.missing.add(side);
    if (!this.active) {
      this.job.retryUntil = since + this.timing.silentMs;
      // Allow the poll at the deadline to answer, but don't spend another
      // round of idle timeouts on an unresponsive server.
      const timeout = AbortSignal.timeout(Math.max(0, this.job.retryUntil - Date.now()) + 1000);
      this.retrySignal = AbortSignal.any([this.signal, this.stop.controller.signal, timeout]);
      this.emit();
    }
  }

  checkStale(side: Side, targetMs: number) {
    const limit = Math.max(this.timing.staleMs, 3 * targetMs);
    // Checked about once a target duration, so a longer silence is a computer that slept, which used up none of the wait.
    if (this.quietMs(side) >= limit) this.lost(side, Math.max(this.last[side], Date.now() - limit - targetMs));
  }

  received(side: Side) {
    this.last[side] = Date.now();
    if (this.missing.delete(side) && !this.missing.size) {
      delete this.job.retryUntil;
      this.retrySignal = this.signal;
      this.emit();
    }
  }
}

/**
 * Stop for a live recording: unlike cancel, the job finishes its current step,
 * fetches the playlist once more, and saves. Also cuts its waits short.
 */
class StopFlag {
  requested = false;
  readonly controller = new AbortController();
  private wake: (() => void) | null = null;

  request(): void {
    this.requested = true;
    this.controller.abort();
    this.wake?.();
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done);
      this.wake = done;
      if (this.requested || signal.aborted) done();
    });
  }
}

/** One stream of a download: its segments, and whether the last one may be missing. */
export interface Track {
  media: MediaPlaylist;
  /**
   * A DASH $Number$ template lists ceil(duration / segment) segments, and
   * packagers round differently, so the last one may not exist. A 403, 404 or
   * 410 there is skipped instead of failing the job (see missingLast).
   */
  lastOptional?: boolean;
}

/** What a merge of a video and a separate audio stream writes with (see Engine.pairRig). */
interface PairRig {
  merger: Merger;
  containers: Record<Side, Container>;
  /** An MPEG-TS side's init (its PAT and PMT), which goes in front of each of its segments. */
  prefix: Record<Side, Uint8Array | null>;
  /** The init segment each side was set up with, where it lists one. */
  used: Partial<Record<Side, UsedInit>>;
}

/** What a DASH variant downloads, resolved at inspect time so run() never reads the MPD as a playlist. */
interface DashPlan {
  /** The video representation, or the audio one when the MPD has no video. */
  main: Track;
  /** The separate audio merged into the file. */
  audio?: Track;
  /** Set for a dynamic MPD: the variant is recorded, and the recorder reads the MPD again on its own schedule. */
  live?: DashLivePlan;
  /** When the MPD text the plan came from was fetched, epoch ms (see INSPECTION_MAX_AGE). */
  readAt: number;
}

/** What a live DASH recording follows from one MPD reload to the next. */
interface DashLivePlan {
  /** Representation ids, looked up again in every reload. */
  mainId: string;
  mainType: 'video' | 'audio';
  audioId?: string;
  /** Seconds the server's clock is ahead of the local one, from the MPD's UTCTiming at inspect time. */
  clockOffset: number;
}

/** Seconds of a finished media playlist, or undefined when it is live, unreadable or another master. */
async function mediaLength(uri: string, allow: (url: string) => Promise<void>, signal: AbortSignal): Promise<number | undefined> {
  try {
    await allow(uri);
    const media = parseHls(await fetchText(uri, signal), uri);
    return media.kind === 'media' && media.endList ? media.totalDuration : undefined;
  } catch {
    return undefined;
  }
}

/** True when an inspection offers one video rendition, so the frame sampled from it shows the quality saved. */
function single(inspection: Inspection | undefined): boolean {
  return !!inspection && inspection.variants.filter((v) => !v.audioOnly).length === 1;
}

/** 1080 from "1920x1080" and from "1080x1920"; 0 when there is no resolution. */
function shorterSide(resolution: string | undefined): number {
  const [w, h] = (resolution ?? '').split('x').map(Number);
  return w && h ? Math.min(w, h) : 0;
}

/**
 * What an inspected MPD keeps for start() and thumbnail(). Every expanded
 * segment list of every representation, for up to MAX_INSPECTIONS candidates,
 * is a lot of memory for MPDs most of which are never downloaded, so only the
 * text is kept and parsed again when a variant is needed (parseMpd takes
 * milliseconds). A SegmentBase representation's segments come from its sidx,
 * which costs a fetch, so the lists read at inspect are kept too.
 */
interface DashSource {
  text: string;
  url: string;
  /** When the text was fetched, epoch ms. */
  at: number;
  /** Seconds the server's clock is ahead of the local one (see DashLivePlan). */
  clockOffset: number;
  /** Segment lists read from the sidx of SegmentBase representations, by repKey. */
  indexed: Record<string, MediaPlaylist>;
  /** What each variant downloads, by variant id: repKey of the main representation and of the merged audio. */
  picks: Record<string, { main: string; audio?: string }>;
}

interface Inspected {
  candidate: Candidate;
  inspection: Inspection;
  /** When the inspection was made, epoch ms (see staleInspection). */
  at: number;
  /** A media playlist inspected directly, not through a master. */
  media?: MediaPlaylist;
  /** For such a playlist: the one track it carries, when it carries only one (see loneTracks). */
  tracks?: 'video' | 'audio';
  /** DASH: the MPD to read the variants' plans from again (see dashPlan). */
  dash?: DashSource;
}

interface Running {
  job: Job;
  abort: AbortController;
  stop: StopFlag;
}

interface Queued {
  job: Job;
  candidate: Candidate;
  variant: Variant;
  media?: MediaPlaylist;
  dash?: DashPlan;
}

export class Engine {
  private jobs = new Map<string, Job>();
  private running = new Map<string, Running>();
  /** Jobs waiting for a free slot, oldest first. */
  private queue: Queued[] = [];
  private maxConcurrent = DEFAULT_SETTINGS.maxConcurrent;
  private waitForRestart = DEFAULT_SETTINGS.waitForRestart;
  /** Latest inspection per candidate. Every new HLS or DASH manifest gets one, so only the newest are kept. */
  private inspections = new Map<string, Inspected>();
  /** Files saved so far per group of a post's files, until the last one is saved (see archive()). */
  private groups = new Map<string, number>();

  /**
   * `partBytes` is the size at which a live recording held in memory is saved
   * as a part (MEMORY_PART_BYTES); tests make it small to reach a second part,
   * and shorten `live` (see LiveTiming).
   */
  constructor(
    private readonly platform: Platform,
    private readonly partBytes = MEMORY_PART_BYTES,
    private readonly live: LiveTiming = LIVE_TIMING,
  ) {
    void OutputFile.sweep(new Set());
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Apply settings. Raising the limit starts queued jobs right away. */
  configure(settings: Settings): void {
    const normalized = normalizeSettings(settings);
    this.maxConcurrent = normalized.maxConcurrent;
    this.waitForRestart = normalized.waitForRestart;
    this.pump();
  }

  remove(jobId: string): void {
    const r = this.running.get(jobId);
    if (r) r.abort.abort();
    this.queue = this.queue.filter((q) => q.job.id !== jobId);
    this.jobs.delete(jobId);
    this.emit();
  }

  /** Drop every failed job from the list. */
  clearFailed(): void {
    for (const job of this.list()) if (job.state === 'error') this.jobs.delete(job.id);
    this.emit();
  }

  /** Drop a job at once. A running one is aborted and cleans up on its own; a queued one never starts. */
  cancel(jobId: string): void {
    this.queue = this.queue.filter((q) => q.job.id !== jobId);
    this.running.get(jobId)?.abort.abort();
    this.jobs.delete(jobId);
    this.pump();
  }

  /**
   * One frame of the stream as a small JPEG data URL. Costs one segment of the
   * lowest rendition, or the first megabyte of a plain file, and nothing more.
   */
  /**
   * One frame of the stream, plus what reading it taught: best quality,
   * length, and whether it is DRM protected. A capture that decodes no frame
   * still answers when it learned something, so a protected stream is marked
   * on its card before anyone opens it.
   */
  async thumbnail(candidate: Candidate): Promise<Result<Thumbnail>> {
    const signal = AbortSignal.timeout(THUMB_TIMEOUT);
    const info: MediaInfo = {};
    try {
      await this.platform.setHeaderRule(new URL(candidate.url).host, candidate.referer || candidate.pageUrl, originOf(candidate.pageUrl));
      const parts = candidate.kind === 'file' ? [await fetchPrefix(candidate.url, FILE_SAMPLE, signal)] : await this.sample(candidate, signal, info);
      const { frame, height } = await frameFromMp4(parts, candidate.kind !== 'file');
      // A plain file or a stream with one rendition and no stated resolution: the decoded frame says it.
      if (height && !info.height && (candidate.kind === 'file' || single(this.inspections.get(candidate.id)?.inspection))) info.height = height;
      return frame || Object.keys(info).length ? ok({ frame, info }) : err('No frame could be decoded.');
    } catch (e) {
      const message = describe(e);
      if (message === DRM_MPD || message === DRM_INIT) info.drm = true;
      return Object.keys(info).length ? ok({ frame: null, info }) : err(message);
    }
  }

  /**
   * Init segment plus one media segment of the lowest HLS rendition or DASH
   * video representation, as fragmented MP4 that starts at 0.
   */
  private async sample(candidate: Candidate, signal: AbortSignal, info: MediaInfo): Promise<Uint8Array[]> {
    let entry = this.inspections.get(candidate.id);
    if (!entry || staleInspection(entry, candidate)) {
      const r = await this.inspect(candidate);
      if (!r.ok) throw new Error(r.error);
      entry = this.inspections.get(candidate.id)!;
    }
    const video = entry.inspection.variants.filter((v) => !v.audioOnly);
    const top = Math.max(0, ...video.map((v) => shorterSide(v.resolution)));
    if (top) info.height = top;
    // Variants are sorted by bandwidth, highest first.
    if (video[0]?.bandwidth) info.bitrate = video[0].bandwidth;
    if (video.length > 1) info.qualities = video.length;
    if (entry.inspection.duration) info.duration = entry.inspection.duration;
    if (entry.inspection.notes.some((n) => n.includes('looks like DRM'))) info.drm = true;
    let media = entry.media;
    if (candidate.kind === 'dash') {
      // The lowest bandwidth video representation. Variants are sorted highest first, and trick mode sets never become variants.
      const variant = entry.inspection.variants.filter((v) => !v.audioOnly).at(-1);
      const plan = variant && entry.dash ? dashPlan(entry.dash, variant.id) : undefined;
      if (!plan) throw new Error('The MPD has no video');
      media = plan.main.media;
    } else if (!media) {
      // A master: the lowest rendition is the cheapest frame. Variants are sorted by bandwidth, highest first.
      const variant = entry.inspection.variants[entry.inspection.variants.length - 1];
      if (!variant) throw new Error('No variant');
      const parsed = parseHls(await fetchText(variant.uri, signal), variant.uri);
      if (parsed.kind !== 'media') throw new Error('Variant pointed at another master playlist');
      media = parsed;
      // Every rendition of a master is equally long, so the cheapest one gives the length.
      if (parsed.endList && !info.duration) info.duration = parsed.totalDuration;
    } else if (!media.endList) {
      // A live playlist from the inspection is stale; its segments may be gone.
      const parsed = parseHls(await fetchText(candidate.url, signal), candidate.url);
      if (parsed.kind === 'media') media = parsed;
    }
    // Live: a segment that is surely complete. On demand: the first.
    const seg = media.endList ? media.segments[0] : media.segments[Math.max(0, media.segments.length - 2)];
    if (!seg) throw new Error('Playlist has no segments');
    await this.platform.setHeaderRule(new URL(seg.uri).host, candidate.referer || candidate.pageUrl, originOf(candidate.pageUrl));
    const whole = seg.key.method !== 'NONE' || !!seg.byteRange;
    const [raw, init] = await Promise.all([
      // An encrypted segment must be whole to decrypt; a plain one is cut at the cap.
      whole ? fetchBytes(seg.uri, { signal, byteRange: seg.byteRange, retries: 1 }) : fetchPrefix(seg.uri, SEGMENT_CAP, signal),
      seg.map ? fetchBytes(seg.map.uri, { signal, byteRange: seg.map.byteRange, retries: 1 }) : null,
    ]);
    const data = await decryptSegment(raw, seg.key, seg.sequence, signal);
    const parts: Uint8Array[] = [];
    const sink = sinkFor(media.container, data, async (chunk) => void parts.push(chunk), seg.duration);
    await sink.push(data, init);
    await sink.flush();
    return parts;
  }

  private keepInspection(id: string, entry: Omit<Inspected, 'at'>) {
    this.inspections.delete(id);
    this.inspections.set(id, { ...entry, at: Date.now() });
    if (this.inspections.size > MAX_INSPECTIONS) this.inspections.delete(this.inspections.keys().next().value!);
  }

  /** End a live recording and save what it has. */
  stop(jobId: string): void {
    this.running.get(jobId)?.stop.request();
  }

  /**
   * Sets the Referer and Origin rule for each new host a job or inspection
   * fetches from, once per host. Returns the function that does it.
   */
  private hostRules(candidate: Candidate): (uri: string) => Promise<void> {
    const ruled = new Set<string>();
    return async (uri) => {
      const host = new URL(uri).host;
      if (ruled.has(host)) return;
      ruled.add(host);
      await this.platform.setHeaderRule(host, candidate.referer || candidate.pageUrl, originOf(candidate.pageUrl));
    };
  }

  /** Header rules for every host the tracks fetch from: segments, init segments and keys. */
  private async allowTracks(candidate: Candidate, tracks: Track[]): Promise<void> {
    const allow = this.hostRules(candidate);
    for (const { media } of tracks) {
      for (const seg of media.segments) {
        await allow(seg.uri);
        if (seg.map) await allow(seg.map.uri);
        if (seg.key.uri) await allow(seg.key.uri);
      }
    }
  }

  async inspect(candidate: Candidate): Promise<Result<Inspection>> {
    const signal = new AbortController().signal;
    try {
      const allow = this.hostRules(candidate);
      await allow(candidate.url);
      if (candidate.kind === 'file') {
        const size = candidate.contentLength ? ` · ${fmtBytes(candidate.contentLength)}` : '';
        const inspection: Inspection = {
          candidateId: candidate.id,
          kind: 'file',
          variants: [{ id: 'file', label: `${candidate.mime || 'file'}${size}`, uri: candidate.url }],
          notes: [],
        };
        this.keepInspection(candidate.id, { candidate, inspection });
        return ok(inspection);
      }
      if (candidate.kind === 'dash') {
        const { inspection, source } = await this.inspectDash(candidate, allow, signal);
        this.keepInspection(candidate.id, { candidate, inspection, dash: source });
        return ok(inspection);
      }
      const text = await fetchText(candidate.url, signal);
      const playlist = parseHls(text, candidate.url);
      const notes: string[] = [];
      let variants: Variant[];
      let length: Promise<number | undefined> = Promise.resolve(undefined);
      /** A master whose audio rendition has no end: a live stream, whatever the page's reloads say. */
      let liveAudio = false;
      if (playlist.kind === 'master') {
        const all = [...playlist.variants].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
        // A variant that is the stream's sound alone, listed beside the video ones for poor connections, is
        // never what a video download wants. A master of nothing else is an audio stream.
        const soundOnly = all.length > 0 && all.every(audioOnlyVariant);
        const sorted = soundOnly ? all : all.filter((v) => !audioOnlyVariant(v));
        // The length, for size estimates in the sheet: every rendition is as long as the others, so the
        // cheapest one is read, alongside the audio. A failure only leaves the length unknown.
        const cheapest = sorted[sorted.length - 1];
        if (cheapest && !candidate.live) length = mediaLength(cheapest.uri, allow, signal);
        // Each distinct audio playlist is read once, to tell whether it can be merged.
        const verdicts = new Map<string, ReturnType<typeof audioVerdict>>();
        const verdict = (uri: string) => {
          let p = verdicts.get(uri);
          if (!p) {
            p = audioVerdict(uri, allow, signal);
            verdicts.set(uri, p);
          }
          return p;
        };
        const found = await Promise.all(
          sorted.map(async (v, i): Promise<{ variant: Variant; note?: string; problem?: string; live?: boolean }> => {
            const variant: Variant = { id: `v${i}`, label: variantLabel(v), uri: v.uri, bandwidth: v.bandwidth, resolution: v.resolution, codecs: v.codecs };
            if (soundOnly) variant.audioOnly = true;
            const group = v.audio ? playlist.renditions.filter((r) => r.type === 'AUDIO' && r.groupId === v.audio) : [];
            const audio = mainRendition(group);
            // No URI: the main audio is in the variant's own segments, and renditions with a URI are other languages.
            if (!audio?.uri || soundOnly) return { variant };
            variant.audioGroup = audio.groupId;
            // Read even when the candidate looks live: that comes from counting reloads, and a page that
            // fetches a VOD master twice is not live. A live audio playlist says so itself, and is recorded
            // beside the video.
            const { problem, live } = await verdict(audio.uri);
            if (problem) return { variant, problem };
            // NAME, else the language by name (see parseHls): "+ English", never "+ en".
            const name = audio.name || 'audio';
            variant.label = `${variant.label} + ${name}`;
            variant.audioUri = audio.uri;
            variant.audioLabel = name;
            return { variant, live, note: group.length > 1 ? `Audio: ${name}, the stream's default track.` : undefined };
          }),
        );
        // A quality whose sound cannot be merged is not offered: the file would be a video without sound.
        const problems = [...new Set(found.flatMap((f) => (f.problem ? [f.problem] : [])))];
        variants = found.filter((f) => !f.problem).map((f) => f.variant);
        if (all.length === 0) return err('Master playlist has no variants.');
        if (variants.length === 0) return err(noSound(problems.join(' ')));
        for (const problem of problems) notes.push(`${problem} The qualities that use it are left out.`);
        for (const { note } of found) if (note && !notes.includes(note)) notes.push(note);
        liveAudio = found.some((f) => f.live);
        if (candidate.live || liveAudio) notes.push(LIVE_NOTE);
      } else {
        const variant: Variant = {
          id: 'v0',
          label: playlist.endList ? `${playlist.segments.length} segments · ${fmtDuration(playlist.totalDuration)} · ${playlist.container}` : `Live · ${playlist.container}`,
          uri: candidate.url,
        };
        variants = [variant];
        if (!playlist.endList) notes.push(LIVE_NOTE);
        if (playlist.segments.some((s) => s.key.method !== 'NONE' && s.key.method !== 'AES-128')) {
          notes.push(`Uses ${playlist.segments[0]!.key.method}, which looks like DRM. Download will fail.`);
        }
      }
      const inspection: Inspection =
        playlist.kind === 'master'
          ? {
              candidateId: candidate.id,
              kind: 'hls',
              variants,
              notes,
              children: [...playlist.variants.map((v) => v.uri), ...playlist.renditions.flatMap((r) => (r.uri ? [r.uri] : []))],
              ...(liveAudio ? { live: true } : {}),
            }
          : { candidateId: candidate.id, kind: 'hls', variants, notes, live: !playlist.endList, ...(playlist.endList ? { duration: playlist.totalDuration } : {}) };
      // A media playlist on its own may be half a stream: the video of one whose sound is in another playlist, or that sound.
      const tracks = playlist.kind === 'media' ? await loneTracks(playlist, allow, signal) : undefined;
      if (playlist.kind === 'media' && tracks) await this.pairLone(candidate, playlist, tracks, inspection, allow, signal);
      const seconds = await length;
      if (seconds) inspection.duration = seconds;
      this.keepInspection(candidate.id, { candidate, inspection, media: playlist.kind === 'media' ? playlist : undefined, tracks });
      return ok(inspection);
    } catch (e) {
      return err(describe(e));
    }
  }

  /**
   * A media playlist that carries one track only is half a stream when the
   * page never showed a master that lists both: its player still loads the
   * other half, which gets a row of its own. Here the two find each other
   * among the playlists inspected for the same tab, so the video row saves
   * both and the audio row folds under it (Inspection.pairedWith). Each
   * possible other half is read again first, since what its inspection kept
   * of a live playlist is old by now (see halves). A half without its other
   * says so in its notes.
   */
  private async pairLone(candidate: Candidate, playlist: MediaPlaylist, tracks: 'video' | 'audio', inspection: Inspection, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<void> {
    const want = tracks === 'video' ? 'audio' : 'video';
    // A playlist already under a master is that master's to save.
    const others = candidate.parentId
      ? []
      : [...this.inspections.values()]
          .filter((e) => e.candidate.id !== candidate.id && e.candidate.tabId === candidate.tabId && e.candidate.kind === 'hls' && !!e.media && e.tracks === want && originOf(e.candidate.url) === originOf(candidate.url))
          .sort((a, b) => b.at - a.at)
          .slice(0, MAX_HALVES);
    const matches: Inspected[] = [];
    for (const other of others) {
      const fresh = await readMedia(other.candidate.url, allow, signal);
      if (!fresh) continue;
      const pair = tracks === 'video' ? halves(playlist, candidate.url, fresh, other.candidate.url, others.length === 1) : halves(fresh, other.candidate.url, playlist, candidate.url, others.length === 1);
      if (pair) matches.push(other);
    }
    if (tracks === 'video') {
      if (matches[0]) return withAudio(inspection, matches[0].candidate.url);
      inspection.tracks = 'video';
      inspection.notes.push(VIDEO_ALONE);
      return;
    }
    inspection.tracks = 'audio';
    inspection.variants[0]!.audioOnly = true;
    if (!matches.length) return void inspection.notes.push(AUDIO_ALONE);
    // Every quality of the video the page has loaded takes this sound.
    for (const video of matches) withAudio(video.inspection, candidate.url);
    inspection.pairedWith = matches[0]!.candidate.id;
  }

  /**
   * Read an MPD into variants: one per video representation, highest
   * bandwidth first, each with the chosen audio merged in. An MPD without
   * video gives one variant per audio representation. Representations that
   * use DRM, name no init segment, or whose SegmentBase index cannot be read
   * are left out with a note. The MPD is refused when no video is left (no
   * audio, for an audio only MPD), or when every audio representation uses
   * DRM. SegmentBase indexes are read here, so a download needs nothing more
   * than the MPD text again (see DashSource). A dynamic MPD gives the same
   * variants, to record: its segment windows are worked out on the server's
   * clock, read from the MPD's UTCTiming, and the recorder reads the MPD again
   * as it goes.
   */
  private async inspectDash(candidate: Candidate, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<{ inspection: Inspection; source: DashSource }> {
    const text = await fetchText(candidate.url, signal);
    const readAt = Date.now();
    let manifest = parseMpd(text, candidate.url);
    const live = manifest.type === 'dynamic';
    let offset = 0;
    if (live) {
      offset = await clockOffset(manifest.live?.utcTiming ?? [], candidate.url, allow, signal);
      // Which segments are out follows the clock, so read the windows again on the server's.
      if (offset) manifest = parseMpd(text, candidate.url, Date.now() + offset * 1000);
    }
    if (!manifest.video.length && !manifest.audio.length) throw new Error(manifest.notes.join(' ') || 'The MPD lists no video or audio Magpie can download.');
    const notes = [...manifest.notes];
    const audioOnly = manifest.video.length === 0;

    // DRM: a ladder can protect its HD representations and leave SD clear, so only the protected ones go.
    // Every video protected refuses the MPD, and so does every audio: a clear video with no sound is not what was asked for.
    const drm = [...manifest.video, ...manifest.audio].filter((r) => r.encrypted);
    let video = manifest.video.filter((r) => !r.encrypted);
    let audio = manifest.audio.filter((r) => !r.encrypted);
    if ((!audioOnly && !video.length) || (manifest.audio.length && !audio.length)) throw new Error(DRM_MPD);
    if (drm.length) notes.push(leftOut(drm, 'DRM protected, which Magpie does not download'));

    // An fMP4 representation without an init segment cannot be written, alone or merged; say so now, not when the download fails.
    const noInit = [...video, ...audio].filter(lacksInit);
    if (noInit.length) {
      notes.push(leftOut(noInit, 'no initialization segment, which an fMP4 download needs'));
      video = video.filter((r) => !noInit.includes(r));
      audio = audio.filter((r) => !noInit.includes(r));
    }

    const indexed: Record<string, MediaPlaylist> = {};
    if (!live) {
      // SegmentBase: the segment list is in the file's sidx, which the MPD only points at. Inspect runs on
      // sight, so one representation whose file is gone or whose server ignores Range drops out alone.
      // Representations that failed for the same reason share one note, keyed by its wording for one.
      const failed = new Map<string, { why: Why; reps: DashRepresentation[] }>();
      const load = async (reps: DashRepresentation[]): Promise<DashRepresentation[]> => {
        const results = await Promise.allSettled(reps.map((rep) => loadIndex(rep, allow, signal)));
        return reps.filter((rep, i) => {
          const r = results[i]!;
          if (r.status === 'fulfilled') {
            if (r.value) indexed[repKey(rep)] = r.value;
            return true;
          }
          const why = indexProblem(r.reason);
          const key = typeof why === 'string' ? why : why(false);
          failed.set(key, { why, reps: [...(failed.get(key)?.reps ?? []), rep] });
          return false;
        });
      };
      video = await load(video);
      if (audioOnly) audio = await load(audio);
      else {
        // Only the audio that is merged is read: the choice, then the next choice while indexes fail.
        let pool = audio;
        let picked: DashRepresentation | undefined;
        while (!picked && pool.length) {
          const pick = chooseAudio({ ...manifest, audio: pool })!;
          picked = (await load([pick]))[0];
          pool = pool.filter((r) => r !== pick);
        }
        audio = picked ? [picked] : [];
      }
      for (const { why, reps } of failed.values()) notes.push(leftOut(reps, why));
    }
    if (audioOnly ? !audio.length : !video.length) throw new Error(notes.join(' ') || 'No representation in the MPD can be downloaded.');
    // The MPD has sound and none of it can be used: a video without it is not what was asked for.
    if (!audioOnly && manifest.audio.length && !audio.length) throw new Error(noSound([...notes, DASH_NO_AUDIO].join(' ')));

    // The merged audio, or the first variant of an audio only MPD.
    const chosen = chooseAudio({ ...manifest, audio });
    const merge = audioOnly ? undefined : chosen;
    // An audio only MPD offers every audio representation, the chosen one first.
    const reps = audioOnly ? [...(chosen ? [chosen] : []), ...audio.filter((r) => r !== chosen)] : video;
    const used = merge ? [...reps, merge] : reps;
    if (live) {
      // A live stream grows by new segments, which a SegmentBase file and its one sidx cannot list.
      if (used.some((r) => r.segmentBase)) throw new Error(LIVE_SEGMENT_BASE);
      const ts = used.find((r) => r.media?.container === 'ts');
      if (ts) throw new Error(liveTs(ts.type));
    }

    const audioName = merge?.lang && merge.lang !== 'und' ? languageName(merge.lang) : 'audio';
    const variants: Variant[] = [];
    const picks: DashSource['picks'] = {};
    let merged = false;
    reps.forEach((rep, i) => {
      if (!rep.media) return;
      const id = `${audioOnly ? 'a' : 'v'}${i}`;
      // Either side may be fMP4 or MPEG-TS; downloadPair turns MPEG-TS into fragments of its own.
      const withAudio = !!merge?.media && !rep.muxed;
      merged ||= withAudio;
      variants.push({
        id,
        label: withAudio ? `${videoLabel(rep)} + ${audioName}` : videoLabel(rep),
        uri: firstUri(rep) ?? candidate.url,
        bandwidth: rep.bandwidth,
        resolution: rep.width && rep.height ? `${rep.width}x${rep.height}` : undefined,
        codecs: rep.codecs,
        audioUri: withAudio ? firstUri(merge!) : undefined,
        audioLabel: withAudio ? audioName : undefined,
        audioOnly: audioOnly || undefined,
      });
      picks[id] = { main: repKey(rep), audio: withAudio ? repKey(merge!) : undefined };
    });
    if (!variants.length) throw new Error(notes.join(' ') || 'No representation in the MPD has segments.');
    if (merged && new Set(manifest.audio.map((r) => r.setIndex)).size > 1) {
      notes.push(`Audio: ${audioName}, the stream's default track.`);
    }
    if (live) notes.push(LIVE_NOTE);
    // Fold rules of every representation, used or not: the player may fetch any of them, protected ones included.
    const children = [...new Set([...manifest.video, ...manifest.audio].flatMap((r) => r.fold))];
    const inspection: Inspection = { candidateId: candidate.id, kind: 'dash', variants, notes, children };
    if (live) inspection.live = true;
    else if (manifest.duration) inspection.duration = manifest.duration;
    return { inspection, source: { text, url: candidate.url, at: readAt, clockOffset: offset, indexed, picks } };
  }

  async start(candidate: Candidate, variantId: string): Promise<Result<Job>> {
    let entry = this.inspections.get(candidate.id);
    // The variant the sheet showed, to find again by its label if the manifest is read again and its ladder changed.
    const shown = entry?.inspection.variants.find((v) => v.id === variantId);
    if (!entry || staleInspection(entry, candidate)) {
      const r = await this.inspect(candidate);
      if (r.ok) entry = this.inspections.get(candidate.id)!;
      // An inspection that is only old still names this manifest, and run() reads an HLS playlist (or an old MPD)
      // again anyway, so a failed read (a network blip) keeps it. A live MPD's window has moved on since, and a
      // new URL is another manifest.
      else if (!entry || entry.candidate.url !== candidate.url || (candidate.kind === 'dash' && entry.inspection.live)) return r;
    }
    const picked = pickVariant(entry.inspection.variants, shown, variantId);
    if (!picked.ok) return picked;
    const variant = picked.value;

    const job: Job = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      candidateId: candidate.id,
      title: candidate.pageTitle || candidate.url,
      filename: candidate.saveAs ?? buildFilename(candidate.pageTitle, candidate.kind, variant.audioOnly ? 'audio' : undefined, candidate.mime, candidate.url, variant.label),
      url: variant.uri,
      pageUrl: candidate.pageUrl,
      kind: candidate.kind,
      variantLabel: variant.label,
      ...(shorterSide(variant.resolution) || candidate.info?.height ? { height: shorterSide(variant.resolution) || candidate.info?.height } : {}),
      ...(variant.bandwidth && entry.inspection.duration ? { sizeEstimate: Math.round((variant.bandwidth / 8) * entry.inspection.duration) } : {}),
      state: 'queued',
      segmentsTotal: 0,
      segmentsDone: 0,
      bytes: 0,
      startedAt: Date.now(),
      thumb: candidate.thumb,
    };
    if (candidate.group) {
      const { id, index, total, candidateId } = candidate.group;
      job.group = { id, index, total, candidateId };
    }
    let dash: DashPlan | undefined;
    if (entry.dash) {
      try {
        dash = dashPlan(entry.dash, variant.id);
      } catch (e) {
        return err(describe(e));
      }
    }
    if (dash?.live) {
      // A dynamic MPD is known to be live before the job runs (a live HLS playlist only once run() reads it).
      job.live = true;
      job.filename = withTimestamp(job.filename, new Date());
    }
    this.jobs.set(job.id, job);
    this.queue.push({ job, candidate, variant, media: entry.media, dash });
    this.pump();
    return ok(job);
  }

  /** Start queued jobs, oldest first, while there are free slots. A job known to be live starts at once. */
  private pump(): void {
    // Live recordings run until Stop and move at the stream's own pace, so they do not hold a slot.
    const busy = () => [...this.running.values()].filter((r) => !r.job.live).length;
    for (;;) {
      const i = busy() < this.maxConcurrent ? 0 : this.queue.findIndex((q) => q.job.live);
      if (i < 0 || i >= this.queue.length) break;
      const { job, candidate, variant, media, dash } = this.queue.splice(i, 1)[0]!;
      const abort = new AbortController();
      const stop = new StopFlag();
      this.running.set(job.id, { job, abort, stop });
      job.queuePosition = undefined;
      job.state = 'inspecting';
      void this.run(job, candidate, variant, media, dash, abort.signal, stop).finally(() => {
        this.running.delete(job.id);
        // The last job of a post's group to end, however it ended, takes the group's counter with it.
        const g = candidate.group?.id;
        if (g && ![...this.jobs.values(), ...this.queue.map((q) => q.job)].some((j) => j.id !== job.id && j.group?.id === g)) this.groups.delete(g);
        this.pump();
      });
    }
    this.queue.forEach((q, i) => (q.job.queuePosition = i + 1));
    this.emit();
  }

  private async run(job: Job, candidate: Candidate, variant: Variant, prefetched: MediaPlaylist | undefined, dash: DashPlan | undefined, signal: AbortSignal, stop: StopFlag) {
    // A stream is put together here, as fragmented MP4, and saved as a plain one. A file is saved as the server has it.
    const indexed = () => (job.kind === 'file' ? null : new SampleIndex());
    let out = new OutputFile(`${job.id}.bin`, indexed());
    let part = 1;
    /** Bytes in parts already saved, so job.bytes keeps counting across parts. */
    let savedBytes = 0;
    /** Length in seconds for the archive, when known. */
    let secs: number | undefined;
    try {
      await this.platform.setHeaderRule(new URL(variant.uri).host, candidate.referer || candidate.pageUrl, originOf(candidate.pageUrl));
      await out.open();
      const write = (chunk: Uint8Array) => out.append(chunk).then(() => void (job.bytes = savedBytes + out.bytes));
      const liveOutput: LiveOutput = {
        current: () => out,
        nextPart: async () => {
          await this.save(out, withPart(job.filename, part), job.id);
          savedBytes += out.bytes;
          part++;
          out = new OutputFile(`${job.id}.${part}.bin`, indexed());
          await out.open();
        },
      };

      if (job.kind === 'file') {
        job.state = 'downloading';
        job.segmentsTotal = 1;
        this.emit();
        await streamFile(
          variant.uri,
          write,
          signal,
          (b) => {
            job.bytes = b;
            this.emitThrottled();
          },
          (total) => {
            job.bytesTotal = total;
            this.emit();
          },
        );
        job.segmentsDone = 1;
      } else if (job.kind === 'dash' && dash?.live) {
        // A dynamic MPD: start() made this a live job, and the recorder reads the MPD on its own schedule.
        job.state = 'downloading';
        this.emit();
        await this.recordLiveDash(candidate.url, dash.live, liveOutput, write, job, candidate, signal, stop);
        secs = job.duration;
      } else if (job.kind === 'dash') {
        // start() parsed the MPD text the inspection kept, so a fresh inspection is not fetched again. One that
        // waited in the queue past INSPECTION_MAX_AGE may name segment URLs whose signatures have expired.
        if (dash && Date.now() - dash.readAt > INSPECTION_MAX_AGE) {
          job.state = 'inspecting';
          this.emit();
          dash = await this.freshDashPlan(candidate, variant);
        }
        if (!dash) throw new Error('This DASH stream has nothing to download; open it again.');
        const { main, audio } = dash;
        if (main.media.segments.length === 0) throw new Error('The representation has no segments');
        job.segmentsTotal = main.media.segments.length;
        job.state = 'downloading';
        this.emit();
        if (audio) {
          const saved = await this.downloadPair(main, audio, write, job, candidate, signal);
          // A last segment that did not exist shortens the file; the joined init went out with the listed length.
          if (saved.init && saved.duration !== main.media.totalDuration) await out.overwriteStart(patchDurations(saved.init, saved.duration));
          secs = saved.duration;
        } else {
          await this.allowTracks(candidate, [main]);
          secs = await this.downloadHls(main.media, write, job, signal, { lastOptional: main.lastOptional, drm: true });
        }
      } else {
        job.state = 'inspecting';
        this.emit();
        // A live playlist from the inspection is stale by now; fetch the current one.
        let media = prefetched?.endList && variant.uri === candidate.url ? prefetched : undefined;
        if (!media) {
          const text = await fetchText(variant.uri, signal);
          const parsed = parseHls(text, variant.uri);
          if (parsed.kind !== 'media') throw new Error('Variant pointed at another master playlist');
          media = parsed;
        }
        // A stream whose sound is in a playlist of its own is saved with it, or not at all.
        const audio = variant.audioUri ? await this.audioPlaylist(variant.audioUri, media, candidate, signal) : null;
        if (!media.endList) {
          job.live = true;
          job.filename = withTimestamp(job.filename, new Date());
          job.state = 'downloading';
          this.pump();
          if (audio) await this.recordLivePair(variant, { video: media, audio }, liveOutput, write, job, candidate, signal, stop);
          else await this.recordLive(variant, media, liveOutput, write, job, candidate, signal, stop);
          secs = job.duration;
        } else {
          if (media.segments.length === 0) throw new Error('Playlist has no segments');
          await this.platform.setHeaderRule(new URL(media.segments[0]!.uri).host, candidate.referer || candidate.pageUrl, originOf(candidate.pageUrl));
          job.segmentsTotal = media.segments.length;
          job.state = 'downloading';
          this.emit();
          if (audio) {
            secs = (await this.downloadPair({ media }, { media: audio }, write, job, candidate, signal)).duration;
          } else {
            await this.downloadHls(media, write, job, signal);
            secs = media.totalDuration;
          }
        }
      }

      job.state = 'saving';
      this.emit();
      // A recording that ended right after a part was saved leaves an empty last part.
      if (part > 1 && out.bytes === 0) await out.abort();
      else {
        const saved = await this.save(out, part > 1 ? withPart(job.filename, part) : job.filename, job.id);
        // The sample tables a plain MP4 ends with are part of the file's size.
        job.bytes = savedBytes + out.bytes;
        if (job.kind === 'file' && !candidate.mime.startsWith('image/')) secs = await mp4Duration(saved.file);
      }
      // The job stays 'saving' until history has the entry, then leaves the list:
      // the file is in the browser's downloads, and the record, if any, is in history.
      // A recording saved in parts is listed under its first part.
      await this.archive(job, part > 1 ? withPart(job.filename, 1) : job.filename, candidate, secs);
      this.jobs.delete(job.id);
      this.emit();
    } catch (e) {
      await out.abort();
      // A group with a file that failed or was cancelled never completes; its post stays new, so it can be saved again.
      if (candidate.group) this.groups.delete(candidate.group.id);
      // Cancelled: the job already left the list. Failed: it stays, with the reason.
      if (!signal.aborted) {
        job.state = 'error';
        job.error = describe(e);
        job.finishedAt = Date.now();
      }
      this.emit();
    }
  }

  /**
   * The plan for `variant` from a new inspection of the MPD, for a download
   * that starts long after its inspection. The variant is found again by its
   * label, so a ladder that changed meanwhile cannot swap the quality.
   */
  private async freshDashPlan(candidate: Candidate, variant: Variant): Promise<DashPlan> {
    const r = await this.inspect(candidate);
    if (!r.ok) throw new Error(r.error);
    const entry = this.inspections.get(candidate.id);
    const again = entry?.inspection.variants.find((v) => v.label === variant.label);
    const plan = again && entry?.dash ? dashPlan(entry.dash, again.id) : undefined;
    if (!plan) throw new Error('The MPD no longer lists this quality; open it again.');
    return plan;
  }

  /**
   * The audio rendition playlist to merge with `video`. When the pair cannot
   * be merged, or the playlist does not load, the job fails with the reason,
   * in the words inspect uses: a video without its sound is never saved.
   */
  private async audioPlaylist(uri: string, video: MediaPlaylist, candidate: Candidate, signal: AbortSignal): Promise<MediaPlaylist> {
    const { media, problem } = await readAudio(uri, this.hostRules(candidate), signal, video);
    if (!media) throw new Error(noSound(problem ?? AUDIO_EMPTY));
    return media;
  }

  /**
   * Move a finished download to the archive. False when the archive is off or
   * did not answer. Never throws: the file is saved, so nothing here may send
   * the job down the error path that deletes it.
   */
  private async archive(job: Job, filename: string, candidate: Candidate, secs: number | undefined): Promise<boolean> {
    try {
      const g = candidate.group;
      if (!g) return await this.platform.archive(makeEntry({ ...job, filename }, candidate, secs));
      // One file of a post: the post goes to history once, when its last file is saved, under its folder.
      const done = (this.groups.get(g.id) ?? 0) + 1;
      // The group's other jobs learn the count, so the Downloads row can say "3 of 20 files saved".
      for (const j of this.jobs.values()) if (j.group?.id === g.id) j.group.saved = done;
      if (done < g.total) {
        this.groups.set(g.id, done);
        return false;
      }
      this.groups.delete(g.id);
      const file = g.total > 1 ? filename.slice(0, filename.lastIndexOf('/')) : filename;
      return await this.platform.archive(makeEntry({ id: g.id, filename: file, finishedAt: Date.now() }, g.post, undefined, g.total));
    } catch {
      return false;
    }
  }

  /** Hand a finished file to the browser's downloads and drop our copy once it has had time to read it. */
  private async save(out: OutputFile, filename: string, jobId: string): Promise<{ id: number | undefined; file: File }> {
    const file = await out.finish();
    const blobUrl = URL.createObjectURL(file);
    let id: number | undefined;
    try {
      id = await this.platform.saveBlob(blobUrl, filename, jobId);
    } catch (e) {
      // The browser refused the name or the save. Without this a Firefox in memory file would stay in RAM.
      URL.revokeObjectURL(blobUrl);
      throw e;
    }
    const release = () => {
      URL.revokeObjectURL(blobUrl);
      void OutputFile.remove(out.name);
    };
    // A file held in memory goes as soon as the browser has written it out; an OPFS file gets five minutes.
    if (out.inMemory && id !== undefined && this.platform.whenSaved) void this.platform.whenSaved(id).then(release);
    else setTimeout(release, 5 * 60 * 1000);
    return { id, file };
  }

  /**
   * Download one playlist into the file and return the seconds saved. `drm`
   * refuses an encrypted init (DASH, where the MPD may not say so), and
   * `lastOptional` skips a last segment that does not exist (see Track).
   */
  private async downloadHls(media: MediaPlaylist, write: Write, job: Job, signal: AbortSignal, opts: { lastOptional?: boolean; drm?: boolean } = {}): Promise<number> {
    const track: Track = { media, lastOptional: opts.lastOptional };
    const initFor = initLoader(signal);
    const pool = orderedPool(
      media.segments.length,
      PARALLEL,
      WINDOW,
      async (i) => {
        const seg = media.segments[i]!;
        const [raw, init] = await Promise.all([
          fetchBytes(seg.uri, { signal, byteRange: seg.byteRange }).catch((e: unknown) => {
            if (missingLast(track, i, e)) return null;
            throw e;
          }),
          initFor(seg),
        ]);
        if (!raw) return null;
        const data = await decryptSegment(raw, seg.key, seg.sequence, signal);
        return { data, init };
      },
      signal,
    );

    let sink: Sink | null = null;
    let checked: Uint8Array | null = null;
    let duration = media.totalDuration;
    for (let i = 0; i < media.segments.length; i++) {
      const got = await pool.next();
      if (!got) {
        job.segmentsTotal--;
        duration -= media.segments[i]!.duration;
        continue;
      }
      const { data, init } = got;
      if (opts.drm && init && init !== checked) {
        if (isEncrypted(init)) throw new Error(DRM_INIT);
        checked = init;
      }
      // After an EXT-X-DISCONTINUITY the file carries on at the playlist time, as a player plays it.
      if (sink && media.segments[i]!.discontinuity) await sink.discontinuity(media.segments[i]!.start);
      sink ??= sinkFor(media.container, data, write, media.totalDuration);
      await sink.push(data, init);
      job.segmentsDone = i + 1;
      this.emitThrottled();
    }
    job.state = 'muxing';
    this.emit();
    await sink?.flush();
    return duration;
  }

  /**
   * What a merge of a video and a separate audio stream writes with: the
   * Merger, set up with each side's container and init segment. An fMP4 init
   * goes into the joined init. An MPEG-TS one (a DASH Initialization or an HLS
   * EXT-X-MAP holding the PAT and PMT) goes in front of every segment. The
   * init's bytes tell which it is (see initContainer).
   */
  private async pairRig(sides: Record<Side, { container: Container; map: InitRef | null }>, write: Write, durationSec: number, candidate: Candidate, signal: AbortSignal): Promise<PairRig> {
    const allow = this.hostRules(candidate);
    const [videoInit, audioInit] = await Promise.all(
      SIDES.map(async (side) => {
        const map = sides[side].map;
        if (!map) return null;
        await allow(map.uri);
        return fetchBytes(map.uri, { signal, byteRange: map.byteRange });
      }),
    );
    const fetched: Record<Side, Uint8Array | null> = { video: videoInit ?? null, audio: audioInit ?? null };
    const containers = {} as Record<Side, Container>;
    const inits: Partial<Record<Side, Uint8Array>> = {};
    const used: Partial<Record<Side, UsedInit>> = {};
    for (const side of SIDES) {
      const init = fetched[side];
      containers[side] = initContainer(init, sides[side].container);
      if (init) used[side] = { key: mapKey(sides[side].map!), bytes: init };
      if (containers[side] !== 'fmp4') continue;
      if (!init) throw new Error(`The ${side} has no init segment, so it cannot be merged`);
      if (isEncrypted(init)) throw new Error(DRM_INIT);
      inits[side] = init;
    }
    return {
      merger: new Merger(write, durationSec, containers, inits),
      containers,
      prefix: { video: containers.video === 'ts' ? fetched.video : null, audio: containers.audio === 'ts' ? fetched.audio : null },
      used,
    };
  }

  /**
   * Download a video and a separate audio stream into one file. Each side is
   * fMP4 with one init segment, or MPEG-TS, which goes through a
   * tsTrackProducer of its own (see Merger); mixed pairs work the same way.
   * Each side has its own pool, and fragments go out by playlist time (see
   * mergePass). After an EXT-X-DISCONTINUITY the file carries on at the
   * playlist time, as a player plays it (see Merger.cut). Progress counts
   * video segments only; audio is a few percent of the bytes. Returns the
   * seconds of video saved and the init written at offset 0.
   */
  private async downloadPair(video: Track, audio: Track, write: Write, job: Job, candidate: Candidate, signal: AbortSignal): Promise<{ duration: number; init: Uint8Array | null }> {
    const tracks: Record<Side, Track> = { video, audio };
    const listed = {} as Record<Side, Container>;
    for (const side of SIDES) {
      const segs = tracks[side].media.segments;
      if (!segs.length) throw new Error(`The ${side} playlist has no segments`);
      listed[side] = pairContainer(tracks[side].media);
      if (listed[side] === 'fmp4' && segs.some((s) => !s.map)) throw new Error(`The ${side} has no init segment, so it cannot be merged`);
      // The joined init is written once, at the start of the file.
      if (initKeys(segs).size > 1) throw new Error(`The ${side} switches to another init segment partway through, which a merged file cannot follow`);
    }
    await this.allowTracks(candidate, [video, audio]);
    const { merger, prefix } = await this.pairRig(
      { video: { container: listed.video, map: video.media.segments[0]!.map }, audio: { container: listed.audio, map: audio.media.segments[0]!.map } },
      write,
      video.media.totalDuration,
      candidate,
      signal,
    );
    const fetch = (s: Side) => pairFetch(tracks[s].media.segments, prefix[s], (i, e) => missingLast(tracks[s], i, e));
    let duration = video.media.totalDuration;
    const after = (s: Side, index: number, pushed: boolean) => {
      if (s === 'video') {
        if (pushed) job.segmentsDone = index + 1;
        else {
          job.segmentsTotal--;
          duration -= video.media.segments[index]!.duration;
        }
      }
      this.emitThrottled();
    };
    // Each stretch of one clock, counted from the side's first segment: a discontinuity before that one changes nothing.
    const stretch = (s: Side) => {
      const segs = tracks[s].media.segments;
      return segs.map((seg) => (seg.epoch ?? 0) - (segs[0]!.epoch ?? 0));
    };
    const stretches: Record<Side, number[]> = { video: stretch('video'), audio: stretch('audio') };
    const count = (s: Side) => stretches[s].at(-1)! + 1;
    if (count('video') === count('audio')) {
      // The two sides change clocks together, as HLS asks: one pass per stretch, and both carry on from one place.
      for (let n = 0; n < count('video'); n++) {
        const pass: Partial<Record<Side, PassSide>> = {};
        const from: Record<Side, number> = { video: 0, audio: 0 };
        for (const s of SIDES) {
          from[s] = stretches[s].indexOf(n);
          const to = stretches[s].lastIndexOf(n) + 1;
          if (from[s] < 0) continue;
          const all = fetch(s);
          const base = from[s];
          pass[s] = { segments: tracks[s].media.segments.slice(base, to), fetch: (i, sig) => all(base + i, sig) };
        }
        if (n > 0) await merger.cut(Math.min(...SIDES.flatMap((s) => (pass[s] ? [pass[s]!.segments[0]!.start] : []))));
        await mergePass(merger, pass, signal, { after: (s, index, pushed) => after(s, from[s] + index, pushed) });
      }
    } else {
      // One side changes clocks where the other does not: each carries on at the playlist time by itself.
      const side = (s: Side): PassSide => {
        const segments = tracks[s].media.segments;
        return { segments, fetch: fetch(s), cuts: new Map(segments.flatMap((seg, i): [number, number][] => (i > 0 && seg.discontinuity ? [[i, seg.start]] : []))) };
      };
      await mergePass(merger, { video: side('video'), audio: side('audio') }, signal, { after });
    }
    job.state = 'muxing';
    this.emit();
    await merger.finish();
    return { duration, init: merger.firstInit };
  }

  /**
   * Record a live stream whose sound is in a playlist of its own, into one
   * file with both. The two playlists are reloaded together every target
   * duration, and what is new on each goes through the same merge as a
   * download (mergePass), ordered by where each segment lands in the file by
   * the playlists' count. The video starts LIVE_LEAD_IN back and the audio at
   * the segment that plays with it (pairStart); their fragments' own
   * timestamps keep them in step from there.
   *
   * A change of clock (an EXT-X-DISCONTINUITY, numbering that starts over, a
   * stream found again at another address) is a cut: the side that reaches
   * it waits a little for the other to reach its own, and both carry on from
   * the end of what is written, anchored together (Merger.cut). A side whose
   * other never gets there carries on alone. A new init segment starts a new
   * part, a file of its own, since one file has one joined init. Playlists
   * that fail to load or stop growing are looked for at the stream's current
   * address, as in recordLive, and so is a side whose playlist answers but
   * whose segments are all refused. Hold both tracks during recovery and
   * re-anchor them together when the stream returns.
   */
  private async recordLivePair(variant: Variant, first: Record<Side, MediaPlaylist>, output: LiveOutput, write: Write, job: Job, candidate: Candidate, signal: AbortSignal, stop: StopFlag) {
    const allow = this.hostRules(candidate);
    const url: Record<Side, string> = { video: variant.uri, audio: variant.audioUri! };
    const media: Record<Side, MediaPlaylist> = { ...first };
    const recovery = new LiveRecovery(job, this.live, () => this.emit(), signal, stop);
    const begin = pairStart(media.video, media.audio, LIVE_LEAD_IN);
    /** The sequence number each side fetches next. */
    const next: Record<Side, number> = { video: begin.video.next, audio: begin.audio.next };
    /**
     * Where each side's next segment starts, in seconds since the recording
     * began, by the playlists' count of durations: what orders the two sides
     * in the file, and where a cut carries on from. The fragments' own
     * timestamps place them; this only has to be near.
     */
    const pos: Record<Side, number> = { video: begin.video.at, audio: begin.audio.at };
    /** The last segment each side has dealt with (written or missed). */
    const last: Partial<Record<Side, HlsSegment>> = {};
    /** The side has had a segment on its current clock, so a discontinuity before its next one is a change. */
    const running: Record<Side, boolean> = { video: false, audio: false };
    /** The side's next segment starts on another clock whatever its tags say: its numbering started over, or it was found at another address. */
    const jump: Record<Side, boolean> = { video: false, audio: false };
    /** Since when a side has waited at a change for the other side to reach its own. */
    const held: Partial<Record<Side, number>> = {};
    /** Since when each side's playlist has failed to load, while it does. */
    const failing: Partial<Record<Side, number>> = {};
    /** The first segment each side couldn't get, and in how many passes. Retried before anything is skipped (see skipHole). */
    const missed: Partial<Record<Side, { sequence: number; times: number }>> = {};
    /** The playlist each side's last written segment came from (see pendingLive). */
    const known: Partial<Record<Side, MediaPlaylist>> = {};
    let rig: PairRig | null = null;
    /**
     * The next pass that has both sides begins them together (PassHooks.trim): at the start, and after a
     * change of clock both sides share, where the two windows may begin at different moments again.
     */
    let align = true;
    /**
     * The two sides were cut together where their windows may begin at different moments (a hole, a stream found
     * again), so `pos` says nothing about how they lie against each other until PassHooks.trim has lined them up.
     */
    let adrift = false;
    /** The init each side's segments list now, which a new part is set up with. */
    const maps: Record<Side, InitRef | null> = { video: null, audio: null };
    /** `pos` at the start of the current part, and the seconds of video in it. */
    let partStart = 0;
    let partDuration = 0;
    /** Nothing is written into the current part yet, so where it starts can still move. */
    let empty = true;
    let relocatedAt = 0;
    let finalPass = false;
    /** Reloads since the video ended while the audio has not said so. */
    let afterEnd = 0;
    /** Why the recording ended early, if it did. */
    let why: string | undefined;
    job.duration = 0;
    const loadInit = async (map: InitRef) => {
      await allow(map.uri);
      return recovery.init(map);
    };
    const loads = async (seg: HlsSegment) => {
      try {
        await allow(seg.uri);
        await fetchBytes(seg.uri, { signal: recovery.requestSignal, byteRange: seg.byteRange, retries: 0 });
        return true;
      } catch (e) {
        if (signal.aborted) throw e;
        return false;
      }
    };
    /**
     * Carry on past segments of `s` the server lists but no longer has, at the
     * first one after them that loads. Both sides skip the same stretch. When
     * the newest ones are refused too, it is the address that went bad and not
     * a hole, so nothing is skipped: another address may still have them all.
     */
    const skipHole = async (s: Side, pending: Record<Side, HlsSegment[]>) => {
      const list = pending[s];
      if (!(await Promise.all(list.slice(1).slice(-2).map(loads))).some(Boolean)) return;
      // From the missed one on: when that loads by now there is no hole.
      let to = -1;
      for (let i = 0; i < list.length && to < 0; i += PARALLEL) {
        const good = (await Promise.all(list.slice(i, i + PARALLEL).map(loads))).indexOf(true);
        if (good >= 0) to = i + good;
      }
      if (to <= 0) return;
      const drop = (side: Side, count: number) => {
        if (!count) return;
        last[side] = pending[side][count - 1]!;
        pending[side] = pending[side].slice(count);
        next[side] = pending[side][0]?.sequence ?? last[side]!.sequence + 1;
      };
      // The other side goes along by the playlists' count, short of the last segment, which the timestamps decide (PassHooks.trim).
      const o: Side = s === 'video' ? 'audio' : 'video';
      const until = pos[s] + list.slice(0, to).reduce((sum, seg) => sum + seg.duration, 0);
      let at = pos[o];
      const along = pending[o].findIndex((seg) => (at += seg.duration) > until - seg.duration);
      drop(s, to);
      drop(o, along < 0 ? Math.max(0, pending[o].length - 1) : along);
      delete missed[s];
      jump.video = jump.audio = true;
      job.note = LIVE_GAP;
    };
    const setUp = async () => this.pairRig({ video: { container: pairContainer(media.video), map: maps.video }, audio: { container: pairContainer(media.audio), map: maps.audio } }, write, 0, candidate, signal);
    // The init went out before the length was known; give it the part's span.
    const finishPart = async () => {
      if (!rig) return;
      await rig.merger.finish();
      const init = rig.merger.firstInit;
      if (init && partDuration) await output.current().overwriteStart(patchDurations(init, partDuration));
    };

    for (;;) {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (stop.requested && recovery.active) break;
      const target = (media.video.targetDuration || 2) * 1000;
      const holdMs = Math.max(this.live.holdMs, 3 * target);
      // What each side lists that is new.
      const pending = {} as Record<Side, HlsSegment[]>;
      for (const s of SIDES) {
        const listed = pendingLive(media[s], next[s], last[s], recovery.active, known[s]);
        if (listed.length && listed[0]!.sequence < next[s]) {
          jump[s] = true;
          job.note = LIVE_RESTARTED;
        }
        if (listed.length && listed[0]!.sequence > next[s] && last[s] && !jump[s]) {
          // The old window is gone. Close the hole on both tracks together.
          job.note = LIVE_GAP;
          jump.video = jump.audio = true;
        }
        if (listed.length) next[s] = listed[0]!.sequence;
        pending[s] = listed;
      }
      for (const s of SIDES) {
        const hole = missed[s];
        if (hole && hole.times >= 2 && pending[s].length > 1 && pending[s][0]!.sequence === hole.sequence) await skipHole(s, pending);
      }
      const news = pending.video.length + pending.audio.length > 0;
      let blocked = failing.video !== undefined || failing.audio !== undefined;
      if (recovery.active || (jump.video && jump.audio)) {
        if (!pending.video.length || !pending.audio.length) blocked = true;
        else if (job.segmentsDone) jump.video = jump.audio = true;
      }

      if (!rig && pending.video.length && pending.audio.length) {
        for (const s of SIDES) maps[s] = pending[s][0]!.map;
        rig = await setUp();
      }
      // A segment that lists another init than the part was set up with: the same bytes under a new name carry on,
      // other bytes start a new part there, and one that cannot be read is asked for again next time.
      const newInit: Partial<Record<Side, number>> = {};
      for (const s of rig && !blocked ? SIDES : []) {
        const used = rig!.used[s];
        if (!used) continue;
        for (const seg of pending[s]) {
          if (!seg.map) continue;
          const state = await initState(used, seg.map, loadInit);
          if (state === 'same') continue;
          if (state === 'changed') newInit[s] = seg.sequence;
          else {
            recovery.lost(s);
            blocked = true;
          }
          break;
        }
      }

      /** The first pending segment of a side that cannot follow the one before it: it is on another clock, or lists another init. */
      const edge = (s: Side): { at: number; part: boolean } | null => {
        for (const [i, seg] of pending[s].entries()) {
          if (newInit[s] === seg.sequence) return { at: i, part: true };
          if ((i === 0 && jump[s]) || (seg.discontinuity && (i > 0 || running[s]))) return { at: i, part: false };
        }
        return null;
      };
      const writePass = async (lists: Record<Side, HlsSegment[]>) => {
        const current = rig!.merger;
        const pass: Partial<Record<Side, PassSide>> = {};
        for (const s of SIDES) {
          const list = lists[s];
          if (!list.length) continue;
          for (const seg of list) {
            await allow(seg.uri);
            if (seg.key.uri) await allow(seg.key.uri);
          }
          let at = pos[s];
          const placed = list.map((seg) => {
            const segment = { ...seg, start: at };
            at += seg.duration;
            return segment;
          });
          // Retry network failures with the next playlist. Decrypt and other errors still end the job.
          const fetch = pairFetch(list, rig!.prefix[s], (_, e) => !signal.aborted && (e instanceof HttpError || e instanceof TypeError));
          pass[s] = { segments: placed, fetch: recovery.fetch(fetch) };
        }
        const dealt = (s: Side, index: number) => {
          const seg = lists[s][index]!;
          next[s] = seg.sequence + 1;
          last[s] = seg;
          pos[s] += seg.duration;
          pending[s] = pending[s].filter((x) => x.sequence > seg.sequence);
          return seg;
        };
        await mergePass(current, pass, signal, {
          missing: (s, index) => {
            const { sequence } = lists[s][index]!;
            missed[s] = { sequence, times: missed[s]?.sequence === sequence ? missed[s]!.times + 1 : 1 };
            recovery.lost(s);
            blocked = true;
          },
          before: async (s) => {
            // A part starts with a video segment, so the audio that plays with it goes into the same part.
            if (s !== 'video' || !output.current().inMemory || output.current().bytes < this.partBytes) return;
            await finishPart();
            await output.nextPart();
            current.restart();
            partDuration = 0;
            partStart = Math.min(pos.video, pos.audio);
            empty = true;
            job.note = PART_NOTE;
          },
          ...(align
            ? {
                trim: (s, index) => {
                  // Trimmed media precedes the new anchor and adds no time to the file.
                  const seg = dealt(s, index);
                  pos[s] -= seg.duration;
                },
                aligned: (starts) => {
                  // Both first segments are in hand: the count starts from where they really are against each other.
                  align = false;
                  pos.audio = pos.video + (starts.audio - starts.video);
                  if (empty) partStart = Math.min(pos.video, pos.audio);
                },
              }
            : {}),
          after: (s, index) => {
            const seg = dealt(s, index);
            running[s] = true;
            empty = false;
            adrift = false;
            delete missed[s];
            known[s] = media[s];
            recovery.received(s);
            if (s === 'video') {
              job.segmentsDone++;
              job.duration = (job.duration ?? 0) + seg.duration;
              partDuration += seg.duration;
            }
            this.emitThrottled();
          },
        });
      };

      // Write up to each side's next change, deal with the change, and go on, until nothing writable is left.
      while (rig && !blocked) {
        const edges = { video: edge('video'), audio: edge('audio') };
        // A new part splits both sides at one moment: where one side lists another init, the other side's
        // segments from that moment on wait for the new part too, whatever init they list.
        for (const s of SIDES) {
          const mine = edges[s];
          if (!mine?.part) continue;
          const o: Side = s === 'video' ? 'audio' : 'video';
          const at = pos[s] + pending[s].slice(0, mine.at).reduce((sum, seg) => sum + seg.duration, 0);
          let starts = pos[o];
          const i = pending[o].findIndex((seg) => {
            const late = starts >= at - seg.duration / 2;
            starts += seg.duration;
            return late;
          });
          if (i >= 0 && (!edges[o] || i < edges[o]!.at)) edges[o] = { at: i, part: true };
        }
        const lists = { video: pending.video.slice(0, edges.video?.at), audio: pending.audio.slice(0, edges.audio?.at) };
        // A frozen audio playlist can keep answering successfully. Hold
        // pictures that have no sound yet, even before the stale timeout.
        // But never one about to leave its window: the playlists' durations
        // may be rounded, and waiting on them would lose it.
        if (!adrift && !edges.audio && !edges.video && !media.audio.endList) {
          const audioEnd = pos.audio + lists.audio.reduce((sum, seg) => sum + seg.duration, 0);
          let videoAt = pos.video;
          const oldest = media.video.segments[0]?.sequence ?? 0;
          lists.video = lists.video.filter((seg) => {
            const keep = videoAt < audioEnd - 0.05 || (lists.audio.length > 0 && seg.sequence - oldest < 2);
            videoAt += seg.duration;
            return keep;
          });
        }
        // A packager may publish audio seconds early. Keep it with its picture.
        const videoEnd = pos.video + lists.video.reduce((sum, seg) => sum + seg.duration, 0);
        let audioAt = pos.audio;
        const oldest = media.audio.segments[0]?.sequence ?? 0;
        const ahead = adrift ? -1 : lists.audio.findIndex((seg) => {
          // A quarter second past the video's end is no running ahead: a stream's last audio segment is often a frame
          // or two that starts there. And never a segment about to leave its window: waiting would lose it.
          const late = audioAt >= videoEnd + Math.max(0.25, seg.duration / 2) && seg.sequence - oldest >= 2;
          audioAt += seg.duration;
          return late;
        });
        if (ahead >= 0) {
          lists.audio = lists.audio.slice(0, ahead);
          // Whatever change the audio has further on, it has not reached it yet.
          edges.audio = null;
        }
        if (lists.video.length || lists.audio.length) await writePass(lists);
        if (blocked) break;
        if (!edges.video && !edges.audio) break;
        const lone: Side | null = edges.video && edges.audio ? null : edges.video ? 'video' : 'audio';
        if (lone) {
          // One side is at a change the other has not reached yet: wait for it a little, so both carry on together.
          const other: Side = lone === 'video' ? 'audio' : 'video';
          held[lone] ??= Date.now();
          // Not past the point where the segment that waits is about to leave its window, though: that would lose it.
          const leaving = pending[lone][0]!.sequence - media[lone].segments[0]!.sequence < 2;
          const over = finalPass || leaving || media.video.endList || media.audio.endList || failing[other] !== undefined || Date.now() - held[lone]! >= holdMs;
          if (!over) break;
        }
        delete held.video;
        delete held.audio;
        const changing = lone ? [lone] : SIDES;
        if (edges.video?.part || edges.audio?.part) {
          // One file has one joined init: what follows goes into a new part, set up with the inits listed now.
          await finishPart();
          await output.nextPart();
          for (const s of SIDES) maps[s] = pending[s][0]?.map ?? maps[s];
          rig = await setUp();
          partDuration = 0;
          partStart = Math.min(pos.video, pos.audio);
          empty = true;
          job.note = LIVE_NEW_PART;
        } else if (lone) {
          await rig.merger.cut(pos[lone] - partStart, lone);
        } else {
          const at = Math.max(pos.video, pos.audio);
          pos.video = pos.audio = at;
          await rig.merger.cut(at - partStart);
          align = true;
          adrift ||= jump.video || jump.audio;
        }
        for (const s of changing) {
          jump[s] = false;
          running[s] = false;
          delete newInit[s];
        }
      }

      if (finalPass) break;
      const ended = media.video.endList && (media.audio.endList || afterEnd++ >= 2);
      if (!media.video.endList) afterEnd = 0;
      if (ended) {
        if (!this.waitForRestart) break;
        recovery.lost('video');
      } else if (!recovery.active) {
        for (const s of SIDES) recovery.checkStale(s, target);
      }
      if (recovery.expired) {
        if (!ended) {
          const audio = failing.audio !== undefined || missed.audio !== undefined;
          const video = failing.video !== undefined || missed.video !== undefined;
          why = audio === video ? LIVE_SILENT : audio ? LIVE_AUDIO_SILENT : LIVE_VIDEO_SILENT;
        }
        break;
      }

      await stop.sleep(recovery.waitMs(news || recovery.active ? target : target / 2), signal);
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (stop.requested && recovery.active) break;
      finalPass = stop.requested;
      let refused = false;
      await Promise.all(
        SIDES.map(async (s) => {
          try {
            const parsed = parseHls(await fetchText(url[s], recovery.requestSignal), url[s]);
            if (parsed.kind !== 'media') throw new Error('The live playlist turned into a master playlist');
            media[s] = parsed;
            delete failing[s];
          } catch (e) {
            if (signal.aborted) throw e;
            failing[s] ??= Date.now();
            recovery.lost(s, failing[s]);
            refused ||= e instanceof HttpError;
          }
        }),
      );
      if (stop.requested && recovery.active) break;
      // A new session name alone is not progress. Leave the deadline in
      // place until the corresponding media actually reaches the file.
      const now = Date.now();
      const down = failing.video !== undefined || failing.audio !== undefined;
      const look = refused || ended || SIDES.some((s) => recovery.quietMs(s) >= this.live.relocateMs);
      if (recovery.active && look && !finalPass && (recovery.expired || now - relocatedAt >= this.live.relocateMs)) {
        relocatedAt = now;
        const found = await this.relocatePair(candidate, variant, url, allow, recovery.requestSignal);
        if (found) {
          const resume = {
            video: resumeAt(found.video.media, next.video, last.video, recovery.quietMs('video') / 1000),
            audio: resumeAt(found.audio.media, next.audio, last.audio, recovery.quietMs('audio') / 1000),
          };
          if (SIDES.every((s) => canResume(found[s].media, resume[s], next[s], down || ended, known[s]))) {
            for (const s of SIDES) {
              url[s] = found[s].url;
              media[s] = found[s].media;
              next[s] = resume[s].next;
              delete failing[s];
            }
            job.note = LIVE_MOVED;
            this.emit();
          }
        }
      }
    }

    delete job.retryUntil;
    if (!job.segmentsDone) throw new Error(nothingRecorded(why));
    if (why) job.note = liveEnded(why);
    job.state = 'muxing';
    this.emit();
    await finishPart();
  }

  /**
   * Both playlists of a live video and audio pair at the stream's current
   * address, for a recording whose playlists stopped answering or growing:
   * the master playlist read again, where the page fetched it last or where
   * the candidate has it, for the quality's and its audio rendition's URLs
   * now. For a pair found without a master (see Engine.pairLone), each
   * playlist where the page fetched it last. Null when that gives no pair of
   * playlists other than `current` that load and list segments.
   */
  private async relocatePair(
    candidate: Candidate,
    variant: Variant,
    current: Record<Side, string>,
    allow: (uri: string) => Promise<void>,
    signal: AbortSignal,
  ): Promise<Record<Side, { url: string; media: MediaPlaylist }> | null> {
    const fromPage = await this.platform.freshUrl?.(candidate).catch(() => undefined);
    for (const source of new Set([fromPage, candidate.url])) {
      if (!source) continue;
      try {
        await allow(source);
        const parsed = parseHls(await fetchText(source, signal), source);
        let videoUrl = source;
        let audioUrl: string | undefined;
        if (parsed.kind === 'master') {
          const v = sameVariant(parsed.variants.filter((x) => !audioOnlyVariant(x)), variant);
          if (!v) continue;
          videoUrl = v.uri;
          audioUrl = mainRendition(parsed.renditions.filter((r) => r.type === 'AUDIO' && r.groupId === v.audio))?.uri;
        } else {
          audioUrl = (await this.platform.freshUrl?.({ ...candidate, id: '', url: current.audio }).catch(() => undefined)) ?? current.audio;
        }
        if (!audioUrl || (videoUrl === current.video && audioUrl === current.audio)) continue;
        const [video, audio] = await Promise.all([videoUrl, audioUrl].map((u) => readMedia(u, allow, signal)));
        if (!video?.segments.length || !audio?.segments.length) continue;
        return { video: { url: videoUrl, media: video }, audio: { url: audioUrl, media: audio } };
      } catch (e) {
        if (signal.aborted) return null;
      }
    }
    return null;
  }

  /**
   * Record a live media playlist: fetch the segments published so far (from
   * LIVE_LEAD_IN seconds back), then reload the playlist every target duration
   * and append each new segment by media sequence number. A playlist that
   * fails to load, or stops growing, is looked for at its current address
   * (relocate) and followed there. Keep the sink open through an outage,
   * including a temporary EXT-X-ENDLIST when waitForRestart is enabled.
   */
  private async recordLive(
    variant: Variant,
    first: MediaPlaylist,
    output: LiveOutput,
    write: Write,
    job: Job,
    candidate: Candidate,
    signal: AbortSignal,
    stop: StopFlag,
  ) {
    const initFor = initLoader(signal);
    const allow = this.hostRules(candidate);
    const gap = LIVE_GAP;
    const recovery = new LiveRecovery(job, this.live, () => this.emit(), signal, stop);

    let url = variant.uri;
    let media = first;
    // The lead in counts live seconds; a preroll in the window is not footage.
    const liveAtStart = media.segments.filter((s) => !stitchedAd(media, s));
    let next = liveAtStart[liveStartIndex({ ...media, segments: liveAtStart }, LIVE_LEAD_IN)]?.sequence ?? (media.segments.at(-1)?.sequence ?? media.mediaSequence - 1) + 1;
    let sink: Sink | null = null;
    /**
     * Where the current part's content ends in seconds, counting only written
     * segments. The MPEG-TS sink measures its own end instead
     * (Sink.end), exact where EXTINF is nominal (Twitch's 2.000 s segments run 2.002 s); this count stands
     * for fMP4. The header gets the end, and a cut carries on from it.
     */
    let partEnd = 0;
    /** Seconds of stitched ads left out, and the note that says so. */
    let adSeconds = 0;
    let adNote: string | undefined;
    /** The last listed segment was an ad, so the next one kept starts on the stream's clock again. */
    let afterAd = false;
    /** The next segment written starts on another clock than the last one did. */
    let cut = false;
    /** When the playlist began failing to load, while it does. */
    let failingSince: number | null = null;
    let ended = false;
    /** When the recording last looked for the stream's current address. */
    let relocatedAt = 0;
    /** The last segment the recording has dealt with (written, skipped or missed), to carry on after it at a new address. */
    let last: HlsSegment | undefined;
    /** The playlist the last written segment came from (see pendingLive). */
    let known: MediaPlaylist | undefined;
    let finalPass = false;
    /** Why the recording ended early, if it did. */
    let why: string | undefined;
    job.duration = 0;
    // The init went out before the length was known; give it the part's span.
    const finishPart = async () => {
      if (!sink) return;
      await sink.flush();
      const end = sink.end ?? partEnd;
      if (sink.firstInit && end) await output.current().overwriteStart(patchDurations(sink.firstInit, end));
    };

    for (;;) {
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (stop.requested && recovery.active) break;
      const listed = failingSince === null ? pendingLive(media, next, last, recovery.active, known) : [];
      if (listed.length && listed[0]!.sequence < next) {
        cut = true;
        job.note = LIVE_RESTARTED;
      }
      // Rebase the first returning fragment so playback skips the outage.
      if (recovery.active && listed.length) cut = true;
      if (listed.length && listed[0]!.sequence > next && job.segmentsDone > 0 && !afterAd) {
        job.note = gap;
        cut = true;
      }
      // Stitched ads are left out. The segment after one, like any after an EXT-X-DISCONTINUITY, is on
      // another clock than the last one written, and the sink carries the file on from where it is.
      const fresh: HlsSegment[] = [];
      const cuts = new Set<number>();
      for (const seg of listed) {
        if (stitchedAd(media, seg)) {
          adSeconds += seg.duration;
          afterAd = true;
          continue;
        }
        if (seg.discontinuity || afterAd) cuts.add(seg.sequence);
        afterAd = false;
        fresh.push(seg);
      }
      if (adSeconds && (!job.note || job.note === adNote)) {
        adNote = `Skipped ${Math.round(adSeconds)} s of Twitch ads.`;
        job.note = adNote;
      }
      for (const seg of fresh) {
        await allow(seg.uri);
        if (seg.map) await allow(seg.map.uri);
      }

      const pool = orderedPool(
        fresh.length,
        PARALLEL,
        WINDOW,
        async (i) => {
          const seg = fresh[i]!;
          // An init that no longer loads: an EXT-X-MAP stays in force past the fMP4 ad it came with, so the
          // TS segments after one list the ad's init, and its signed URL may have expired with the ad.
          const request = recovery.requestSignal;
          const initOrNull = async () => {
            const loading = initFor(seg, request);
            if (!loading) return null;
            try {
              return await loading;
            } catch (e) {
              if (signal.aborted || !(e instanceof HttpError || e instanceof TypeError)) throw e;
              return null;
            }
          };
          try {
            const [raw, init] = await Promise.all([fetchBytes(seg.uri, { signal: request, byteRange: seg.byteRange }), initOrNull()]);
            const data = await decryptSegment(raw, seg.key, seg.sequence, request);
            // An MPEG-TS segment carries its own program tables, so it goes on without the init; fMP4 cannot.
            if (seg.map && !init && sniffContainer(data) !== 'ts') return null;
            return { data, init };
          } catch (e) {
            // A segment that expired or failed to load leaves a gap; decrypt and other errors end the job.
            if (signal.aborted || (!request.aborted && !(e instanceof HttpError || e instanceof TypeError))) throw e;
            return null;
          }
        },
        signal,
      );
      for (const seg of fresh) {
        const got = await pool.next();
        if (cuts.has(seg.sequence)) cut = true;
        if (!got) {
          // Keep a failed tail in the window for the next pass. A later
          // successful segment supersedes it and closes the hole.
          recovery.lost('video');
          cut = true;
          continue;
        }
        if (seg.sequence > next && job.segmentsDone && !afterAd && recovery.active) job.note = gap;
        if (sink && cut) await sink.discontinuity(sink.end ?? partEnd);
        cut = false;
        sink ??= sinkFor(media.container, got.data, write, 0);
        await sink.push(got.data, got.init);
        job.segmentsDone++;
        job.duration += seg.duration;
        next = seg.sequence + 1;
        last = seg;
        known = media;
        ended = false;
        recovery.received('video');
        partEnd += seg.duration;
        if (output.current().inMemory && output.current().bytes >= this.partBytes) {
          await finishPart();
          await output.nextPart();
          sink = null;
          partEnd = 0;
          job.note = PART_NOTE;
        }
        this.emitThrottled();
      }
      // Past any ads at the end of the window too, so they are not counted again next pass.
      if (listed.length && afterAd) {
        last = listed.at(-1)!;
        next = last.sequence + 1;
        recovery.received('video');
      }

      if (finalPass) break;
      const target = (media.targetDuration || 2) * 1000;
      if (media.endList) {
        if (!this.waitForRestart) break;
        ended = true;
        recovery.lost('video');
      } else recovery.checkStale('video', target);
      if (recovery.expired) {
        if (!ended) why = LIVE_SILENT;
        break;
      }
      // As the HLS spec asks: wait one target duration after a change (ads count), half of one when nothing was new.
      // While the playlist fails, a whole one between tries.
      await stop.sleep(recovery.waitMs(listed.length || recovery.active ? target : target / 2), signal);
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      if (stop.requested && recovery.active) break;
      // After Stop, reload once more so the file runs up to the moment of the click.
      finalPass = stop.requested;
      let failed: unknown = null;
      try {
        const parsed = parseHls(await fetchText(url, recovery.requestSignal), url);
        if (parsed.kind !== 'media') throw new Error('The live playlist turned into a master playlist');
        media = parsed;
        failingSince = null;
      } catch (e) {
        if (signal.aborted) throw e;
        failed = e;
        failingSince ??= Date.now();
        recovery.lost('video', failingSince);
      }
      if (stop.requested && recovery.active) break;
      // Look for the stream at its current address: at once when the playlist answers with an HTTP error (often an
      // expired token), once it has failed otherwise for relocateMs, or once it has answered without anything new
      // for a while. Then again every relocateMs while that lasts.
      const now = Date.now();
      const lost =
        failingSince !== null
          ? failed instanceof HttpError || now - failingSince >= this.live.relocateMs
          : recovery.active && (media.endList || recovery.quietMs('video') >= this.live.relocateMs);
      if (lost && !finalPass && (recovery.expired || now - relocatedAt >= this.live.relocateMs)) {
        relocatedAt = now;
        const found = await this.relocate(candidate, variant, url, allow, recovery.requestSignal);
        // Nothing new came for this long: about as far back as the new window may hold footage not yet recorded.
        const resume = found && resumeAt(found.media, next, last, recovery.quietMs('video') / 1000);
        // A playlist that still answers is left only for one sure to hold something newer: a stream that merely
        // paused would otherwise be recorded again from a guess, up to LIVE_LEAD_IN, at every relocation.
        if (found && resume && canResume(found.media, resume, next, failingSince !== null || ended, known)) {
          url = found.url;
          media = found.media;
          failingSince = null;
          next = resume.next;
          cut ||= resume.cut;
          job.note = LIVE_MOVED;
          this.emit();
          continue;
        }
      }
    }

    if (!sink && !job.segmentsDone) throw new Error(nothingRecorded(why));
    delete job.retryUntil;
    if (why) job.note = liveEnded(why);
    job.state = 'muxing';
    this.emit();
    await finishPart();
  }

  /**
   * The live playlist at the stream's current address, for a recording whose
   * playlist stopped answering or growing: where the page itself fetched the
   * stream last (a player that renewed its token, or a reloaded page, see
   * Platform.freshUrl), else the candidate's own master playlist read again
   * for the quality's current URL. Null when neither gives a playlist other
   * than `current` that loads and lists segments.
   */
  private async relocate(
    candidate: Candidate,
    variant: Variant,
    current: string,
    allow: (uri: string) => Promise<void>,
    signal: AbortSignal,
  ): Promise<{ url: string; media: MediaPlaylist } | null> {
    const fromPage = await this.platform.freshUrl?.(candidate).catch(() => undefined);
    for (const source of new Set([fromPage, candidate.url])) {
      if (!source || source === current) continue;
      try {
        await allow(source);
        let url = source;
        let parsed = parseHls(await fetchText(source, signal), source);
        if (parsed.kind === 'master') {
          const v = sameVariant(parsed.variants, variant);
          if (!v || v.uri === current) continue;
          url = v.uri;
          await allow(url);
          parsed = parseHls(await fetchText(url, signal), url);
        }
        if (parsed.kind !== 'media' || url === current || !parsed.segments.length) continue;
        return { url, media: parsed };
      } catch (e) {
        if (signal.aborted) return null;
      }
    }
    return null;
  }

  /**
   * Record a dynamic MPD. Each pass reloads the MPD, finds the followed
   * representations again by id, works out which of their segments are out on
   * the server clock (availableRange), and appends those after the last one
   * written, video and audio through the same merge as a download (mergePass).
   * The first pass starts LIVE_LEAD_IN seconds back from the live edge. A
   * segment that fails at the edge is asked for again next pass (LiveCursor).
   * Passes run every minimumUpdatePeriod (see liveReloadMs). Ends on Stop,
   * after one more pass, or after a full recovery window without progress.
   * A restarted encoder carries on behind a cut (rejoin).
   * A different Period or init still ends the file immediately.
   */
  private async recordLiveDash(url: string, plan: DashLivePlan, output: LiveOutput, write: Write, job: Job, candidate: Candidate, signal: AbortSignal, stop: StopFlag) {
    const allow = this.hostRules(candidate);
    const follow: Partial<Record<Side, { id: string; type: 'video' | 'audio' }>> = { video: { id: plan.mainId, type: plan.mainType } };
    if (plan.audioId !== undefined) follow.audio = { id: plan.audioId, type: 'audio' };
    const sides = SIDES.filter((s) => follow[s]);
    const recovery = new LiveRecovery(job, this.live, () => this.emit(), signal, stop);
    const cursors: Record<Side, LiveCursor> = { video: new LiveCursor(), audio: new LiveCursor() };
    /** The init segment each side was recorded with; the joined init cannot change partway. */
    const usedInits: Partial<Record<Side, UsedInit>> = {};
    const loadInit = async (map: InitRef) => {
      await allow(map.uri);
      return recovery.init(map);
    };
    let merger: Merger | null = null;
    /** The MPD of the first pass, which later reloads must still match (see periodChange). */
    let started: DashManifest | null = null;
    /** Where the recording starts, in Period seconds, once the first pass has segments. */
    let startSec: number | undefined;
    /** Seconds in the current part; the whole recording unless it is saved in parts. */
    let partDuration = 0;
    /** When the recording last asked for the MPD's current address, and whether it moved there and has yet to load it. */
    let relocatedAt = 0;
    let moved = false;
    let finalPass = false;
    /** Why the recording ended early, if it did. */
    let why: string | undefined;
    let reloadMs = liveReloadMs(undefined);
    job.duration = 0;
    // The init went out before the length was known; give it the recorded duration.
    const finishPart = async () => {
      if (!merger) return;
      await merger.finish();
      const init = merger.firstInit;
      if (init && partDuration) await output.current().overwriteStart(patchDurations(init, partDuration));
    };
    /**
     * Where the current part ends, in seconds of the file: the end of the side that reaches further, holes
     * included, which is where a cut carries on. `origin` is the Period time that lands on 0 in the file,
     * unknown until the first segment after a cut or of a part is written, which lands on `cutAt`.
     */
    let fileEnd = 0;
    let cutAt = 0;
    let origin: number | undefined;
    const cut = async () => {
      await merger?.cut(fileEnd);
      cutAt = fileEnd;
      origin = undefined;
    };
    /** The encoder started over: its numbers, times and even init URLs may repeat, so both inits are read again and the new run goes behind a cut. */
    const rejoin = async () => {
      for (const s of sides) {
        cursors[s] = new LiveCursor();
        if (usedInits[s]) usedInits[s]!.key = '';
      }
      startSec = undefined;
      await cut();
      job.note = LIVE_RESTARTED;
    };

    for (;;) {
      if (stop.requested && recovery.active) break;
      let manifest: DashManifest | null = null;
      try {
        manifest = parseMpd(await fetchText(url, recovery.requestSignal), url, Date.now() + plan.clockOffset * 1000);
      } catch (e) {
        if (signal.aborted) throw e;
        for (const s of sides) recovery.lost(s);
      }

      if (manifest && moved) {
        moved = false;
        job.note = LIVE_MOVED;
      }
      if (manifest) {
        const reps: Partial<Record<Side, DashRepresentation>> = {};
        for (const s of sides) reps[s] = findRep(manifest, follow[s]!.id, follow[s]!.type);
        const change = started && periodChange(started, manifest);
        // A broadcaster that comes back on a later clock carries on in the same file. Without an outage to show
        // for it, only when that clock starts after everything recorded: a start time that merely shifts is not a restart.
        const before = started?.live?.availabilityStartTime;
        const now = manifest.live?.availabilityStartTime;
        const recorded = Math.max(...sides.map((s) => cursors[s].last?.end ?? 0));
        const restarted = change === LIVE_RESTART && before !== undefined && now !== undefined && now > before && (recovery.active || now >= before + recorded);
        why = (!restarted && change) || (sides.some((s) => !reps[s]) ? LIVE_LEFT : undefined);
        if (why) break;
        if (restarted) {
          started = manifest;
          await rejoin();
        }
        started ??= manifest;
        reloadMs = liveReloadMs(manifest.live);
        // Fetch the remaining segments before waiting for a possible restart.
        const ended = manifest.type === 'static';
        const nowSec = Date.now() / 1000 + plan.clockOffset;
        const windows: Partial<Record<Side, HlsSegment[]>> = {};
        const maps: Partial<Record<Side, InitRef>> = {};
        for (const s of sides) {
          windows[s] = availableRange(reps[s]!, manifest.live, nowSec).media.segments;
          const map = reps[s]!.template?.init ?? windows[s]![0]?.map;
          if (map) maps[s] = map;
        }
        // The joined init cannot change partway, so an init with other bytes ends the recording. While a renamed
        // init cannot be read, which init the segments need is unknown: the pass writes nothing and counts as a
        // failed reload.
        let unreadable = false;
        for (const s of sides) {
          const used = usedInits[s];
          if (!used || !maps[s]) continue;
          const state = await initState(used, maps[s]!, loadInit);
          if (state === 'changed') why = LIVE_NEW_INIT;
          unreadable ||= state === 'unreadable';
        }
        if (why) break;
        if (unreadable) for (const s of sides) recovery.lost(s);
        if (!merger && sides.every((s) => maps[s])) {
          for (const s of sides) await allow(maps[s]!.uri);
          const inits = await Promise.all(sides.map((s) => fetchBytes(maps[s]!.uri, { signal, byteRange: maps[s]!.byteRange })));
          if (inits.some(isEncrypted)) throw new Error(DRM_INIT);
          const containers: Partial<Record<Side, Container>> = {};
          const byside: Partial<Record<Side, Uint8Array>> = {};
          sides.forEach((s, i) => {
            containers[s] = 'fmp4';
            byside[s] = inits[i]!;
            usedInits[s] = { key: mapKey(maps[s]!), bytes: inits[i]! };
          });
          merger = new Merger(write, 0, containers, byside);
        }
        startSec ??= liveStartSec(windows.video!, LIVE_LEAD_IN);
        if (merger && startSec !== undefined && !unreadable) {
          const fresh: Partial<Record<Side, HlsSegment[]>> = {};
          const pass: Partial<Record<Side, PassSide>> = {};
          const picked: Partial<Record<Side, ReturnType<LiveCursor['fresh']>>> = {};
          for (const s of sides) picked[s] = cursors[s].fresh(windows[s]!, startSec);
          // Segment times went back inside the same Period: the encoder restarted without a new Period or
          // availabilityStartTime. When both sides did, the new run goes behind a cut. One side alone would
          // land on top of what is written, so the file ends where the old clock did.
          if (sides.some((s) => picked[s]!.restarted)) {
            if (sides.every((s) => picked[s]!.restarted)) {
              await rejoin();
              continue;
            }
            why = LIVE_TIMES_BACK;
            break;
          }
          for (const s of sides) {
            const { segments, gap } = picked[s]!;
            if (gap && job.segmentsDone > 0) job.note = LIVE_GAP;
            fresh[s] = segments;
            for (const seg of segments) await allow(seg.uri);
            pass[s] = { segments, fetch: recovery.fetch(liveFetch(segments)) };
          }
          const current = merger;
          // A sliding window may have lost minutes of footage. Don't extend the last sample across the hole in the
          // saved MP4. A hole in one side alone stays: closing it would lay what follows on top of the other side.
          if (job.segmentsDone && sides.every((s) => picked[s]!.gap)) await cut();
          await mergePass(current, pass, signal, {
            before: async (s) => {
              // A part starts with a video segment, so the audio that plays with it goes into the same part.
              if (s !== 'video' || !output.current().inMemory || output.current().bytes < this.partBytes) return;
              await finishPart();
              await output.nextPart();
              current.restart();
              partDuration = fileEnd = cutAt = 0;
              origin = undefined;
              job.note = PART_NOTE;
            },
            after: (s, index, pushed) => {
              const seg = fresh[s]![index]!;
              if (!pushed) return cursors[s].failed();
              if (cursors[s].loaded(seg)) job.note = LIVE_GAP;
              recovery.received(s);
              origin ??= seg.start - cutAt;
              fileEnd = Math.max(fileEnd, seg.start + seg.duration - origin);
              if (s === 'video') {
                job.segmentsDone++;
                job.duration = (job.duration ?? 0) + seg.duration;
                partDuration += seg.duration;
              }
              this.emitThrottled();
            },
          });
          for (const s of sides) {
            recovery.checkStale(s, Math.max(reloadMs, (windows[s]!.at(-1)?.duration ?? 0) * 1000));
            if (cursors[s].endPass()) recovery.lost(s);
          }
        }
        if (ended && !unreadable) {
          if (!this.waitForRestart) break;
          recovery.lost('video');
        }
      }

      if (finalPass || (stop.requested && recovery.active)) break;
      if (recovery.expired) {
        if (manifest?.type !== 'static') why = LIVE_SILENT;
        break;
      }
      if (recovery.active && Date.now() - relocatedAt >= this.live.relocateMs) {
        relocatedAt = Date.now();
        const fresh = await this.platform.freshUrl?.(candidate).catch(() => undefined);
        if (fresh && fresh !== url) {
          await allow(fresh);
          url = fresh;
          moved = true;
        }
      }
      await stop.sleep(recovery.waitMs(reloadMs), signal);
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      // After Stop, reload once more so the file runs up to the moment of the click.
      finalPass = stop.requested;
    }

    delete job.retryUntil;
    // A Period change or a track that left before the first segment is the reason, not an empty recording.
    if (!job.segmentsDone) throw new Error(nothingRecorded(why));
    if (why) job.note = liveEnded(why);
    job.state = 'muxing';
    this.emit();
    await finishPart();
  }

  private lastEmit = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private emitThrottled() {
    const now = Date.now();
    if (now - this.lastEmit > 250) {
      this.emit();
    } else if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null;
        this.emit();
      }, 250);
    }
  }
  /** Change notice without thumbnails: those travel once, with a list answer, not several times a second. */
  private emit() {
    this.lastEmit = Date.now();
    this.platform.jobsChanged(this.list().map(withoutThumb));
  }
}

/**
 * The rendition a player plays for an AUDIO group: DEFAULT=YES, else the first
 * AUTOSELECT=YES, else the first. When it has no URI the main audio is in the
 * variant's own segments, and the other renditions are dubs.
 */
export function mainRendition(group: HlsRendition[]): HlsRendition | undefined {
  return group.find((r) => r.isDefault) ?? group.find((r) => r.autoselect) ?? group[0];
}

/**
 * Why an audio playlist cannot be merged with its video, or null when it can:
 * both complete or both live (or the audio ended a moment before the video,
 * as when a stream ends), with segments, and an init for fMP4. Either
 * side may be fMP4 or MPEG-TS (see pairContainer). Discontinuities are fine
 * (see Merger.cut). A download writes one joined init for the whole file, so
 * a complete playlist that switches inits is refused; a recording follows a
 * new init as it comes. At inspect time only the audio is known; run() checks
 * again with both.
 */
export function pairProblem(audio: MediaPlaylist, video?: MediaPlaylist): string | null {
  const sides = video ? [video, audio] : [audio];
  // A live video whose audio has already ended is a stream in its last seconds, recorded like any live one.
  if (video?.endList && !audio.endList) return AUDIO_OTHER_KIND;
  if (!audio.segments.length) return AUDIO_EMPTY;
  if (sides.some((m) => pairContainer(m) === 'fmp4' && !isFmp4(m))) return AUDIO_NO_INIT;
  if (sides.some((m) => m.endList && initKeys(m.segments).size > 1)) return AUDIO_NEW_INIT;
  return null;
}

/**
 * True when an init segment shows encryption: an encv or enca sample entry
 * (moov > trak > mdia > minf > stbl > stsd) or a pssh box in moov. Some MPDs
 * leave ContentProtection out, and the saved file would not play.
 */
export function isEncrypted(init: Uint8Array): boolean {
  for (const moov of boxes(init, 0, init.byteLength, 'moov')) {
    for (const b of boxes(init, moov.body, moov.end)) {
      if (b.type === 'pssh') return true;
      if (b.type !== 'trak') continue;
      for (const mdia of boxes(init, b.body, b.end, 'mdia')) {
        for (const minf of boxes(init, mdia.body, mdia.end, 'minf')) {
          for (const stbl of boxes(init, minf.body, minf.end, 'stbl')) {
            for (const stsd of boxes(init, stbl.body, stbl.end, 'stsd')) {
              // stsd is a full box: version, flags and an entry count come before the sample entries.
              for (const entry of boxes(init, stsd.body + 8, stsd.end)) if (entry.type === 'encv' || entry.type === 'enca') return true;
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * Read an audio rendition playlist to merge with `video` (when known): the
 * playlist, or null and why it cannot be merged. Inspect and run() both read
 * it here, so a playlist that fails to load says the same in the sheet and on
 * the job. Throws only when `signal` aborts.
 */
async function readAudio(
  uri: string,
  allow: (uri: string) => Promise<void>,
  signal: AbortSignal,
  video?: MediaPlaylist,
): Promise<{ media: MediaPlaylist | null; problem: string | null }> {
  try {
    await allow(uri);
    const parsed = parseHls(await fetchText(uri, signal), uri);
    if (parsed.kind !== 'media') return { media: null, problem: AUDIO_MASTER };
    const problem = pairProblem(parsed, video);
    return { media: problem ? null : parsed, problem };
  } catch (e) {
    if (signal.aborted) throw e;
    return { media: null, problem: audioUnreadable(e) };
  }
}

/** Read an audio rendition playlist at inspect time: why it cannot be merged, if it cannot, and whether it is live. */
async function audioVerdict(uri: string, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<{ problem: string | null; live: boolean }> {
  const { media, problem } = await readAudio(uri, allow, signal);
  return { problem, live: !!media && !media.endList };
}

/** A media playlist read now, or null when it does not load or is a master. */
async function readMedia(uri: string, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<MediaPlaylist | null> {
  try {
    await allow(uri);
    const parsed = parseHls(await fetchText(uri, signal), uri);
    return parsed.kind === 'media' ? parsed : null;
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

/**
 * The one track a media playlist carries, when it carries only one. For fMP4
 * the init segment says (one small request); packed audio says by its
 * segment names. Undefined for a playlist with both, and for MPEG-TS, which
 * tells only once a segment is read and nearly always carries both.
 */
async function loneTracks(media: MediaPlaylist, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<'video' | 'audio' | undefined> {
  const first = media.segments[0];
  if (!first) return undefined;
  if (!first.map) return /\.(aac|mp3|ac3|ec3)(\?|#|$)/i.test(first.uri) ? 'audio' : undefined;
  try {
    await allow(first.map.uri);
    const kinds = new Set(trackHandlers(await fetchBytes(first.map.uri, { signal, byteRange: first.map.byteRange, retries: 1 })).values());
    if (kinds.has('vide') === kinds.has('soun')) return undefined;
    return kinds.has('vide') ? 'video' : 'audio';
  } catch (e) {
    if (signal.aborted) throw e;
    return undefined;
  }
}

/** A URL's origin and directory, '' when it is no URL. */
function dirOf(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);
  } catch {
    return '';
  }
}

/**
 * True when a video only playlist and an audio only one, both read just now,
 * are the two halves of one stream. Either reports on the other (LL-HLS
 * EXT-X-RENDITION-REPORT), or they sit in one directory, or `only` says the
 * tab has no other candidate, and then they must also fit: both complete and
 * equally long, or both live with windows that end at the same moment by
 * their dates, or on the same target duration when they carry no dates.
 */
export function halves(video: MediaPlaylist, videoUrl: string, audio: MediaPlaylist, audioUrl: string, only: boolean): boolean {
  const vEnd = video.segments.at(-1);
  const aEnd = audio.segments.at(-1);
  if (!vEnd || !aEnd || video.endList !== audio.endList) return false;
  const reports = (m: MediaPlaylist, url: string) => !!m.reports?.some((r) => manifestUrl(r) === manifestUrl(url) || sameStream(r, url));
  if (reports(video, audioUrl) || reports(audio, videoUrl)) return true;
  if (dirOf(videoUrl) !== dirOf(audioUrl) && !only) return false;
  const target = Math.max(video.targetDuration, audio.targetDuration, 1);
  if (video.endList) return Math.abs(video.totalDuration - audio.totalDuration) <= target;
  if (vEnd.date !== undefined && aEnd.date !== undefined) return Math.abs(vEnd.date + vEnd.duration * 1000 - (aEnd.date + aEnd.duration * 1000)) <= 2000 * target;
  return Math.abs(video.targetDuration - audio.targetDuration) < 0.5;
}

/** Give a lone video playlist's inspection the playlist that holds its sound. */
function withAudio(inspection: Inspection, audioUrl: string): void {
  const variant = inspection.variants[0];
  if (!variant) return;
  variant.audioUri = audioUrl;
  variant.audioLabel = 'separate';
  inspection.notes = inspection.notes.filter((n) => n !== VIDEO_ALONE);
  // The audio playlist's row folds under this one.
  inspection.children = [audioUrl];
  delete inspection.tracks;
}

/**
 * Fill a SegmentBase representation's segments from the sidx its indexRange
 * points at, and return them. Null for the others, which the MPD resolves.
 * fetchRange, not fetchBytes: a server that ignores Range would hand over the
 * whole rendition, and inspect runs on sight.
 */
async function loadIndex(rep: DashRepresentation, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<MediaPlaylist | null> {
  const sb = rep.segmentBase;
  if (rep.media || !sb) return null;
  await allow(sb.url);
  rep.media = segmentsFromSidx(rep, await fetchRange(sb.url, sb.indexRange, signal), sb.indexRange.offset);
  return rep.media;
}

/** Why representations were left out: the same words for one or many, or worded for each (`many` true for several). */
type Why = string | ((many: boolean) => string);

/** Why a SegmentBase index could not be read, short enough for a note that names several representations. */
function indexProblem(e: unknown): Why {
  if (e instanceof RangeIgnoredError) {
    return (many) => `the server ignores Range requests, so reading ${many ? 'their indexes' : 'its index'} would download the whole ${many ? 'files' : 'file'}`;
  }
  const detail = e instanceof HttpError ? `HTTP ${e.status}` : describe(e);
  return (many) => `${many ? 'their segment indexes' : 'its segment index'} could not be read (${detail})`;
}

/**
 * True for an fMP4 representation that names no init segment: its fragments
 * alone do not play, and a merge needs the init for the joined moov. MPEG-TS
 * needs none, and a SegmentBase file always has one, the bytes before its index.
 */
function lacksInit(rep: DashRepresentation): boolean {
  if (/mp2t/i.test(rep.mimeType) || rep.segmentBase) return false;
  if (rep.template) return !rep.template.init;
  return !!rep.media?.segments.some((s) => !s.map);
}

/** A representation in a note: "1920x1080 6000 kbps", "audio English 128 kbps". */
function repName(rep: DashRepresentation): string {
  const lang = rep.lang && rep.lang !== 'und' ? ` ${languageName(rep.lang)}` : '';
  const parts = [rep.width && rep.height ? `${rep.width}x${rep.height}` : rep.type === 'audio' ? `audio${lang}` : `video ${rep.id}`];
  if (rep.bandwidth) parts.push(`${Math.round(rep.bandwidth / 1000)} kbps`);
  return parts.join(' ');
}

/** The note for representations inspect left out: "Left out 1920x1080 6000 kbps, 3840x2160 16000 kbps: DRM protected, ..." */
function leftOut(reps: DashRepresentation[], why: Why): string {
  return `Left out ${reps.map(repName).join(', ')}: ${typeof why === 'string' ? why : why(reps.length > 1)}.`;
}

/** The URL a variant names for a representation: its init, its file, or its first segment. */
function firstUri(rep: DashRepresentation): string | undefined {
  const first = rep.media?.segments[0];
  return first?.map?.uri ?? rep.template?.init?.uri ?? rep.segmentBase?.url ?? first?.uri;
}

/** A representation's key across parses of one MPD text: its kind, the position of its set, and its id. */
function repKey(rep: DashRepresentation): string {
  return `${rep.type}/${rep.setIndex}/${rep.id}`;
}

/**
 * What a variant of an inspected MPD downloads. The MPD text the inspection
 * kept is parsed again, on the server's clock when it is live, and the
 * representations inspect picked are found by key, with the segment lists it
 * read from their sidx. Undefined for a variant the inspection does not have.
 */
function dashPlan(source: DashSource, variantId: string): DashPlan | undefined {
  const pick = source.picks[variantId];
  if (!pick) return undefined;
  const manifest = parseMpd(source.text, source.url, Date.now() + source.clockOffset * 1000);
  const find = (key: string): DashRepresentation => {
    const rep = [...manifest.video, ...manifest.audio].find((r) => repKey(r) === key);
    if (rep && !rep.media) rep.media = source.indexed[key];
    if (!rep?.media) throw new Error('The MPD no longer lists what was inspected; open it again.');
    return rep;
  };
  const main = find(pick.main);
  const audio = pick.audio ? find(pick.audio) : undefined;
  return {
    main: track(main),
    audio: audio ? track(audio) : undefined,
    live: manifest.type === 'dynamic' ? { mainId: main.id, mainType: main.type, audioId: audio?.id, clockOffset: source.clockOffset } : undefined,
    readAt: source.at,
  };
}

/**
 * True when an inspection cannot serve `candidate` as it is: the URL changed
 * (a live stream's fresh token), the MPD is live (its window has moved on
 * since), or it is older than INSPECTION_MAX_AGE.
 */
function staleInspection(entry: Inspected, candidate: Candidate): boolean {
  return entry.candidate.url !== candidate.url || (candidate.kind === 'dash' && !!entry.inspection.live) || Date.now() - entry.at > INSPECTION_MAX_AGE;
}

/**
 * The variant start() downloads from `variants`. When the sheet's variant is
 * known (`shown`), only its label finds it: ids follow the ladder's order, so
 * in a ladder read again since, the same id can name another quality. The id
 * alone serves only when the sheet's inspection is gone (an engine that
 * restarted), and then must exist.
 */
function pickVariant(variants: Variant[], shown: Variant | undefined, variantId: string): Result<Variant> {
  // 'best' is the top of the ladder, for a download started without a sheet (a post's video). Variants are sorted highest first.
  const found = variantId === 'best' ? variants[0] : shown ? variants.find((v) => v.label === shown.label) : variants.find((v) => v.id === variantId);
  if (found) return ok(found);
  return err(variants.length ? "The stream's qualities changed; open it again and pick one." : 'No variant to download.');
}

function track(rep: DashRepresentation): Track {
  // Only the $Number$ form with a duration guesses its segment count; a timeline, a list and a sidx list what exists.
  return { media: rep.media!, lastOptional: rep.template?.duration !== undefined && !rep.template.timeline };
}

/**
 * Statuses a segment that does not exist comes back with: 404 and 410, and
 * 403 from S3 behind CloudFront, which answers 403 for a missing object when
 * the bucket does not let the CDN list it.
 */
const MISSING_STATUS = new Set([403, 404, 410]);

/** True when `e` says the last segment of a track whose last segment may not exist is missing (see Track). */
export function missingLast(t: Track, index: number, e: unknown): boolean {
  return !!t.lastOptional && index === t.media.segments.length - 1 && e instanceof HttpError && MISSING_STATUS.has(e.status);
}

function isFmp4(media: MediaPlaylist): boolean {
  return media.segments.length > 0 && media.segments.every((s) => s.map);
}

/** The distinct init segments a playlist uses. */
function initKeys(segments: HlsSegment[]): Set<string> {
  return new Set(segments.flatMap((s) => (s.map ? [mapKey(s.map)] : [])));
}

/** Where an init segment is: its URI and byte range. */
type InitRef = { uri: string; byteRange?: ByteRange };

/** One init segment as a string: its URI and byte range. */
function mapKey(map: InitRef): string {
  return `${map.uri}|${map.byteRange?.offset ?? ''}|${map.byteRange?.length ?? ''}`;
}

/** The init segment one side of a live recording was made with. */
export interface UsedInit {
  /** Its mapKey as the last reload named it. */
  key: string;
  bytes: Uint8Array;
}

/**
 * Whether the init a reload names for a side is still the one the recording
 * was made with. A new URL alone is not a new init: an absolute BaseURL whose
 * token rotates on every MPD response names the same file anew each time. So
 * a new URL is loaded and its bytes compared, and when they match it becomes
 * the URL the next reload is compared with. 'unreadable' when the new URL
 * fails with an HTTP or network error; anything else `load` throws (a cancel)
 * goes through.
 */
export async function initState(used: UsedInit, map: InitRef, load: (map: InitRef) => Promise<Uint8Array>): Promise<'same' | 'changed' | 'unreadable'> {
  const key = mapKey(map);
  if (key === used.key) return 'same';
  let bytes: Uint8Array;
  try {
    bytes = await load(map);
  } catch (e) {
    if (e instanceof HttpError || e instanceof TypeError) return 'unreadable';
    throw e;
  }
  if (!sameBytes(bytes, used.bytes)) return 'changed';
  used.key = key;
  return 'same';
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function streamFile(
  url: string,
  write: (c: Uint8Array) => Promise<void>,
  signal: AbortSignal,
  onBytes: (b: number) => void,
  onTotal: (total: number | undefined) => void,
) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
  // Content-Length is the full size for a plain 200. A compressed body would
  // make it the wire size instead, so ignore it when Content-Encoding is set.
  const len = Number(res.headers.get('content-length'));
  onTotal(len > 0 && !res.headers.get('content-encoding') ? len : undefined);
  const reader = res.body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await write(value);
    total += value.byteLength;
    onBytes(total);
  }
}

/**
 * Twitch stitches ads into each viewer's live playlist: a run of segments on
 * a clock of its own behind EXT-X-DISCONTINUITY tags, titled after their
 * source, "Amazon|<creative id>" (streamlink's Twitch plugin keys on the same
 * title), where the stream's own segments are titled "live". They stand in
 * for the live content of the break, and the stream's clock runs on without
 * them. The playlist says it is Twitch's with EXT-X-TWITCH tags; elsewhere
 * titles mean nothing. Only the known ad title counts: an ad titled some
 * other way is recorded, behind cuts like any discontinuity, which is the
 * lesser harm next to dropping a stream whose live segments got a new title.
 */
export function stitchedAd(media: MediaPlaylist, seg: HlsSegment): boolean {
  return media.twitch && /^Amazon(\||$)/.test(seg.title);
}

/**
 * The quality a live recording follows, in a master playlist read again: the
 * variant with its URL, else the one with its resolution and the nearest
 * bandwidth, else the nearest bandwidth of all. Undefined only for a master
 * without variants.
 */
export function sameVariant(variants: HlsVariant[], want: Pick<Variant, 'uri' | 'bandwidth' | 'resolution'>): HlsVariant | undefined {
  const nearest = (list: HlsVariant[]) => {
    const off = (v: HlsVariant) => Math.abs((v.bandwidth ?? 0) - (want.bandwidth ?? 0));
    return [...list].sort((a, b) => off(a) - off(b))[0];
  };
  return variants.find((v) => v.uri === want.uri) ?? nearest(variants.filter((v) => want.resolution && v.resolution === want.resolution)) ?? nearest(variants);
}

/**
 * Where a live recording carries on in `media`, its playlist at a new address:
 * the sequence number of the first segment to record, and whether the file
 * needs a cut before it. `next` is the number the old address would have had
 * next, `last` the last segment dealt with there, and `gapSec` how long the
 * old address went without anything new.
 *
 * Where both playlists date their segments (PROGRAM-DATE-TIME), the first one
 * that starts where `last` ended, give or take half a second. Else, where
 * `next` falls in the new window, the numbering is the same and the recording
 * goes on as if nothing happened. Else the new address numbers its segments
 * its own way, and the recording goes back `gapSec` from the newest segment,
 * at most LIVE_LEAD_IN, as a guess at what it missed, after a cut. `sure` is
 * false for that guess.
 */
export function resumeAt(media: MediaPlaylist, next: number, last: HlsSegment | undefined, gapSec: number): { next: number; cut: boolean; sure: boolean } {
  const head = media.segments[0];
  const tail = media.segments.at(-1);
  if (!head || !tail) return { next, cut: false, sure: false };
  if (last?.date !== undefined && tail.date !== undefined) {
    const end = last.date + last.duration * 1000;
    // A short final audio segment can itself be less than half a second.
    const tolerance = Math.min(500, last.duration * 500);
    const from = media.segments.find((s) => s.date !== undefined && s.date >= end - tolerance)?.sequence ?? tail.sequence + 1;
    return { next: from, cut: from !== next, sure: true };
  }
  if (next >= head.sequence && next <= tail.sequence + 1) return { next, cut: false, sure: true };
  const kept = media.segments.filter((s) => !stitchedAd(media, s));
  const from = kept[liveStartIndex({ ...media, segments: kept }, Math.min(LIVE_LEAD_IN, Math.max(0, gapSec)))]?.sequence ?? tail.sequence;
  return { next: from, cut: true, sure: false };
}

/**
 * Unrecorded segments at the current address. After a disconnect, even
 * the same URL can restart its sequence numbers. Prefer the broadcast
 * clock when it shows something newer, then the numbering. `known` is the
 * playlist the last written segment came from: a window that ends before
 * `next` is a restart only when it shares nothing with that one, since a CDN
 * edge that lags lists the same segments under the same numbers.
 */
function pendingLive(media: MediaPlaylist, next: number, last: HlsSegment | undefined, recovering: boolean, known: MediaPlaylist | undefined): HlsSegment[] {
  const tail = media.segments.at(-1);
  if (!tail) return [];
  if (recovering && last?.date !== undefined && tail.date !== undefined) {
    const from = resumeAt(media, next, last, 0).next;
    if (from <= tail.sequence) return media.segments.filter((seg) => seg.sequence >= from);
  }
  const behind = next - (tail.sequence + 1);
  if (behind > Math.max(3, media.segments.length) || (recovering && !media.endList && behind > 0 && !sharesSegments(media, known))) return media.segments;
  return media.segments.filter((seg) => seg.sequence >= next);
}

/** Whether two playlists list a segment of the same name under the same number. */
function sharesSegments(a: MediaPlaylist, b: MediaPlaylist | undefined): boolean {
  const name = (seg: HlsSegment) => `${seg.sequence} ${seg.uri.split(/[?#]/)[0]}`;
  const names = new Set(b?.segments.map(name));
  return a.segments.some((seg) => names.has(name(seg)));
}

/** A fresh session must offer new footage, not another copy of the same ended window or one that lags behind it. */
function canResume(media: MediaPlaylist, resume: ReturnType<typeof resumeAt>, next: number, offline: boolean, known: MediaPlaylist | undefined): boolean {
  const tail = media.segments.at(-1);
  if (!tail || tail.sequence < resume.next) return false;
  return resume.sure || tail.sequence >= next || (offline && !media.endList && !sharesSegments(media, known));
}

/**
 * Fetch for one side of a merge: a segment's bytes, decrypted, behind the
 * side's MPEG-TS init when it has one. `skip` says which failures leave the
 * segment out instead of failing the pass.
 */
function pairFetch(segments: HlsSegment[], prefix: Uint8Array | null, skip: (index: number, e: unknown) => boolean): PassSide['fetch'] {
  return async (i, signal) => {
    const seg = segments[i]!;
    try {
      const raw = await fetchBytes(seg.uri, { signal, byteRange: seg.byteRange });
      const data = await decryptSegment(raw, seg.key, seg.sequence, signal);
      return prefix ? joinBytes(prefix, data) : data;
    } catch (e) {
      if (skip(i, e)) return null;
      throw e;
    }
  };
}

/**
 * Where a recording of a live video and its separate audio starts on each
 * side: the video `leadInSec` back, as any recording does, and the audio at
 * the segment that plays with the video's first. By their dates where both
 * playlists date their segments (EXT-X-PROGRAM-DATE-TIME), else by how far
 * each is from the end of its window, a guess that the two windows end at
 * the same moment, which the first pass puts right from the fragments' own
 * timestamps (PassHooks.trim). `next` is the sequence number to start with
 * and `at` where that segment starts, in seconds from the earlier of the two.
 */
export function pairStart(video: MediaPlaylist, audio: MediaPlaylist, leadInSec: number): Record<Side, { next: number; at: number }> {
  const after = (m: MediaPlaylist) => (m.segments.at(-1)?.sequence ?? m.mediaSequence - 1) + 1;
  let v = video.segments[liveStartIndex(video, leadInSec)];
  if (!v) return { video: { next: after(video), at: 0 }, audio: { next: after(audio), at: 0 } };
  let a: HlsSegment | undefined;
  /** The audio's start minus the video's, in seconds. */
  let offset = 0;
  const audioFrom = audio.segments[0]?.date;
  if (v.date !== undefined && audioFrom !== undefined) {
    // A packager may publish the sound seconds ahead of the picture, so the audio window begins later than the
    // video's: the video starts where the audio reaches back to, not with seconds of picture without sound.
    v = video.segments.find((s) => s.sequence >= v!.sequence && s.date! + s.duration * 1000 > audioFrom + 1) ?? v;
    // The audio segment still playing when the video starts.
    const from = v.date!;
    a = audio.segments.find((s) => s.date! + s.duration * 1000 > from + 1);
    if (a) offset = (a.date! - from) / 1000;
  } else {
    // Seconds from the video's start to the end of its window: the audio starts as far from the end of its own, or a little further.
    const left = video.totalDuration - v.start;
    a = [...audio.segments].reverse().find((s) => audio.totalDuration - s.start >= left - 0.001) ?? audio.segments[0];
    if (a) offset = left - (audio.totalDuration - a.start);
  }
  if (!a) return { video: { next: v.sequence, at: 0 }, audio: { next: after(audio), at: 0 } };
  return { video: { next: v.sequence, at: Math.max(0, -offset) }, audio: { next: a.sequence, at: Math.max(0, offset) } };
}

/** Fetches each distinct EXT-X-MAP init segment once per job. One that failed is fetched again for the next segment that lists it. */
function initLoader(defaultSignal: AbortSignal) {
  const cache = new Map<string, Promise<Uint8Array>>();
  return (seg: HlsSegment, signal = defaultSignal) => {
    if (!seg.map) return null;
    const key = mapKey(seg.map);
    let p = cache.get(key);
    if (!p) {
      p = fetchBytes(seg.map.uri, { signal, byteRange: seg.map.byteRange });
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    return p;
  };
}

/** MPEG-TS stream types mux.js does not read, by what they hold. It reads H.264 (0x1b) and AAC in ADTS (0x0f). */
const TS_VIDEO: Record<number, string> = { 0x01: 'MPEG-1 video', 0x02: 'MPEG-2 video', 0x10: 'MPEG-4 Visual', 0x24: 'HEVC', 0x33: 'VVC' };
const TS_AUDIO: Record<number, string> = { 0x03: 'MPEG audio (MP3)', 0x04: 'MPEG audio (MP3)', 0x11: 'AAC in LATM', 0x81: 'Dolby Digital', 0x87: 'Dolby Digital Plus' };

/**
 * Why an MPEG-TS stream with these stream types (see tsStreamTypes) cannot be
 * repackaged whole, or null when it can. mux.js reads H.264 and AAC and
 * leaves every other stream out without a word, so a stream with HEVC video
 * would be saved as its sound alone, and one with Dolby or MP3 audio as a
 * picture without sound. A stream that lists no video, or no audio, at all
 * has none to lose.
 */
export function tsProblem(types: number[]): string | null {
  const lost = (unread: Record<number, string>, read: number) => (types.includes(read) ? undefined : types.map((t) => unread[t]).find(Boolean));
  const video = lost(TS_VIDEO, 0x1b);
  if (video) return `This stream's video is ${video} in MPEG-TS, which Magpie cannot repackage, so the file would have no picture.`;
  const audio = lost(TS_AUDIO, 0x0f);
  return audio ? noSound(`This stream's audio is ${audio} in MPEG-TS, which Magpie cannot repackage.`) : null;
}

/**
 * How a single stream is written: MPEG-TS through mux.js when the playlist or
 * the first segment's bytes say MPEG-TS, else fMP4 as fetched. An init
 * segment does not make it fMP4: a DASH Initialization for MPEG-TS (or an HLS
 * EXT-X-MAP before TS segments) holds the PAT and PMT, not a moov, and
 * passing it through would put raw MPEG-TS in an .mp4.
 */
export function sinkContainer(container: MediaPlaylist['container'], first: Uint8Array): Container {
  return container === 'ts' || sniffContainer(first) === 'ts' ? 'ts' : 'fmp4';
}

/**
 * The sink for a single stream (see sinkContainer). An MPEG-TS init (a DASH
 * Initialization or an HLS EXT-X-MAP holding the PAT and PMT) goes in front
 * of every segment, as downloadPair does, so mux.js finds the program tables
 * in each one. An fMP4 init, an EXT-X-MAP left in force past a stitched fMP4
 * ad, is nothing to mux.js and is left out.
 */
function sinkFor(container: MediaPlaylist['container'], first: Uint8Array, write: Write, durationSec: number): Sink {
  if (sinkContainer(container, first) === 'fmp4') return passthroughSink(write);
  const ts = tsSink(write, durationSec);
  /** Whether the stream's program map has been read, to refuse one mux.js would repackage in half (see tsProblem). */
  let checked = false;
  return {
    push: async (segment, segInit) => {
      const data = segInit && initContainer(segInit, 'ts') === 'ts' ? joinBytes(segInit, segment) : segment;
      const types = checked ? null : tsStreamTypes(data);
      if (types) {
        checked = true;
        const problem = tsProblem(types);
        if (problem) throw new Error(problem);
      }
      return ts.push(data, null);
    },
    discontinuity: (atSec) => ts.discontinuity(atSec),
    flush: () => ts.flush(),
    get firstInit() {
      return ts.firstInit;
    },
    get end() {
      return ts.end;
    },
  };
}

/**
 * How one side of a merge is written. The playlist decides: fMP4 as fetched,
 * or MPEG-TS (packed ADTS audio too) through tsTrackProducer. A playlist that
 * does not say, an HLS one without EXT-X-MAP whose segment names give nothing
 * away, is MPEG-TS unless every segment has an init. Merger checks the choice
 * against the first segment.
 */
function pairContainer(media: MediaPlaylist): Container {
  if (media.container !== 'unknown') return media.container;
  return isFmp4(media) ? 'fmp4' : 'ts';
}

/**
 * How one side of a merge is written once its init segment is fetched: the
 * init's bytes decide when they tell, else the playlist (`listed`, see
 * pairContainer). hls.ts calls any playlist with an EXT-X-MAP fMP4, but an
 * MPEG-TS stream may carry one too, holding the PAT and PMT. Sync bytes at 0
 * and 188 (or one 188 byte packet) are MPEG-TS; an ftyp, moov or styp box at
 * the start is fMP4.
 */
export function initContainer(init: Uint8Array | null, listed: Container): Container {
  if (!init) return listed;
  if (init[0] === 0x47 && (init.byteLength === 188 || init[188] === 0x47)) return 'ts';
  const type = init.byteLength >= 8 ? String.fromCharCode(init[4]!, init[5]!, init[6]!, init[7]!) : '';
  return type === 'ftyp' || type === 'moov' || type === 'styp' ? 'fmp4' : listed;
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** Seconds within which two segment times are the same time: timeline starts are ticks over a timescale, divided in floating point. */
const SAME_TIME = 0.001;
/**
 * Seconds of space between the last segment written and the next one that
 * still count as no gap. Timelines can leave a few ticks between S entries;
 * a missing segment is a second or more.
 */
const GAP_TOLERANCE = 0.1;

/**
 * Where one side of a live DASH recording stands, kept as Period time, not
 * segment numbers: a $Time$ SegmentTimeline numbers its segments from
 * startNumber on every reload, and packagers rarely move startNumber as the
 * window slides, so one number names a newer segment each time. A segment's
 * start in Period seconds is the same in every reload, for a timeline and for
 * the $Number$ form (number k starts at k segment durations).
 *
 * A segment that fails to load is not given up at once: while no later
 * segment of the side has loaded, it sits at the live edge and is most likely
 * not published yet (the clock and a held MPD run a little ahead of the
 * packager, and a stream that is ending still names the next number), so the
 * next pass asks for it again. Once a later segment loads, the failed ones
 * before it are a gap.
 */
export class LiveCursor {
  /** Start and end, in Period seconds, of the last segment written; undefined before the first. */
  last: { start: number; end: number } | undefined;
  /** Passes in a row that had segments to fetch and loaded none of them (see endPass). */
  deadPasses = 0;
  /** When the first of those passes began, epoch ms; undefined while the side loads. */
  private deadSince: number | undefined;
  /** When the current pass began, epoch ms. */
  private passAt = 0;
  /** Seconds of the longest segment the last pass with any to fetch asked for. */
  private segmentSec = 0;
  private missed = false;
  private tried = false;
  private got = false;

  /** `now` reads the clock in epoch ms; tests pass their own. */
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * The segments of `window` still to fetch, oldest first: those that start
   * after the last one written, or before the first, those that end after
   * `startSec`. `gap` is true when the window has moved past segments never
   * written. `restarted` is true when the whole window ends well before the
   * last one written starts, by more than three segments or the window's own
   * length, the same margin the HLS recorder gives a stale playlist: the
   * encoder restarted its clock inside the same Period, nothing in the window
   * starts after `last`, and without this the side would wait for ever with no
   * note. The cursor then starts over at the window's first segment. Starts a
   * pass (see endPass).
   */
  fresh(window: HlsSegment[], startSec: number): { segments: HlsSegment[]; gap: boolean; restarted: boolean } {
    this.missed = false;
    this.got = false;
    this.passAt = this.now();
    const newest = window.at(-1);
    const span = newest ? Math.max(3 * newest.duration, newest.start + newest.duration - window[0]!.start) : 0;
    const restarted = !!this.last && !!newest && newest.start + newest.duration < this.last.start - span - SAME_TIME;
    if (restarted) this.last = undefined;
    const last = this.last;
    let segments: HlsSegment[];
    let gap = false;
    if (restarted) segments = window;
    else if (last === undefined) segments = window.filter((s) => s.start + s.duration > startSec + SAME_TIME);
    else {
      segments = window.filter((s) => s.start > last.start + SAME_TIME);
      gap = segments.length > 0 && segments[0]!.start > last.end + GAP_TOLERANCE;
    }
    this.tried = segments.length > 0;
    if (this.tried) this.segmentSec = segments.reduce((m, s) => Math.max(m, s.duration), 0);
    return { segments, gap, restarted };
  }

  /** A segment was written. True when one before it in this pass failed, which leaves a gap. */
  loaded(segment: HlsSegment): boolean {
    const gap = this.missed;
    this.missed = false;
    this.got = true;
    this.deadPasses = 0;
    this.deadSince = undefined;
    this.last = { start: segment.start, end: segment.start + segment.duration };
    return gap;
  }

  /** A segment failed to load. Asked for again next pass unless a later one loads first. */
  failed(): void {
    this.missed = true;
  }

  /**
   * Close a pass and say whether the side is dead. A pass that had segments
   * to fetch and loaded none counts; one that loaded any resets the count,
   * and one with nothing new leaves it. A segment that is only late loads
   * within a few passes, so a side is dead, refused for good by the server
   * (an expired token: 401 or 403 on every segment), only once it has loaded
   * nothing for the longest of LIVE_MAX_FAILURES passes, LIVE_DEAD_MS of wall
   * clock from the start of the first of them, and LIVE_DEAD_SEGMENTS times
   * the segments it asks for. A count of passes alone is a few seconds at the
   * fastest reload, shorter than a slow packager takes to publish one long
   * segment.
   */
  endPass(): boolean {
    if (this.tried && !this.got) {
      this.deadPasses++;
      this.deadSince ??= this.passAt;
    }
    this.tried = false;
    if (this.deadSince === undefined || this.deadPasses < LIVE_MAX_FAILURES) return false;
    return this.now() - this.deadSince >= Math.max(LIVE_DEAD_MS, LIVE_DEAD_SEGMENTS * this.segmentSec * 1000);
  }
}

/**
 * Where a live recording starts, in Period seconds: LIVE_LEAD_IN back from the
 * live edge, as for HLS, always taking in the newest segment. Undefined while
 * nothing is out.
 */
export function liveStartSec(window: HlsSegment[], leadInSec: number): number | undefined {
  const media: MediaPlaylist = { kind: 'media', segments: window, targetDuration: 0, mediaSequence: 0, endList: false, totalDuration: 0, twitch: false, container: 'fmp4' };
  return window[liveStartIndex(media, leadInSec)]?.start;
}

/**
 * Why a reloaded MPD is no longer the presentation a recording started on, or
 * null. Another Period (by id, or by start when the MPD gives no ids) is
 * usually an ad break or the next programme, and a new availabilityStartTime
 * restarts the segment clock; neither continues the same file. Turning static
 * at the end keeps the Period and is not a change.
 */
export function periodChange(from: DashManifest, to: DashManifest): string | null {
  const moved = from.periodId !== undefined || to.periodId !== undefined ? from.periodId !== to.periodId : from.periodStart !== to.periodStart;
  if (moved) return LIVE_PERIOD;
  const was = from.live?.availabilityStartTime;
  const now = to.live?.availabilityStartTime;
  return was !== undefined && now !== undefined && was !== now ? LIVE_RESTART : null;
}

/** Milliseconds between reloads of a live MPD (see MPD_RELOAD_DEFAULT). */
export function liveReloadMs(live: DashLive | undefined): number {
  return Math.min(MPD_RELOAD_MAX, Math.max(MPD_RELOAD_MIN, live?.minimumUpdatePeriod ?? MPD_RELOAD_DEFAULT)) * 1000;
}

function findRep(manifest: DashManifest, id: string, type: 'video' | 'audio'): DashRepresentation | undefined {
  return (type === 'video' ? manifest.video : manifest.audio).find((r) => r.id === id);
}

/** Fetch for a live pass: a segment that fails to load comes back null, and LiveCursor decides between asking again and a gap. */
function liveFetch(segments: HlsSegment[]): PassSide['fetch'] {
  return async (i, signal) => {
    const seg = segments[i]!;
    try {
      return await fetchBytes(seg.uri, { signal, byteRange: seg.byteRange });
    } catch (e) {
      // Not out yet, expired or unreachable; anything else (or a cancel) ends the job.
      if (signal.aborted || !(e instanceof HttpError || e instanceof TypeError)) throw e;
      return null;
    }
  };
}

/** The first UTCTiming element Magpie reads: the time in the element itself, in the body of a GET, or in the Date header of a HEAD. */
export function supportedTiming(timings: DashUtcTiming[]): DashUtcTiming | undefined {
  return timings.find((t) => /^urn:mpeg:dash:utc:(direct|http-xsdate|http-iso|http-head):201[24]$/i.test(t.schemeIdUri));
}

/**
 * Seconds the server's clock is ahead of the local one, from the MPD's first
 * UTCTiming element Magpie reads. Which live segments exist follows the clock,
 * and a local clock a segment off asks for segments not out yet or misses the
 * newest. 0 without such an element, or when its time server does not answer
 * within CLOCK_TIMEOUT. http-head reads the Date header, which counts whole
 * seconds, so it is good to about a second; segments are longer than that.
 */
export async function clockOffset(timings: DashUtcTiming[], manifestUrl: string, allow: (uri: string) => Promise<void>, signal: AbortSignal): Promise<number> {
  const timing = supportedTiming(timings);
  if (!timing) return 0;
  if (/:direct:/i.test(timing.schemeIdUri)) {
    const server = utcTimingTime(timing);
    return server === undefined ? 0 : server - Date.now() / 1000;
  }
  const quick = new AbortController();
  const timer = setTimeout(() => quick.abort(), CLOCK_TIMEOUT);
  const cancel = () => quick.abort();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    // The value may list several servers; the first will do.
    const url = new URL(timing.value.split(/\s+/)[0]!, manifestUrl).href;
    await allow(url);
    const head = /:http-head:/i.test(timing.schemeIdUri);
    const sent = Date.now();
    const body = head ? await headDate(url, quick.signal) : new TextDecoder().decode(await fetchBytes(url, { signal: quick.signal, retries: 0 }));
    const server = utcTimingTime(timing, body);
    if (server === undefined) return 0;
    // The server read its clock about halfway through the round trip. A Date header drops the fraction of its
    // second, so the time it names was on average half a second earlier than the read.
    return server + (head ? 0.5 : 0) - (sent + Date.now()) / 2000;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

/** The Date header of a HEAD request, for the http-head UTCTiming scheme. Undefined when the server sends none. */
async function headDate(url: string, signal: AbortSignal): Promise<string | undefined> {
  const res = await fetch(url, { method: 'HEAD', credentials: 'include', cache: 'no-store', signal });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.headers.get('date') ?? undefined;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

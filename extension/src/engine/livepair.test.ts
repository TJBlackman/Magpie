import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candidate, Inspection, Job } from '../core/types';
import { DEFAULT_SETTINGS } from '../core/settings';
import { Engine } from './engine';
import { boxes, trackHandlers, trackTimescales } from './mux';
import { fragmentsWithin } from './plain';
import type { Platform } from './platform';

const media = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'testsite', 'public', 'media');
const noFixture = !existsSync(join(media, 'hls-altaudio', 'video', 'seg000.m4s')) || !existsSync(join(media, 'hls-altaudio-ts', 'video', 'seg000.ts'));

const CAM = 'https://live.example/cam/';
const MASTER = `${CAM}playlist.m3u8`;
const FIRST = 6800;
/** Segments of the fixture: five of video, and five of audio that matter (the sixth is one 21 ms frame). */
const CLIP = 5;

interface StreamOptions {
  /** 'ts' replays the MPEG-TS fixture, where neither playlist lists an init. */
  container?: 'fmp4' | 'ts';
  /** How many segments the stream runs before EXT-X-ENDLIST. Past the clip it plays again behind a discontinuity. */
  length?: number;
  /** Leave EXT-X-PROGRAM-DATE-TIME out of both playlists. */
  undated?: boolean;
  /** The audio playlist tags no discontinuity where the clip plays again, though its clock restarts too. */
  audioUntagged?: boolean;
  /** After this many loads of the video playlist, the playlists named for older sessions answer 404, as when a stream is published anew. */
  renameAt?: number;
  /** After this many loads of the video playlist the audio playlist answers 404 for good, whatever its name. */
  audioGoneAt?: number;
  /** Audio segments from this number on answer 403, as with a token that expired, while the playlists still load. */
  audioRefusedFrom?: number;
  /** The master lists a second audio init for segments from this number on. */
  newInitAt?: number;
  /** The clock stands still: every load lists the same window, as two reads a moment apart do. */
  frozen?: boolean;
  /** Not live: both playlists list every segment and end, as a finished stream's do. */
  vod?: boolean;
  /**
   * The audio is published this many segments ahead of the video, as a packager that transcodes the picture
   * does: both windows hold four segments, the audio's reaching that much later and beginning that much later.
   * The stream starts with a full video window.
   */
  audioAhead?: number;
}

/**
 * A live stream as a packager with separate audio serves it, replayed from
 * the hls-altaudio fixtures: a master that names its playlists after the
 * session that asked (other names on every read), a video only playlist and
 * an audio only one numbered alike, the audio dated 23 ms behind. Its clock
 * moves one 4 s segment per load of the video playlist. Segment n is the
 * clip's segment n % 5, so a stream longer than the clip restarts its
 * timestamps every five segments, behind an EXT-X-DISCONTINUITY.
 */
function stream(opts: StreamOptions = {}) {
  const fixture = join(media, opts.container === 'ts' ? 'hls-altaudio-ts' : 'hls-altaudio');
  const ext = opts.container === 'ts' ? 'ts' : 'm4s';
  const length = opts.length ?? CLIP;
  const t0 = Date.parse('2026-12-02T16:30:00.000Z');
  let sessions = 0;
  let loads = 0;
  /** Sessions the server still knows, once it has forgotten the old ones. */
  let minSession = 0;
  const fetched = { video: [] as number[], audio: [] as number[] };
  const masters: string[] = [];

  const playlist = (side: 'video' | 'audio') => {
    if (side === 'video' && !opts.frozen) loads++;
    const ahead = opts.audioAhead ?? 0;
    const edge = opts.vod ? FIRST + length : Math.min(FIRST + length, FIRST + (ahead ? 3 : 1) + loads);
    // The audio's window is as long as the video's and reaches `ahead` segments further, while the stream lasts.
    const newest = side === 'audio' ? Math.min(FIRST + length, edge + ahead) : edge;
    const from = opts.vod ? FIRST : Math.max(FIRST, (side === 'audio' ? edge + ahead : edge) - 4);
    let body = `#EXTM3U\n#EXT-X-TARGETDURATION:0.05\n#EXT-X-MEDIA-SEQUENCE:${from}\n`;
    const tagged = (s: number) => s > FIRST && (s - FIRST) % CLIP === 0 && !(side === 'audio' && opts.audioUntagged);
    // The discontinuities that left the window, as the spec asks.
    body += `#EXT-X-DISCONTINUITY-SEQUENCE:${Array.from({ length: from - FIRST }, (_, i) => FIRST + i).filter(tagged).length}\n`;
    let init = '';
    for (let s = from; s < newest; s++) {
      if (tagged(s)) body += '#EXT-X-DISCONTINUITY\n';
      if (ext === 'm4s') {
        const name = side === 'audio' && opts.newInitAt !== undefined && s >= opts.newInitAt ? 'init2.mp4' : 'init.mp4';
        if (name !== init) body += `#EXT-X-MAP:URI="${side}_${name}"\n`;
        init = name;
      }
      if (!opts.undated) body += `#EXT-X-PROGRAM-DATE-TIME:${new Date(t0 + (s - FIRST) * 4000 + (side === 'audio' ? 23 : 0)).toISOString()}\n`;
      body += `#EXTINF:4.000,\n${side}_${s}.${ext}\n`;
    }
    // Both playlists end with the stream, when the video has its last segment.
    if (edge === FIRST + length) body += '#EXT-X-ENDLIST\n';
    return body;
  };

  const fetch = vi.fn(async (url: string) => {
    const u = new URL(url);
    const name = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
    if (url.split('?')[0] === MASTER) {
      masters.push(url);
      const session = `session${10000000 + ++sessions}`;
      return new Response(
        `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,NAME="Audio-1",GROUP-ID="1",LANGUAGE="en-us",AUTOSELECT=YES,DEFAULT=YES,URI="chunklist_${session}_ao_b500000_cmaf.m3u8"\n` +
          `#EXT-X-STREAM-INF:BANDWIDTH=1384000,CODECS="avc1.4d4028,mp4a.40.2",RESOLUTION=1280x720,AUDIO="1"\nchunklist_${session}_vo_b1200000_cmaf.m3u8\n`,
      );
    }
    const list = /^chunklist_session(\d+)_(vo|ao)_/.exec(name);
    if (list) {
      const side = list[2] === 'vo' ? 'video' : 'audio';
      if (opts.renameAt !== undefined && loads >= opts.renameAt && minSession === 0) minSession = 10000000 + sessions + 1;
      if (Number(list[1]) < minSession) return new Response('gone', { status: 404 });
      if (side === 'audio' && opts.audioGoneAt !== undefined && loads >= opts.audioGoneAt) return new Response('gone', { status: 404 });
      return new Response(playlist(side));
    }
    const init = /^(video|audio)_(init2?)\.mp4$/.exec(name);
    if (init) {
      const bytes = new Uint8Array(readFileSync(join(fixture, init[1]!, init[1] === 'video' ? 'init_1.mp4' : 'init_0.mp4')));
      // Another init is the same one with a free box behind it: other bytes, the same track.
      return new Response(init[2] === 'init2' ? new Uint8Array([...bytes, 0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]) : bytes);
    }
    const seg = /^(video|audio)_(\d+)\.(m4s|ts)$/.exec(name);
    if (seg) {
      const side = seg[1] as 'video' | 'audio';
      if (side === 'audio' && opts.audioRefusedFrom !== undefined && Number(seg[2]) >= opts.audioRefusedFrom) return new Response('expired', { status: 403 });
      fetched[side].push(Number(seg[2]));
      return new Response(readFileSync(join(fixture, side, `seg00${(Number(seg[2]) - FIRST) % CLIP}.${ext}`)));
    }
    return new Response('not found', { status: 404 });
  });
  return { fetch, fetched, masters };
}

function candidate(url: string, extra: Partial<Candidate> = {}): Candidate {
  return { id: 'c1', tabId: 1, url, kind: 'hls', mime: '', contentLength: null, pageUrl: 'https://site.example/cam', pageTitle: 'Cam', referer: '', seenAt: 0, live: true, ...extra };
}

/** One fragment of a saved file: its track and where it starts on the file's clock, in seconds. */
interface Fragment {
  track: 'video' | 'audio';
  start: number;
}

/**
 * The tracks of a saved file and its fragments in file order. The file is saved as a plain MP4, with the
 * fragments it was written as still inside its mdat, and their times are how these tests tell what was recorded.
 */
async function describeFile(blob: Blob): Promise<{ tracks: string[]; fragments: Fragment[] }> {
  const saved = new Uint8Array(await blob.arrayBuffer());
  expect([...boxes(saved, 0, saved.byteLength)].map((b) => b.type)).toEqual(['ftyp', 'free', 'mdat', 'moov']);
  const data = fragmentsWithin(saved);
  const top = [...boxes(data, 0, data.byteLength)];
  const moov = top.find((b) => b.type === 'moov')!;
  const init = data.subarray(0, moov.end);
  const handlers = trackHandlers(init);
  const timescales = trackTimescales(init);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const fragments: Fragment[] = [];
  for (const moof of top.filter((b) => b.type === 'moof')) {
    for (const traf of boxes(data, moof.body, moof.end, 'traf')) {
      let id = 0;
      for (const tfhd of boxes(data, traf.body, traf.end, 'tfhd')) id = dv.getUint32(tfhd.body + 4);
      for (const tfdt of boxes(data, traf.body, traf.end, 'tfdt')) {
        const time = data[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4);
        fragments.push({ track: handlers.get(id) === 'soun' ? 'audio' : 'video', start: time / timescales.get(id)! });
      }
    }
  }
  return { tracks: [...handlers.values()].sort(), fragments };
}

const starts = (fragments: Fragment[], track: 'video' | 'audio') => fragments.filter((f) => f.track === track).map((f) => Math.round(f.start * 100) / 100);

/** Inspect `c`, then record its first quality, held in memory as in a Firefox private window, until the job is saved or fails. */
async function record(c: Candidate, opts: { partBytes?: number; freshUrl?: Platform['freshUrl']; defaults?: boolean; onJob?: (job: Job, engine: Engine) => void } = {}) {
  const saved: { filename: string; blob: Blob }[] = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = (blob: Blob | MediaSource) => {
    const u = `blob:test/${blobs.size}`;
    blobs.set(u, blob as Blob);
    return u;
  };
  URL.revokeObjectURL = () => {};
  const notes = new Set<string>();
  let last: Job | undefined;
  let finish!: (failed?: Job) => void;
  const over = new Promise<Job | undefined>((resolve) => (finish = resolve));
  const host: Platform = {
    setHeaderRule: async () => {},
    saveBlob: async (u, filename) => void saved.push({ filename, blob: blobs.get(u)! }),
    jobsChanged: (jobs) => {
      for (const job of jobs) {
        last = job;
        if (job.note) notes.add(job.note);
        if (job.state === 'error') finish(job);
        opts.onJob?.(job, engine);
      }
    },
    archive: async () => {
      finish();
      return true;
    },
    freshUrl: opts.freshUrl,
  };
  const engine = new Engine(host, opts.partBytes, opts.defaults ? undefined : { silentMs: 1500, relocateMs: 100, staleMs: 300, holdMs: 200 });
  if (!opts.defaults) engine.configure({ ...DEFAULT_SETTINGS, waitForRestart: false });
  const inspected = await engine.inspect(c);
  if (!inspected.ok) throw new Error(inspected.error);
  const started = await engine.start(c, 'v0');
  if (!started.ok) throw new Error(started.error);
  const failed = await over;
  return { failed, saved, notes: [...notes], job: last!, inspection: inspected.value, engine };
}

describe('a live HLS stream with its sound in a playlist of its own', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { persist: async () => false, getDirectory: async () => Promise.reject(new Error('no OPFS here')) } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.skipIf(noFixture)('offers each quality with its audio, as a live stream, and never the audio alone', async () => {
    const s = stream();
    vi.stubGlobal('fetch', s.fetch);
    const r = await new Engine({ setHeaderRule: async () => {}, saveBlob: async () => undefined, jobsChanged: () => {}, archive: async () => true }).inspect(candidate(MASTER, { live: undefined }));
    const i = (r.ok ? r.value : null) as Inspection;
    expect(i.variants).toHaveLength(1);
    expect(i.variants[0]).toMatchObject({ resolution: '1280x720', audioLabel: 'Audio-1' });
    expect(i.variants[0]!.audioUri).toMatch(/_ao_b500000_cmaf\.m3u8$/);
    // The audio playlist has no end, so the stream is live whatever the page's reloads said.
    expect(i.live).toBe(true);
    expect(i.notes.join(' ')).toMatch(/Starts about 30 seconds back/);
    expect(i.notes.join(' ')).not.toMatch(/video only/i);
  });

  for (const container of ['fmp4', 'ts'] as const) {
    it.skipIf(noFixture)(`records video and audio into one file (${container})`, async () => {
      const s = stream({ container });
      vi.stubGlobal('fetch', s.fetch);
      const { failed, saved, job } = await record(candidate(MASTER));
      expect(failed?.error).toBeUndefined();
      expect(saved).toHaveLength(1);
      expect(saved[0]!.filename).toMatch(/^Cam \[720p\] \d{4}-\d\d-\d\d \d\d\.\d\d\.mp4$/);
      const file = await describeFile(saved[0]!.blob);
      expect(file.tracks).toEqual(['soun', 'vide']);
      // Every segment of both sides, once, in order.
      const all = Array.from({ length: CLIP }, (_, i) => FIRST + i);
      expect(s.fetched.video).toEqual(all);
      expect(s.fetched.audio).toEqual(all);
      expect(job.segmentsDone).toBe(CLIP);
      expect(job.duration).toBe(20);
      // Both tracks start at 0 and run on in step: the video every 4 s, the audio beside it. (The MPEG-TS
      // fixture's audio leads its video by one frame, so the video starts 0.02 s in.)
      for (const [i, t] of starts(file.fragments, 'video').entries()) expect(Math.abs(t - i * 4)).toBeLessThan(0.05);
      const audio = starts(file.fragments, 'audio');
      expect(audio[0]).toBeLessThan(0.1);
      expect(audio.at(-1)).toBeGreaterThan(15.9);
      // Interleaved: the audio of a segment never waits for the end of the video.
      const order = file.fragments.map((f) => f.track[0]).join('');
      expect(order.indexOf('a')).toBeLessThan(3);
      expect(order.lastIndexOf('v')).toBeGreaterThan(order.indexOf('a'));
    });
  }

  for (const undated of [false, true]) {
    it.skipIf(noFixture)(`starts both tracks together when the audio is published ahead of the video (${undated ? 'no dates' : 'dated'})`, async () => {
      // The first windows: video segments 0 to 2, audio segments 1 to 3. The picture of segment 0 has no sound to go with.
      const s = stream({ audioAhead: 1, undated });
      vi.stubGlobal('fetch', s.fetch);
      const { failed, saved, job } = await record(candidate(MASTER));
      expect(failed?.error).toBeUndefined();
      const file = await describeFile(saved[0]!.blob);
      expect(file.tracks).toEqual(['soun', 'vide']);
      // Segment 0 of the video is left out: the file starts where both tracks have something.
      const video = starts(file.fragments, 'video');
      expect(video).toHaveLength(CLIP - 1);
      expect(job.segmentsDone).toBe(CLIP - 1);
      expect(job.duration).toBe(16);
      expect(video[0]).toBeLessThan(0.1);
      expect(starts(file.fragments, 'audio')[0]).toBeLessThan(0.1);
      // With dates the video's first segment is never fetched; without, it is fetched and found to have no sound.
      expect(s.fetched.video.includes(FIRST)).toBe(undated);
      expect(s.fetched.audio).toEqual([FIRST + 1, FIRST + 2, FIRST + 3, FIRST + 4]);
      // No gap is reported: nothing was missed.
      expect(job.note ?? '').not.toMatch(/missing/);
    });
  }

  it.skipIf(noFixture)('never writes sound ahead of the picture, so Stop ends the file on both', async () => {
    // A long stream whose audio runs a segment ahead. Stopped after a few segments, the audio published past the
    // video's end stays out.
    const s = stream({ audioAhead: 1, length: 400 });
    vi.stubGlobal('fetch', s.fetch);
    const saved: Blob[] = [];
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      const u = `blob:test/${blobs.size}`;
      blobs.set(u, blob as Blob);
      return u;
    };
    URL.revokeObjectURL = () => {};
    let finish!: (job?: Job) => void;
    const over = new Promise<Job | undefined>((resolve) => (finish = resolve));
    const engine = new Engine(
      {
        setHeaderRule: async () => {},
        saveBlob: async (u) => void saved.push(blobs.get(u)!),
        jobsChanged: (jobs) => jobs.forEach((j) => j.state === 'error' && finish(j)),
        archive: async () => {
          finish();
          return true;
        },
      },
      undefined,
      { silentMs: 1500, relocateMs: 100, staleMs: 300, holdMs: 200 },
    );
    const started = await engine.start(candidate(MASTER), 'v0');
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(s.fetched.video.length).toBeGreaterThanOrEqual(4));
    engine.stop(started.value.id);
    expect((await over)?.error).toBeUndefined();
    const file = await describeFile(saved[0]!);
    const video = starts(file.fragments, 'video');
    const audio = starts(file.fragments, 'audio');
    // The last audio segment starts no later than the last video segment ends: 4 s segments, so within one of them.
    expect(audio.at(-1)!).toBeLessThan(video.at(-1)! + 4 + 0.1);
    expect(audio.at(-1)!).toBeGreaterThan(video.at(-1)! - 4.1);
    expect(s.fetched.audio.length).toBeLessThanOrEqual(s.fetched.video.length + 1);
  });

  it.skipIf(noFixture)('lines the two sides up by their window ends when the playlists carry no dates', async () => {
    const s = stream({ undated: true });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    const file = await describeFile(saved[0]!.blob);
    expect(file.tracks).toEqual(['soun', 'vide']);
    expect(s.fetched.audio).toEqual(s.fetched.video);
    expect(starts(file.fragments, 'video').slice(0, 5)).toEqual([0, 4, 8, 12, 16]);
  });

  for (const container of ['fmp4', 'ts'] as const) {
    it.skipIf(noFixture)(`carries both tracks on together across a discontinuity (${container})`, async () => {
      // Twice the clip: segment 5 starts the clip again, its timestamps back at 0, behind a discontinuity on both sides.
      const s = stream({ container, length: 2 * CLIP });
      vi.stubGlobal('fetch', s.fetch);
      const { failed, saved, job } = await record(candidate(MASTER));
      expect(failed?.error).toBeUndefined();
      expect(saved).toHaveLength(1);
      const file = await describeFile(saved[0]!.blob);
      expect(job.segmentsDone).toBe(2 * CLIP);
      // The file runs on at 20 s where the stream's clock went back to 0.
      const video = starts(file.fragments, 'video');
      expect(video).toHaveLength(10);
      for (const [i, t] of video.entries()) expect(Math.abs(t - i * 4)).toBeLessThan(0.1);
      const audio = starts(file.fragments, 'audio');
      // Nothing of either track lands before what was written: no fragment starts earlier than the one before it.
      for (const list of [video, audio]) for (let i = 1; i < list.length; i++) expect(list[i]!).toBeGreaterThan(list[i - 1]!);
      // After the cut the audio is where it was against the video before it: within a frame or two.
      const firstAfter = audio.find((t) => t > 19.5)!;
      expect(Math.abs(firstAfter - 20)).toBeLessThan(0.1);
    });
  }

  it.skipIf(noFixture)('carries on a side alone when the other never tags its discontinuity', async () => {
    const s = stream({ length: 2 * CLIP, audioUntagged: true });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved, job } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    const file = await describeFile(saved[0]!.blob);
    expect(job.segmentsDone).toBe(2 * CLIP);
    // The video waited for the audio's change, gave up, and carried on from its own end.
    const video = starts(file.fragments, 'video');
    expect(video).toHaveLength(10);
    for (const [i, t] of video.entries()) expect(Math.abs(t - i * 4)).toBeLessThan(0.1);
    expect(file.tracks).toEqual(['soun', 'vide']);
  });

  it.skipIf(noFixture)('follows a stream published anew to the playlists the master names now, with both sides', async () => {
    const s = stream({ renameAt: 3 });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved, notes, job } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(notes.some((n) => n.startsWith('The stream moved to a new address'))).toBe(true);
    // The new playlists number and date their segments the same way, so nothing is missed or repeated.
    const all = Array.from({ length: CLIP }, (_, i) => FIRST + i);
    expect(s.fetched.video).toEqual(all);
    expect(s.fetched.audio).toEqual(all);
    expect(job.segmentsDone).toBe(CLIP);
    expect((await describeFile(saved[0]!.blob)).tracks).toEqual(['soun', 'vide']);
  });

  for (const outage of ['both', 'audio', 'end signal', 'frozen'] as const) {
    it.skipIf(noFixture)(`resumes after nearly five minutes with no repeated footage (${outage})`, async () => {
      vi.useFakeTimers();
      const s = stream();
      const begin = Date.now();
      const held = new Map<string, string>();
      vi.stubGlobal('fetch', async (url: string) => {
        const side = url.includes('_vo_') ? 'video' : url.includes('_ao_') ? 'audio' : null;
        if (!side) return s.fetch(url);
        // Even a freshly issued master points to the same stopped broadcast.
        if (s.fetched.audio.length >= 2 && Date.now() - begin < 296_000) {
          if (outage === 'both' || (outage === 'audio' && side === 'audio')) return new Response('', { status: 404 });
          return new Response(held.get(side)! + (outage === 'end signal' ? '#EXT-X-ENDLIST\n' : ''));
        }
        const body = (await (await s.fetch(url)).text()).replace('DURATION:0.05', 'DURATION:4');
        held.set(side, body);
        return new Response(body);
      });
      const deadlines = new Set<number>();
      const recording = record(candidate(MASTER), {
        defaults: true,
        onJob: (j, engine) => {
          if (j.retryUntil) deadlines.add(j.retryUntil);
          if (j.retryUntil && j.segmentsDone === CLIP) engine.stop(j.id);
        },
      });
      await vi.advanceTimersByTimeAsync(290_000);
      expect(deadlines.size).toBe(1);
      expect([...deadlines][0]! - begin).toBeGreaterThanOrEqual(300_000);
      expect(s.fetched.video).toEqual([FIRST, FIRST + 1]);
      expect(s.fetched.audio).toEqual(s.fetched.video);
      await vi.advanceTimersByTimeAsync(30_000);
      const { failed, saved, job } = await recording;
      expect(failed).toBeUndefined();
      expect(job.retryUntil).toBeUndefined();
      expect(saved).toHaveLength(1);
      expect(s.fetched.video).toEqual(Array.from({ length: CLIP }, (_, i) => FIRST + i));
      expect(s.fetched.audio).toEqual(s.fetched.video);
      const { fragments } = await describeFile(saved[0]!.blob);
      for (const side of ['video', 'audio'] as const) {
        const timeline = starts(fragments, side);
        expect(timeline).toHaveLength(CLIP);
        timeline.forEach((t, i) => expect(Math.abs(t - i * 4)).toBeLessThan(0.1));
      }
    });
  }

  it.skipIf(noFixture)('joins both tracks at the last frame when the live window moved past the outage', async () => {
    vi.useFakeTimers();
    const s = stream({ length: 9 });
    const start = Date.now();
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.includes('_vo_') && !url.includes('_ao_')) return s.fetch(url);
      // Video advances during a minute of unavailable audio. The last
      // window holds segments 5 through 8, on a clock that starts over.
      if (url.includes('_ao_') && s.fetched.audio.length >= 2 && Date.now() - start < 60_000) {
        return new Response('', { status: 404 });
      }
      const body = (await (await s.fetch(url)).text()).replace('DURATION:0.05', 'DURATION:4');
      // A republished stream may start counting from zero and omit the cut.
      return new Response(Date.now() - start < 60_000 ? body : body.replace(/MEDIA-SEQUENCE:\d+/, 'MEDIA-SEQUENCE:0').replace('#EXT-X-DISCONTINUITY\n', ''));
    });
    const recording = record(candidate(MASTER), {
      defaults: true,
      onJob: (j, engine) => {
        if (j.retryUntil && j.segmentsDone === 6) engine.stop(j.id);
      },
    });
    await vi.advanceTimersByTimeAsync(70_000);
    const { failed, saved, job } = await recording;
    expect(failed).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(job.duration).toBe(24);
    expect(s.fetched.video).toEqual([0, 1, 5, 6, 7, 8].map((n) => FIRST + n));
    expect(s.fetched.audio).toEqual(s.fetched.video);
    const { fragments } = await describeFile(saved[0]!.blob);
    for (const side of ['video', 'audio'] as const) {
      const times = starts(fragments, side);
      expect(times).toHaveLength(6);
      times.forEach((t, i) => expect(Math.abs(t - i * 4)).toBeLessThan(0.1));
    }
  });

  it.skipIf(noFixture)('Stop interrupts a hanging retry and saves the original file immediately', async () => {
    vi.useFakeTimers();
    const s = stream();
    let stop: (() => void) | undefined;
    let hung = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (s.fetched.audio.length < 2) return s.fetch(url);
      if (url === MASTER || !stop) return new Response('', { status: 404 });
      hung = true;
      return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
    });
    const recording = record(candidate(MASTER), {
      defaults: true,
      onJob: (j, engine) => {
        if (j.retryUntil) stop = () => engine.stop(j.id);
      },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(hung).toBe(true);
    stop!();
    await vi.advanceTimersByTimeAsync(1);
    const { failed, saved, job } = await recording;
    expect(failed).toBeUndefined();
    expect(job.duration).toBe(8);
    expect(saved).toHaveLength(1);
    expect((await describeFile(saved[0]!.blob)).tracks).toEqual(['soun', 'vide']);
  });

  it.skipIf(noFixture)('ends and saves what it has when the sound stops answering for good', async () => {
    const s = stream({ length: 400, audioGoneAt: 3 });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved, job } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(job.note).toMatch(/sound stopped answering, so the recording ended there/);
    const file = await describeFile(saved[0]!.blob);
    expect(file.tracks).toEqual(['soun', 'vide']);
    expect(starts(file.fragments, 'audio').length).toBeGreaterThan(0);
  });

  it.skipIf(noFixture)('saves both tracks at the timeout when the sound is refused while its playlist still loads', async () => {
    const s = stream({ length: 400, audioRefusedFrom: FIRST + 2 });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved, job } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(job.note).toMatch(/sound stopped answering, so the recording ended there/);
    expect(job.segmentsDone).toBe(2);
    expect(s.fetched.audio).toEqual([FIRST, FIRST + 1]);
  });

  it.skipIf(noFixture)('starts a new part where a side lists another init segment', async () => {
    const s = stream({ newInitAt: FIRST + 3 });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved, notes } = await record(candidate(MASTER));
    expect(failed?.error).toBeUndefined();
    expect(saved.map((f) => f.filename)).toEqual([expect.stringMatching(/ part 1\.mp4$/), expect.stringMatching(/ part 2\.mp4$/)]);
    expect(notes.some((n) => n.includes('carries on in a new part'))).toBe(true);
    const parts = await Promise.all(saved.map((f) => describeFile(f.blob)));
    for (const part of parts) {
      expect(part.tracks).toEqual(['soun', 'vide']);
      // Each part plays from 0 on its own, and holds both the picture and the sound.
      for (const track of ['video', 'audio'] as const) expect(starts(part.fragments, track)[0]).toBeLessThan(0.1);
    }
    // The video splits where the audio does, though its own init never changed: three segments, then two.
    expect(parts.map((p) => starts(p.fragments, 'video').length)).toEqual([3, 2]);
    expect(starts(parts[1]!.fragments, 'audio').length).toBeGreaterThanOrEqual(2);
    expect(s.fetched.audio).toEqual(Array.from({ length: CLIP }, (_, i) => FIRST + i));
  });

  it.skipIf(noFixture)('saves a recording held in memory in parts, each with both tracks from 0', async () => {
    const s = stream();
    vi.stubGlobal('fetch', s.fetch);
    // A part is full at one byte, so every video segment after the first starts the next part.
    const { failed, saved } = await record(candidate(MASTER), { partBytes: 1 });
    expect(failed?.error).toBeUndefined();
    expect(saved.length).toBeGreaterThan(1);
    for (const { blob } of saved) {
      const part = await describeFile(blob);
      expect(part.tracks).toEqual(['soun', 'vide']);
      expect(Math.min(...part.fragments.map((f) => f.start))).toBeLessThan(0.1);
    }
  });

  it.skipIf(noFixture)('fails, and saves nothing, when the audio playlist cannot be read at the start', async () => {
    const s = stream({ audioGoneAt: 0 });
    vi.stubGlobal('fetch', s.fetch);
    const engine = new Engine({ setHeaderRule: async () => {}, saveBlob: async () => undefined, jobsChanged: () => {}, archive: async () => true });
    const r = await engine.inspect(candidate(MASTER));
    expect(r.ok ? '' : r.error).toMatch(/audio rendition could not be read \(HTTP 404.*Magpie does not save a video without its sound/);
  });
});

describe('a finished HLS stream with its sound in a playlist of its own', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { persist: async () => false, getDirectory: async () => Promise.reject(new Error('no OPFS here')) } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const container of ['fmp4', 'ts'] as const) {
    it.skipIf(noFixture)(`downloads both tracks across a discontinuity, as after an ad break (${container})`, async () => {
      // The clip twice: the second run's timestamps start at 0 again, behind a discontinuity on both sides.
      const s = stream({ container, vod: true, undated: true, length: 2 * CLIP });
      vi.stubGlobal('fetch', s.fetch);
      const { failed, saved, inspection, job } = await record(candidate(MASTER, { live: undefined }));
      expect(failed?.error).toBeUndefined();
      expect(inspection.live).toBeUndefined();
      expect(inspection.variants[0]!.audioUri).toBeDefined();
      expect(job.live).toBeUndefined();
      expect(saved).toHaveLength(1);
      const file = await describeFile(saved[0]!.blob);
      expect(file.tracks).toEqual(['soun', 'vide']);
      // The second run carries on at 20 s, the playlist time, on both tracks.
      const video = starts(file.fragments, 'video');
      expect(video).toHaveLength(10);
      for (const [i, t] of video.entries()) expect(Math.abs(t - i * 4)).toBeLessThan(0.1);
      const audio = starts(file.fragments, 'audio');
      for (let i = 1; i < audio.length; i++) expect(audio[i]!).toBeGreaterThan(audio[i - 1]!);
      expect(Math.abs(audio.find((t) => t > 19.5)! - 20)).toBeLessThan(0.1);
      expect(audio.at(-1)).toBeGreaterThan(35.9);
      // Still interleaved after the cut: the second run's audio does not wait for the end of its video.
      const order = file.fragments.map((f) => f.track[0]).join('');
      expect(order.lastIndexOf('v')).toBeGreaterThan(order.lastIndexOf('a') - 3);
    });
  }

  it.skipIf(noFixture)('carries the video on by itself where only the video tags the discontinuity', async () => {
    const s = stream({ vod: true, undated: true, length: 2 * CLIP, audioUntagged: true });
    vi.stubGlobal('fetch', s.fetch);
    const { failed, saved } = await record(candidate(MASTER, { live: undefined }));
    expect(failed?.error).toBeUndefined();
    const file = await describeFile(saved[0]!.blob);
    expect(file.tracks).toEqual(['soun', 'vide']);
    const video = starts(file.fragments, 'video');
    expect(video).toHaveLength(10);
    for (const [i, t] of video.entries()) expect(Math.abs(t - i * 4)).toBeLessThan(0.1);
    // One pass in playlist order, so the two tracks stay interleaved to the end.
    const order = file.fragments.map((f) => f.track[0]).join('');
    expect(order.lastIndexOf('v')).toBeGreaterThan(order.lastIndexOf('a') - 3);
  });
});

describe('the two halves of a stream seen without their master', () => {
  const platform: Platform = { setHeaderRule: async () => {}, saveBlob: async () => undefined, jobsChanged: () => {}, archive: async () => true };
  const VIDEO = `${CAM}chunklist_session10000001_vo_b1200000_cmaf.m3u8`;
  const AUDIO = `${CAM}chunklist_session10000001_ao_b500000_cmaf.m3u8`;

  beforeEach(() => {
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { persist: async () => false, getDirectory: async () => Promise.reject(new Error('no OPFS here')) } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.skipIf(noFixture)('says a lone video playlist has no sound, and a lone audio playlist no picture', async () => {
    vi.stubGlobal('fetch', stream({ frozen: true }).fetch);
    const engine = new Engine(platform);
    const v = await engine.inspect(candidate(VIDEO, { id: 'v' }));
    expect(v.ok && v.value.tracks).toBe('video');
    expect(v.ok && v.value.notes.join(' ')).toMatch(/carries video only/);
    const other = new Engine(platform);
    const a = await other.inspect(candidate(AUDIO, { id: 'a' }));
    expect(a.ok && a.value.tracks).toBe('audio');
    expect(a.ok && a.value.variants[0]!.audioOnly).toBe(true);
  });

  it.skipIf(noFixture)('pairs them whichever is seen first, so the video row saves both and the audio row folds under it', async () => {
    for (const order of [
      ['v', 'a'],
      ['a', 'v'],
    ]) {
      vi.stubGlobal('fetch', stream({ frozen: true }).fetch);
      const engine = new Engine(platform);
      const rows = { v: candidate(VIDEO, { id: 'v' }), a: candidate(AUDIO, { id: 'a' }) };
      const seen: Record<string, Inspection> = {};
      for (const id of order) {
        const r = await engine.inspect(rows[id as 'v' | 'a']);
        if (!r.ok) throw new Error(r.error);
        seen[id] = r.value;
      }
      // The audio's inspection names the video row to fold under, whichever came first.
      if (order[0] === 'v') expect(seen.a!.pairedWith).toBe('v');
      else expect(seen.v!.children).toEqual([AUDIO]);
      // Opened again, the video row has its sound, and no warning.
      const again = await engine.inspect(rows.v);
      expect(again.ok && again.value.variants[0]!.audioUri).toBe(AUDIO);
      expect(again.ok && again.value.tracks).toBeUndefined();
      expect(again.ok && again.value.notes.join(' ')).not.toMatch(/video only/);
    }
  });

  it.skipIf(noFixture)('records both from the video row', async () => {
    const s = stream({ frozen: true });
    vi.stubGlobal('fetch', s.fetch);
    const saved: Blob[] = [];
    const blobs = new Map<string, Blob>();
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      const u = `blob:test/${blobs.size}`;
      blobs.set(u, blob as Blob);
      return u;
    };
    URL.revokeObjectURL = () => {};
    let finish!: (job?: Job) => void;
    const over = new Promise<Job | undefined>((resolve) => (finish = resolve));
    const recorder = new Engine(
      {
        setHeaderRule: async () => {},
        saveBlob: async (u) => void saved.push(blobs.get(u)!),
        jobsChanged: (jobs) => jobs.forEach((j) => j.state === 'error' && finish(j)),
        archive: async () => {
          finish();
          return true;
        },
      },
      undefined,
      { silentMs: 1500, relocateMs: 100, staleMs: 300, holdMs: 200 },
    );
    await recorder.inspect(candidate(AUDIO, { id: 'a' }));
    await recorder.inspect(candidate(VIDEO, { id: 'v' }));
    const started = await recorder.start(candidate(VIDEO, { id: 'v' }), 'v0');
    expect(started.ok).toBe(true);
    // The window stands still, so the recording has all it lists at once: stop it there.
    await vi.waitFor(() => expect(s.fetched.audio).toHaveLength(1));
    if (started.ok) recorder.stop(started.value.id);
    const failed = await over;
    expect(failed?.error).toBeUndefined();
    const file = await describeFile(saved[0]!);
    expect(file.tracks).toEqual(['soun', 'vide']);
    expect(s.fetched.audio).toEqual(s.fetched.video);
  });
});

// @vitest-environment jsdom
// jsdom for DOMParser, which parseMpd needs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candidate, Job } from '../core/types';
import { Engine } from './engine';
import { boxes, trackHandlers, trackTimescales } from './mux';
import { fragmentsWithin } from './plain';
import type { Platform } from './platform';

/**
 * How a live recording behaves around an interruption that is not a clean
 * one: a CDN edge that lags, a stretch of dead segments, one track lost
 * alone, a computer that slept. All on fake timers with the default timing.
 */
const media = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'testsite', 'public', 'media');
const noFixture = !existsSync(join(media, 'hls-altaudio')) || !existsSync(join(media, 'dash', 'init-0.m4s'));
const BASE = 'https://live.example/cam/';
const SEC = 4;
type Side = 'video' | 'audio';

const file = (...path: string[]) => new Response(readFileSync(join(media, ...path)));
const gone = () => new Response('', { status: 404 });

function candidate(url: string, kind: 'hls' | 'dash' = 'hls'): Candidate {
  return { id: 'c1', tabId: 1, url, kind, mime: '', contentLength: null, pageUrl: 'https://site.example/cam', pageTitle: 'Cam', referer: '', seenAt: 0, live: true };
}

/** Record `c` with the default timing, held in memory. `run` moves the fake clock; Stop saves what is there after it. */
async function record(c: Candidate, run: (job: () => Job) => Promise<unknown>) {
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = (blob: Blob | MediaSource) => {
    blobs.set(`blob:test/${blobs.size}`, blob as Blob);
    return `blob:test/${blobs.size - 1}`;
  };
  URL.revokeObjectURL = () => {};
  const saved: Blob[] = [];
  let last: Job | undefined;
  let over = false;
  const host: Platform = {
    setHeaderRule: async () => {},
    saveBlob: async (url) => void saved.push(blobs.get(url)!),
    jobsChanged: (jobs) => {
      last = jobs[0] ?? last;
      if (last?.state === 'error') over = true;
    },
    archive: async () => (over = true),
  };
  const engine = new Engine(host);
  const inspected = await engine.inspect(c);
  if (!inspected.ok) throw new Error(inspected.error);
  const started = await engine.start(c, 'v0');
  if (!started.ok) throw new Error(started.error);
  await run(() => last!);
  const endedAlone = over;
  engine.stop(started.value.id);
  for (let i = 0; i < 60 && !over; i++) await vi.advanceTimersByTimeAsync(1000);
  expect(last!.error).toBeUndefined();
  return { saved, job: last!, endedAlone };
}

/** Where each fragment of a track starts in the saved file, in seconds. */
async function starts(blob: Blob): Promise<Record<Side, number[]>> {
  const data = fragmentsWithin(new Uint8Array(await blob.arrayBuffer()));
  const top = [...boxes(data, 0, data.byteLength)];
  const init = data.subarray(0, top.find((b) => b.type === 'moov')!.end);
  const handlers = trackHandlers(init);
  const timescales = trackTimescales(init);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: Record<Side, number[]> = { video: [], audio: [] };
  for (const moof of top.filter((b) => b.type === 'moof')) {
    for (const traf of boxes(data, moof.body, moof.end, 'traf')) {
      let id = 0;
      for (const tfhd of boxes(data, traf.body, traf.end, 'tfhd')) id = dv.getUint32(tfhd.body + 4);
      for (const tfdt of boxes(data, traf.body, traf.end, 'tfdt')) {
        const t = data[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4);
        out[handlers.get(id) === 'soun' ? 'audio' : 'video'].push(Math.round((t / timescales.get(id)!) * 100) / 100);
      }
    }
  }
  return out;
}

/** No fragment starts before the one ahead of it has played: nothing in the file lies on top of anything else. */
function expectInOrder(times: number[]) {
  times.slice(1).forEach((t, i) => expect(t - times[i]!, `fragment ${i + 1} of ${times.join(' ')}`).toBeGreaterThan(SEC - 0.3));
}

interface Cam {
  /** Newest segment out at `sec` seconds, by default one every SEC. */
  newest?: (sec: number) => number;
  window?: number;
  dated?: boolean;
  /** EXTINF the audio playlist claims, for a packager that rounds. */
  audioInf?: number;
  /** No EXT-X-DISCONTINUITY where the clip starts over: a stream that never cuts, as far as its playlists say. */
  untagged?: boolean;
  /** Answers instead of the playlist or segment when it returns something. */
  answer?: (side: Side, what: 'playlist' | number, sec: number) => Response | undefined;
  /** How many segments a playlist lags at `sec`. */
  lag?: (side: Side, sec: number) => number;
}

/** A live camera with separate audio (`pair`) or one muxed MPEG-TS playlist, one segment every SEC seconds of the fake clock. */
function cam(pair: boolean, opts: Cam = {}) {
  const t0 = Date.now();
  const sec = () => (Date.now() - t0) / 1000;
  const newest = opts.newest ?? ((s: number) => 3 + Math.floor(s / SEC));
  const fetched: Record<Side, number[]> = { video: [], audio: [] };
  vi.stubGlobal('fetch', async (url: string) => {
    const name = new URL(url).pathname.split('/').pop()!;
    if (name === 'master.m3u8') {
      return new Response(
        '#EXTM3U\n' +
          (pair ? '#EXT-X-MEDIA:TYPE=AUDIO,NAME="A",GROUP-ID="1",DEFAULT=YES,URI="audio.m3u8"\n' : '') +
          `#EXT-X-STREAM-INF:BANDWIDTH=1384000,CODECS="avc1.4d4028,mp4a.40.2",RESOLUTION=1280x720${pair ? ',AUDIO="1"' : ''}\nvideo.m3u8\n`,
      );
    }
    const list = /^(video|audio)\.m3u8$/.exec(name);
    if (list) {
      const side = list[1] as Side;
      const special = opts.answer?.(side, 'playlist', sec());
      if (special) return special;
      const tail = newest(sec()) - (opts.lag?.(side, sec()) ?? 0);
      const head = Math.max(0, tail - (opts.window ?? 5) + 1);
      let body = `#EXTM3U\n#EXT-X-TARGETDURATION:${SEC}\n#EXT-X-MEDIA-SEQUENCE:${head}\n#EXT-X-DISCONTINUITY-SEQUENCE:${Math.max(0, Math.floor((head - 1) / 5))}\n`;
      if (pair) body += `#EXT-X-MAP:URI="${side}_init.mp4"\n`;
      for (let n = head; n <= tail; n++) {
        // The clip is five segments long, so its timestamps start over every five.
        if (!opts.untagged && n > 0 && n % 5 === 0) body += '#EXT-X-DISCONTINUITY\n';
        if (opts.dated) body += `#EXT-X-PROGRAM-DATE-TIME:${new Date(t0 + n * SEC * 1000).toISOString()}\n`;
        body += `#EXTINF:${side === 'audio' ? (opts.audioInf ?? SEC) : SEC}.0,\n${side}_${n}.seg\n`;
      }
      return new Response(body);
    }
    if (/_init\.mp4$/.test(name)) return name.startsWith('video') ? file('hls-altaudio', 'video', 'init_1.mp4') : file('hls-altaudio', 'audio', 'init_0.mp4');
    const seg = /^(video|audio)_(\d+)\.seg$/.exec(name);
    if (!seg) return gone();
    const side = seg[1] as Side;
    const n = Number(seg[2]);
    const special = opts.answer?.(side, n, sec());
    if (special) return special;
    fetched[side].push(n);
    return pair ? file('hls-altaudio', side, `seg00${n % 5}.m4s`) : file('hls-ts', `seg00${n % 5}.ts`);
  });
  return { fetched };
}

const once = (list: number[]) => expect(list, 'every segment recorded once, in order').toEqual([...new Set(list)].sort((a, b) => a - b));

beforeEach(() => {
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { persist: async () => false, getDirectory: async () => Promise.reject(new Error('no OPFS here')) } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.skipIf(noFixture)('a live recording around an unclean interruption', () => {
  for (const pair of [false, true]) {
    it(`does not record the window again from a CDN edge that lags after one failed reload (${pair ? 'separate audio' : 'one playlist'})`, async () => {
      const s = cam(pair, {
        answer: (_, what, sec) => (what === 'playlist' && sec >= 20 && sec < 24 ? gone() : undefined),
        lag: (_, sec) => (sec >= 24 && sec < 32 ? 3 : 0),
      });
      const { saved } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(60_000));
      once(s.fetched.video);
      if (pair) expect(s.fetched.audio).toEqual(s.fetched.video);
      expect(saved).toHaveLength(1);
    });
  }

  it('still picks up a stream that starts its numbering over after an outage', async () => {
    const s = cam(true, {
      newest: (sec) => (sec < 60 ? 100 + Math.floor(sec / SEC) : Math.floor((sec - 60) / SEC)),
      answer: (_, what, sec) => (what === 'playlist' && sec >= 20 && sec < 60 ? gone() : undefined),
    });
    const { saved } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(80_000));
    expect(s.fetched.video.filter((n) => n < 50)).toEqual([0, 1, 2, 3, 4, 5].slice(0, s.fetched.video.filter((n) => n < 50).length));
    expect(s.fetched.video.filter((n) => n < 50).length).toBeGreaterThanOrEqual(4);
    expect(saved).toHaveLength(1);
  });

  for (const lost of ['both', 'audio'] as const) {
    it(`gets past a long stretch of dead segments to the footage after it, in a stream that keeps hours of window (${lost})`, async () => {
      const s = cam(true, { window: 1000, answer: (side, what) => (typeof what === 'number' && what >= 8 && what < 68 && (lost === 'both' || side === lost) ? gone() : undefined) });
      const { saved, endedAlone } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(400_000));
      expect(endedAlone).toBe(false);
      for (const side of ['video', 'audio'] as const) expect([...new Set(s.fetched[side])].filter((n) => n >= 68).length).toBeGreaterThan(30);
      const times = await starts(saved[0]!);
      expectInOrder(times.video);
      expectInOrder(times.audio);
      expect(times.video).toHaveLength(times.audio.length);
      // Eight segments from before the hole, then the footage after it, with nothing in between.
      expect(times.video[8]! - times.video[7]!).toBeLessThan(SEC + 0.2);
    });
  }

  it('skips nothing while every segment is refused, so a renewed address still has them all', async () => {
    const s = cam(true, { window: 20, answer: (_, what, sec) => (typeof what === 'number' && sec >= 20 && sec < 60 ? gone() : undefined) });
    const { saved } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(80_000));
    // The probes that found the stream back load a segment or two twice, so the file is what tells.
    const times = await starts(saved[0]!);
    expect(times.video).toHaveLength(Math.max(...s.fetched.video) + 1);
    expect(times.video.length).toBeGreaterThan(20);
    for (const side of ['video', 'audio'] as const) times[side].forEach((t, i) => expect(Math.abs(t - i * SEC)).toBeLessThan(0.2));
  });

  it('records every picture of a stream whose audio playlist rounds its durations down', async () => {
    const s = cam(true, { audioInf: 3, untagged: true });
    const { job } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(200_000));
    expect(s.fetched.video).toEqual(Array.from({ length: s.fetched.video.length }, (_, i) => i));
    expect(s.fetched.video.length).toBeGreaterThan(48);
    expect(job.note).toBeUndefined();
  });

  it('gives a stream its full wait after the computer slept', async () => {
    let slept = false;
    const s = cam(true, { dated: true, newest: (sec) => (sec < 20 ? 3 + Math.floor(sec / SEC) : slept && sec > 3700 ? 3 + Math.floor(sec / SEC) : 7) });
    const { endedAlone } = await record(candidate(`${BASE}master.m3u8`), async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      // An hour passes with no timer running, then the server still lists the old window for a while.
      vi.setSystemTime(Date.now() + 3600_000);
      slept = true;
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(endedAlone).toBe(false);
    expect(s.fetched.video.some((n) => n > 900)).toBe(true);
  });

  it('follows on by number when a stream comes back with a clock that is behind', async () => {
    const t0 = Date.now();
    const s = cam(true, { dated: true, answer: (_, what, sec) => (what === 'playlist' && sec >= 20 && sec < 40 ? gone() : undefined) });
    const plain = fetch;
    vi.stubGlobal('fetch', async (url: string) => {
      const r = await plain(url);
      if (!/(video|audio)\.m3u8/.test(url) || !r.ok || Date.now() - t0 < 40_000) return r;
      return new Response((await r.text()).replace(/DATE-TIME:(\S+)/g, (_, d: string) => `DATE-TIME:${new Date(Date.parse(d) - 3600_000).toISOString()}`));
    });
    const { endedAlone } = await record(candidate(`${BASE}master.m3u8`), () => vi.advanceTimersByTimeAsync(80_000));
    expect(endedAlone).toBe(false);
    expect(s.fetched.video.at(-1)).toBeGreaterThan(18);
    once(s.fetched.video);
  });
});

describe.skipIf(noFixture)('live DASH around an unclean interruption', () => {
  const URL_ = `${BASE}manifest.mpd`;
  const set = (type: Side, id: number, pto = 0) =>
    `<AdaptationSet contentType="${type}" mimeType="${type}/mp4" codecs="${type === 'video' ? 'avc1.64001f' : 'mp4a.40.2'}"><Representation id="${id}" bandwidth="${id ? 58266 : 2014352}" ${id ? 'audioSamplingRate="48000"' : 'width="1280" height="720"'}>
      <SegmentTemplate timescale="1000" duration="4000" presentationTimeOffset="${pto}" initialization="init-${id}.m4s" media="chunk-${id}-$Number%05d$.m4s" startNumber="1"/></Representation></AdaptationSet>`;
  const timeline = (type: Side, id: number, from: number) =>
    set(type, id).replace('duration="4000" ', '').replace('startNumber="1"/>', `startNumber="1"><SegmentTimeline><S t="${from}" d="4000" r="4"/></SegmentTimeline></SegmentTemplate>`);
  const mpd = (ast: number, buffer: number) =>
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${new Date(ast).toISOString()}" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT${buffer}S"><Period id="0" start="PT0S">${set('video', 0)}${set('audio', 2)}</Period></MPD>`;

  function serve(manifest: () => string, chunk: (id: number, n: number) => boolean) {
    const got: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const name = url.split('/').pop()!;
      if (url === URL_) return new Response(manifest());
      const m = /^chunk-(\d)-0*(\d+)\.m4s$/.exec(name);
      if (m && !chunk(Number(m[1]), Number(m[2]))) return gone();
      if (!existsSync(join(media, 'dash', name))) return gone();
      if (m) got.push(`${m[1]}:${m[2]}`);
      return file('dash', name);
    });
    return got;
  }

  it('leaves the sound where it is when only the picture lost segments', async () => {
    const ast = Date.now() - 5000;
    serve(() => mpd(ast, 8), (id, n) => id !== 0 || n === 1 || n === 5);
    const { saved } = await record(candidate(URL_, 'dash'), () => vi.advanceTimersByTimeAsync(20_000));
    const { video, audio } = await starts(saved[0]!);
    expectInOrder(audio);
    expect(audio.length).toBeGreaterThanOrEqual(5);
    // The picture that came back plays with its own sound.
    expect(video).toHaveLength(2);
    expect(Math.abs(video[1]! - audio[4]!)).toBeLessThan(0.2);
  });

  it('joins an encoder that restarted between two reloads, with no failed request to show for it', async () => {
    const begin = Date.now();
    const first = begin - 9000;
    const got = serve(() => mpd(Date.now() - begin < 10_000 ? first : begin + 10_000, 20), () => true);
    const { saved, endedAlone } = await record(candidate(URL_, 'dash'), () => vi.advanceTimersByTimeAsync(20_000));
    expect(endedAlone).toBe(false);
    expect(got.filter((g) => g === '0:1')).toHaveLength(2);
    const { video, audio } = await starts(saved[0]!);
    expectInOrder(video);
    expectInOrder(audio);
  });

  it('joins an encoder whose segment times start over inside the same Period', async () => {
    const begin = Date.now();
    const at = (from: number) =>
      `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT60S"><Period id="0" start="PT0S">${timeline('video', 0, from)}${timeline('audio', 2, from)}</Period></MPD>`;
    serve(() => at(Date.now() - begin < 10_000 ? 400_000 : 0), () => true);
    const { saved, endedAlone } = await record(candidate(URL_, 'dash'), () => vi.advanceTimersByTimeAsync(20_000));
    expect(endedAlone).toBe(false);
    const { video, audio } = await starts(saved[0]!);
    expect(video).toHaveLength(10);
    expectInOrder(video);
    expectInOrder(audio);
  });
});

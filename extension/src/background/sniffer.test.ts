import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedditPost } from '../core/reddit';
import type { Inspection } from '../core/types';

/** The listener the sniffer registers on webRequest.onHeadersReceived, captured by the fake below. */
const hooks = vi.hoisted(() => ({ onHeaders: null as ((details: unknown) => void) | null, pageUrl: 'https://site.example/watch' }));

// Only what Sniffer touches. No storage.session, so nothing is persisted or restored.
vi.mock('wxt/browser', () => ({
  browser: {
    webRequest: { onHeadersReceived: { addListener: (fn: (details: unknown) => void) => void (hooks.onHeaders = fn) } },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      get: async (tabId: number) => ({ id: tabId, url: hooks.pageUrl, title: 'Watch', incognito: false }),
    },
    runtime: { getURL: (path: string) => `chrome-extension://magpie/${path}`, sendMessage: async () => undefined },
    storage: {},
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  },
}));

const { Sniffer } = await import('./sniffer');
const { matchesFoldRule } = await import('../core/detect');
const { postCandidate } = await import('./reddit');

const TAB = 7;
const MPD = 'https://cdn.example/show/manifest.mpd';
const MASTER = 'https://cdn.example/hls/master.m3u8';

/** A response the page's player got, through the listener the sniffer registered. */
async function respond(url: string, mime: string, opts: { type?: string; length?: number } = {}) {
  const headers = [{ name: 'Content-Type', value: mime }];
  if (opts.length !== undefined) headers.push({ name: 'Content-Length', value: String(opts.length) });
  hooks.onHeaders!({ tabId: TAB, statusCode: 200, url, type: opts.type ?? 'xmlhttprequest', responseHeaders: headers });
  // The sniffer awaits its restore and tabs.get; one macrotask lets every microtask before it run.
  await new Promise((r) => setTimeout(r, 0));
}

/** A large video XHR, which detect() lists as a plain file. */
const file = (url: string) => respond(url, 'video/mp4', { length: 5 * 1024 * 1024 });

const inspection = (candidateId: string, kind: 'hls' | 'dash', children: string[]): Inspection => ({ candidateId, kind, variants: [], notes: [], children });

describe('matchesFoldRule', () => {
  it('matches an exact URL, or a prefix*suffix rule', () => {
    expect(matchesFoldRule('https://cdn.example/a/init.mp4', 'https://cdn.example/a/init.mp4')).toBe(true);
    expect(matchesFoldRule('https://cdn.example/a/init.mp4', 'https://cdn.example/a/init.mp4?x=1')).toBe(false);
    expect(matchesFoldRule('https://cdn.example/a/720p/*', 'https://cdn.example/a/720p/00012.mp4')).toBe(true);
    expect(matchesFoldRule('https://cdn.example/a/720p/*', 'https://cdn.example/a/360p/00012.mp4')).toBe(false);
    expect(matchesFoldRule('https://cdn.example/a/*.m4s', 'https://cdn.example/a/00012.m4s')).toBe(true);
    expect(matchesFoldRule('https://cdn.example/a/*.m4s', 'https://cdn.example/a/fallback_720p.mp4')).toBe(false);
  });

  it('never lets the prefix and the suffix overlap, and splits at the last *', () => {
    expect(matchesFoldRule('https://cdn.example/a/seg*seg', 'https://cdn.example/a/seg')).toBe(false);
    expect(matchesFoldRule('https://cdn.example/a/seg*seg', 'https://cdn.example/a/segseg')).toBe(true);
    expect(matchesFoldRule('https://cdn.example/a*b/*.m4s', 'https://cdn.example/a*b/1.m4s')).toBe(true);
  });
});

describe('Sniffer folding', () => {
  let sniffer: InstanceType<typeof Sniffer>;
  const shownUrls = async () => (await sniffer.forTab(TAB)).map((c) => c.url).sort();

  beforeEach(() => {
    sniffer = new Sniffer();
    sniffer.listen();
  });

  it('folds a file row that arrived before the MPD was inspected, by exact URL', async () => {
    await respond(MPD, 'application/dash+xml');
    await file('https://cdn.example/show/video_720.mp4');
    expect(await shownUrls()).toEqual([MPD, 'https://cdn.example/show/video_720.mp4']);
    const rows = await sniffer.forTab(TAB);
    const mpd = rows.find((c) => c.url === MPD)!;
    const video = rows.find((c) => c.url !== MPD)!;
    sniffer.learn(mpd.id, inspection(mpd.id, 'dash', ['https://cdn.example/show/video_720.mp4']));
    expect(await shownUrls()).toEqual([MPD]);
    expect((await sniffer.get(video.id))?.parentId).toBe(mpd.id);
  });

  it('folds file rows that arrive after the MPD was inspected, by exact URL and by rule, and leaves other files alone', async () => {
    await respond(MPD, 'application/dash+xml');
    const mpd = (await sniffer.forTab(TAB))[0]!;
    const rules = ['https://cdn.example/show/audio_en.mp4', 'https://cdn.example/show/720p/*', 'https://cdn.example/show/*.m4v'];
    sniffer.learn(mpd.id, inspection(mpd.id, 'dash', rules));
    // Fold rules are kept as given, not normalized like playlist URLs.
    expect(mpd.children).toEqual(rules);
    await respond('https://cdn.example/show/audio_en.mp4', 'audio/mp4', { type: 'media' });
    await file('https://cdn.example/show/720p/00012.mp4');
    await file('https://cdn.example/show/00012.m4v');
    await file('https://cdn.example/other/clip.mp4');
    // A rule with a suffix covers the MPD's folder only for files that end the same way: the fallback MP4 keeps its row.
    await file('https://cdn.example/show/fallback_720p.mp4');
    expect(await shownUrls()).toEqual(['https://cdn.example/other/clip.mp4', 'https://cdn.example/show/fallback_720p.mp4', MPD]);
  });

  it('still folds an HLS variant playlist with a fresh token under its master, through sameStream', async () => {
    const manifests: string[] = [];
    sniffer.onManifest = (c) => void manifests.push(c.id);
    await respond(MASTER, 'application/vnd.apple.mpegurl');
    const master = (await sniffer.forTab(TAB))[0]!;
    sniffer.learn(master.id, inspection(master.id, 'hls', ['https://cdn.example/hls/v720.m3u8?token=abcdef1234567890abcd']));
    // Same path, a different volatile token: the stream the master lists.
    await respond('https://cdn.example/hls/v720.m3u8?token=zyxw9876543210zyxwvu', 'application/vnd.apple.mpegurl');
    // A query that is not volatile names another stream, which keeps its row.
    await respond('https://cdn.example/hls/v720.m3u8?cam=2', 'application/vnd.apple.mpegurl');
    expect(await shownUrls()).toEqual([MASTER, 'https://cdn.example/hls/v720.m3u8?cam=2']);
    const rows = await Promise.all(manifests.map((id) => sniffer.get(id)));
    expect(rows.find((c) => c?.url.includes('token=zyxw'))?.parentId).toBe(master.id);
  });
});

describe('Sniffer: a stream whose video and audio are separate playlists', () => {
  let sniffer: InstanceType<typeof Sniffer>;
  const shownUrls = async () => (await sniffer.forTab(TAB)).map((c) => c.url).sort();
  const DIR = 'https://edge.example/llhls/app/cam/';
  const HLS = 'application/vnd.apple.mpegurl';
  const list = (session: number, kind: 'vo' | 'ao', rate: number) => `${DIR}chunklist_k_session${session}_${kind}_b${rate}_cmaf.m3u8`;

  beforeEach(() => {
    sniffer = new Sniffer();
    sniffer.listen();
  });

  it("folds the page's own playlists under a master that names them after another session, whichever came first", async () => {
    await respond(`${DIR}playlist.m3u8?nc=0.7340912345678`, HLS);
    // The player loads its video playlist before the master is inspected, and its audio playlist after.
    await respond(list(76359142, 'vo', 1200000), HLS);
    const master = (await sniffer.forTab(TAB)).find((c) => c.url.includes('playlist.m3u8'))!;
    // What Magpie's own read of the master listed: the same playlists under its session's names.
    sniffer.learn(master.id, inspection(master.id, 'hls', [list(27811008, 'vo', 1200000), list(27811008, 'vo', 2400000), list(27811008, 'ao', 500000)]));
    await respond(`${list(76359142, 'ao', 500000)}?_HLS_msn=6831&_HLS_part=0`, HLS);
    // The player switches quality: another playlist of the same stream.
    await respond(list(76359142, 'vo', 2400000), HLS);
    expect(await shownUrls()).toEqual([`${DIR}playlist.m3u8?nc=0.7340912345678`]);
    // The player loads the master again with another cache buster: still the one row.
    await respond(`${DIR}playlist.m3u8?nc=0.0519823377125`, HLS);
    expect(await sniffer.forTab(TAB)).toHaveLength(1);
  });

  it('leaves a playlist of another stream in its own row', async () => {
    await respond(`${DIR}playlist.m3u8`, HLS);
    const master = (await sniffer.forTab(TAB))[0]!;
    sniffer.learn(master.id, inspection(master.id, 'hls', [list(27811008, 'vo', 1200000)]));
    await respond('https://edge.example/llhls/app/other/chunklist_k_session76359142_vo_b1200000_cmaf.m3u8', HLS);
    expect(await sniffer.forTab(TAB)).toHaveLength(2);
  });

  it('folds an audio playlist under the video playlist it is the sound of, and tags half a stream that found no other half', async () => {
    await respond(`${DIR}video_only.m3u8`, HLS);
    await respond(`${DIR}audio_only.m3u8`, HLS);
    const rows = await sniffer.forTab(TAB);
    const video = rows.find((c) => c.url.includes('video_only'))!;
    const audio = rows.find((c) => c.url.includes('audio_only'))!;
    // Each inspected alone: the video has no sound, the audio no picture.
    sniffer.learn(video.id, { candidateId: video.id, kind: 'hls', variants: [], notes: [], tracks: 'video' });
    expect((await sniffer.get(video.id))?.tracks).toBe('video');
    // The audio's inspection found the video.
    sniffer.learn(audio.id, { candidateId: audio.id, kind: 'hls', variants: [], notes: [], tracks: 'audio', pairedWith: video.id });
    expect(await shownUrls()).toEqual([video.url]);
    expect((await sniffer.get(video.id))?.tracks).toBeUndefined();
    expect((await sniffer.get(audio.id))?.parentId).toBe(video.id);
  });
});

describe('Sniffer.freshUrl', () => {
  let sniffer: InstanceType<typeof Sniffer>;
  beforeEach(() => {
    sniffer = new Sniffer();
    sniffer.listen();
  });
  const live = (token: string) => `https://cdn.example/hls/master.m3u8?token=${token}`;

  it("gives the stream's newest URL: the row's own after the player renewed its token, a newer row's after the page reloaded", async () => {
    await respond(live('aaaa1111bbbb2222cccc'), 'application/vnd.apple.mpegurl');
    const started = (await sniffer.forTab(TAB))[0]!;
    // What a recording took when it started.
    const job = { ...started };
    expect(await sniffer.freshUrl(job)).toBe(live('aaaa1111bbbb2222cccc'));
    // The player renews its token: the same row, carrying the new URL.
    await respond(live('dddd3333eeee4444ffff'), 'application/vnd.apple.mpegurl');
    expect(await sniffer.freshUrl(job)).toBe(live('dddd3333eeee4444ffff'));
    // The page is reloaded: the tab's list starts over, and the stream comes back as a new row.
    sniffer.clear(TAB);
    await respond(live('gggg5555hhhh6666iiii'), 'application/vnd.apple.mpegurl');
    expect(await sniffer.freshUrl(job)).toBe(live('gggg5555hhhh6666iiii'));
  });

  it('never gives another stream of the tab', async () => {
    await respond('https://cdn.example/hls/master.m3u8?cam=1', 'application/vnd.apple.mpegurl');
    const job = { ...(await sniffer.forTab(TAB))[0]! };
    sniffer.clear(TAB);
    await respond('https://cdn.example/hls/master.m3u8?cam=2', 'application/vnd.apple.mpegurl');
    await respond('https://cdn.example/other/master.m3u8', 'application/vnd.apple.mpegurl');
    expect(await sniffer.freshUrl(job)).toBeUndefined();
  });
});

describe('Sniffer: what the players of Reddit posts load', () => {
  let sniffer: InstanceType<typeof Sniffer>;
  const HLS = 'application/vnd.apple.mpegurl';
  const FEED = 'https://www.reddit.com/r/cats/';
  const base: RedditPost = { id: '1xh2oqn', permalink: 'https://www.reddit.com/r/cats/comments/1xh2oqn/thaw/', title: 'Thaw', subreddit: 'cats', author: 'chill', created: '2026-10-27T19:46:56Z', type: 'video', assets: [], player: '', preview: '', summary: '' };
  const video: RedditPost = {
    ...base,
    player: 'https://v.redd.it/m97uvy6cd2yh1/HLSPlaylist.m3u8?f=hd%2CsubsAll&v=1&a=1795827639%2CM2I0',
    assets: [{ url: 'https://packaged-media.redd.it/m97uvy6cd2yh1/pb/m2-res_1080p.mp4?m=DASHPlaylist.mpd&e=1793224800', kind: 'file', mime: 'video/mp4', label: '' }],
  };
  const gif: RedditPost = {
    ...base,
    id: '1xh5aqh',
    permalink: 'https://www.reddit.com/r/cats/comments/1xh5aqh/monkey/',
    type: 'gif',
    player: 'https://preview.redd.it/7ovuvqmuu2yh1.gif?width=960&format=mp4&s=6783',
    assets: [{ url: 'https://i.redd.it/7ovuvqmuu2yh1.gif', kind: 'file', mime: 'image/gif', label: '' }],
  };
  const read = (...posts: RedditPost[]) => sniffer.setPosts(TAB, posts.map((p, i) => postCandidate(p, { id: TAB, url: hooks.pageUrl }, 1000 - i)));
  const shownUrls = async () => (await sniffer.forTab(TAB)).map((c) => c.url).sort();

  beforeEach(() => {
    hooks.pageUrl = FEED;
    sniffer = new Sniffer();
    sniffer.listen();
  });

  it('folds a video under its post, whichever of its playlists and files the player asks for', async () => {
    await respond(video.player, HLS);
    await read(video, gif);
    await respond('https://v.redd.it/m97uvy6cd2yh1/HLSPlaylist.m3u8?f=sd&v=1&a=1795999999%2CZZZ', HLS);
    await respond('https://v.redd.it/m97uvy6cd2yh1/HLS_720.m3u8', HLS);
    await respond('https://v.redd.it/m97uvy6cd2yh1/DASHPlaylist.mpd', 'application/dash+xml');
    await file('https://v.redd.it/m97uvy6cd2yh1/CMAF_1080.mp4');
    await respond('https://packaged-media.redd.it/m97uvy6cd2yh1/pb/m2-res_480p.mp4?e=1', 'video/mp4', { type: 'media' });
    expect(await shownUrls()).toEqual([video.permalink, gif.permalink]);
  });

  it('folds the MP4 a GIF plays as under its post, under either of its names', async () => {
    await respond(gif.player, 'video/mp4', { type: 'media' });
    await read(video, gif);
    await respond('https://preview.redd.it/monkey-cannon-v0-7ovuvqmuu2yh1.gif?width=640&format=mp4&s=1', 'video/mp4', { type: 'media' });
    expect(await shownUrls()).toEqual([video.permalink, gif.permalink]);
  });

  it('on a feed, leaves a video no post holds in a row of its own, with no folder', async () => {
    await read(video, gif);
    await respond('https://v.redd.it/another1/HLSPlaylist.m3u8', HLS);
    await read(video, gif);
    const row = (await sniffer.forTab(TAB)).find((c) => c.kind === 'hls');
    expect(row?.url).toBe('https://v.redd.it/another1/HLSPlaylist.m3u8');
    expect(row?.folder).toBeUndefined();
  });

  it('on a post page, files a stream the post does not list where the post goes', async () => {
    hooks.pageUrl = base.permalink;
    await respond('https://embed.example/clip.m3u8', HLS);
    await read({ ...base, type: 'link' }, gif);
    const row = (await sniffer.forTab(TAB)).find((c) => c.kind === 'hls');
    expect(row?.folder).toBe('Reddit/chill/cats/2026-10-27');
  });

  it('keeps the stream of a post whose files could not be read, filed where the post goes', async () => {
    hooks.pageUrl = base.permalink;
    await respond(video.player, HLS);
    await read({ ...video, assets: [] });
    const row = (await sniffer.forTab(TAB)).find((c) => c.kind === 'hls');
    expect(row?.folder).toBe('Reddit/chill/cats/2026-10-27');
  });
});

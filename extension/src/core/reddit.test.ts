import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { assetAllowed, assetPaths, collectRedditPosts, mediaId, normalizeCreated, parsePackaged, postIdOf, postName, postPath, redditAssets, sidecar, sidecarPath, type RedditPost, type RedditRaw } from './reddit';

/** Captures from reddit.com on 2026-10-28, one `shreddit-post` (or ad) element each, inline SVGs and scripts removed. */
function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/reddit/${name}.html`, import.meta.url), 'utf8');
}

function collect(html: string, url = 'https://www.reddit.com/r/comics/'): RedditRaw[] {
  return collectRedditPosts(new JSDOM(html, { url }).window.document);
}

function post(name: string): RedditPost {
  const raws = collect(fixture(name));
  expect(raws, `${name} parses to one post`).toHaveLength(1);
  return redditAssets(raws[0]!);
}

describe('collectRedditPosts', () => {
  it('reads a gallery post page: every original in slot order, plus the post facts', () => {
    const [raw] = collect(fixture('gallery'), 'https://www.reddit.com/r/comics/comments/1x4toay/the_day_all_billionaires_died/');
    expect(raw).toMatchObject({
      id: 't3_1x4toay',
      permalink: 'https://www.reddit.com/r/comics/comments/1x4toay/the_day_all_billionaires_died/',
      title: '"The day all billionaires died…"',
      subreddit: 'r/comics',
      author: 'thisecommercelife',
      created: '2026-10-13T11:04:05.164000+0000',
      type: 'gallery',
      contentHref: 'https://www.reddit.com/gallery/1x4toay',
      playerSrc: '',
      packaged: '',
    });
    expect(raw!.gallery).toHaveLength(20);
    expect(raw!.gallery[0]).toBe('https://i.redd.it/ktgekf69v7vh1.png');
    expect(raw!.gallery[19]).toBe('https://i.redd.it/g79cuk69v7vh1.png');
    expect(new Set(raw!.gallery).size).toBe(20);
    expect(raw!.images).toEqual([]);
    expect(raw!.preview).toMatch(/^https:\/\/preview\.redd\.it\/.*width=320/);
  });

  it('skips ads, which are shreddit-ad-post elements', () => {
    expect(collect(fixture('ad-video'))).toEqual([]);
    expect(collect(fixture('ad-gallery'))).toEqual([]);
    expect(collect(`${fixture('image')}${fixture('ad-video')}${fixture('gif')}`)).toHaveLength(2);
  });

  it('reads an image post', () => {
    const [raw] = collect(fixture('image'));
    expect(raw).toMatchObject({ id: 't3_1xhnxk5', type: 'image', contentHref: 'https://i.redd.it/lzrh2o1nl7yh1.png', subreddit: 'r/wallpaper' });
    expect(raw!.images).toEqual(['https://i.redd.it/lzrh2o1nl7yh1.png']);
    expect(raw!.gallery).toEqual([]);
  });

  it('reads a GIF post: the original is the content href, the player plays a capped MP4', () => {
    const [raw] = collect(fixture('gif'));
    expect(raw).toMatchObject({ type: 'gif', contentHref: 'https://i.redd.it/7ovuvqmuu2yh1.gif' });
    expect(raw!.playerSrc).toMatch(/^https:\/\/preview\.redd\.it\/7ovuvqmuu2yh1\.gif\?width=960&format=mp4/);
  });

  it('reads a video post: the HLS master and the packaged MP4 list', () => {
    const [raw] = collect(fixture('video'));
    expect(raw).toMatchObject({ type: 'video', contentHref: 'https://v.redd.it/m97uvy6cd2yh1' });
    expect(raw!.playerSrc).toMatch(/^https:\/\/v\.redd\.it\/m97uvy6cd2yh1\/HLSPlaylist\.m3u8\?/);
    expect(parsePackaged(raw!.packaged).map((p) => p.height)).toEqual([1080, 720, 480, 360, 270, 220]);
    expect(raw!.preview).toMatch(/^https:\/\/external-preview\.redd\.it\//);
  });

  it('reads a crosspost through the post it embeds', () => {
    const [raw] = collect(fixture('crosspost'));
    expect(raw).toMatchObject({ type: 'crosspost', permalink: 'https://www.reddit.com/r/LivingBackgrounds/comments/1xegbiv/found_on_scryr_faerie/' });
    expect(raw!.playerSrc).toMatch(/^https:\/\/v\.redd\.it\/kf1pfd13v1xh1\/HLSPlaylist\.m3u8/);
    expect(parsePackaged(raw!.packaged).length).toBeGreaterThan(0);
  });

  it('finds nothing on a page without posts', () => {
    expect(collect('<html><body><h1>Hello</h1></body></html>')).toEqual([]);
  });
});

describe('redditAssets', () => {
  it('gallery: one file per item, in order', () => {
    const p = post('gallery');
    expect(p.id).toBe('1x4toay');
    expect(p.subreddit).toBe('comics');
    expect(p.author).toBe('thisecommercelife');
    expect(p.created).toBe('2026-10-13T11:04:05Z');
    expect(p.summary).toBe('Gallery, 20 images');
    expect(p.assets).toHaveLength(20);
    expect(p.assets[0]).toEqual({ url: 'https://i.redd.it/ktgekf69v7vh1.png', kind: 'file', mime: 'image/png', label: '1 of 20 · PNG' });
    expect(p.assets[19]!.label).toBe('20 of 20 · PNG');
    expect(p.note).toBeUndefined();
  });

  it('animated gallery: GIF originals, not the preview MP4s', () => {
    const p = post('gallery-gif');
    expect(p.summary).toBe('Gallery, 2 GIFs');
    expect(p.assets.map((a) => a.url)).toEqual(['https://i.redd.it/f0751buy2fxh1.gif', 'https://i.redd.it/9ci84cuy2fxh1.gif']);
    expect(p.assets[0]!.mime).toBe('image/gif');
  });

  it('image: the original', () => {
    const p = post('image');
    expect(p.summary).toBe('Image, PNG');
    expect(p.assets).toEqual([{ url: 'https://i.redd.it/lzrh2o1nl7yh1.png', kind: 'file', mime: 'image/png', label: 'Image · PNG' }]);
  });

  it('gif: the original GIF, never the capped MP4 the player uses', () => {
    const p = post('gif');
    expect(p.summary).toBe('GIF');
    expect(p.assets).toEqual([{ url: 'https://i.redd.it/7ovuvqmuu2yh1.gif', kind: 'file', mime: 'image/gif', label: 'GIF · GIF' }]);
  });

  it('video: the largest packaged MP4, which carries its audio', () => {
    const p = post('video');
    expect(p.summary).toBe('Video 1080p');
    expect(p.assets).toHaveLength(1);
    expect(p.assets[0]).toMatchObject({ kind: 'file', mime: 'video/mp4', label: '1080p · MP4 with audio' });
    expect(p.assets[0]!.url).toMatch(/^https:\/\/packaged-media\.redd\.it\/m97uvy6cd2yh1\/pb\/m2-res_1080p\.mp4\?/);
  });

  it('video without packaged MP4s: the HLS master at best quality', () => {
    const raws = collect(fixture('video'));
    const p = redditAssets({ ...raws[0]!, packaged: '' });
    expect(p.summary).toBe('Video');
    expect(p.assets[0]).toMatchObject({ kind: 'hls', label: 'HLS, best quality' });
    expect(p.assets[0]!.url).toMatch(/HLSPlaylist\.m3u8/);
    expect(redditAssets({ ...raws[0]!, packaged: '{broken' }).assets[0]!.kind).toBe('hls');
  });

  it('crosspost: the embedded post, said so', () => {
    const p = post('crosspost');
    expect(p.summary).toBe('Crosspost, video 720p');
    expect(p.assets[0]!.url).toMatch(/kf1pfd13v1xh1/);
  });

  it('link and text posts have nothing to save, and say so', () => {
    const base: RedditRaw = { id: 't3_abc', permalink: 'https://www.reddit.com/r/x/comments/abc/t/', title: 't', subreddit: 'r/x', author: 'a', created: '', type: 'link', contentHref: 'https://example.com/a', gallery: [], images: [], playerSrc: '', packaged: '', preview: '' };
    expect(redditAssets(base)).toMatchObject({ assets: [], summary: 'Link', note: 'Not hosted on Reddit. Nothing to save here.' });
    expect(redditAssets({ ...base, type: 'text', contentHref: '' })).toMatchObject({ assets: [], summary: 'Text post' });
  });

  it('a hosted post whose files are missing from the markup says the page changed', () => {
    const base: RedditRaw = { id: 't3_abc', permalink: 'https://www.reddit.com/r/x/comments/abc/t/', title: 't', subreddit: 'r/x', author: 'a', created: '', type: 'gallery', contentHref: 'https://www.reddit.com/gallery/abc', gallery: [], images: [], playerSrc: '', packaged: '', preview: '' };
    const p = redditAssets(base);
    expect(p.assets).toEqual([]);
    expect(p.summary).toBe('Gallery');
    expect(p.note).toMatch(/Reddit changed its page/);
  });
});

describe('mediaId', () => {
  it('is the same for a post\'s files and what its player loads, on captured posts', () => {
    for (const [name, id] of [['video', 'm97uvy6cd2yh1'], ['gif', '7ovuvqmuu2yh1'], ['crosspost', 'kf1pfd13v1xh1']] as const) {
      const p = post(name);
      expect([p.player, ...p.assets.map((a) => a.url)].map(mediaId), name).toEqual([id, id]);
    }
  });
  it('reads a preview named after the title, and nothing off Reddit\'s media hosts', () => {
    expect(mediaId('https://preview.redd.it/monkey-cannon-v0-7ovuvqmuu2yh1.gif?width=640')).toBe('7ovuvqmuu2yh1');
    expect(mediaId('https://www.reddit.com/gallery/abc')).toBe('');
    expect(mediaId('https://cdn.example/m97uvy6cd2yh1/a.m3u8')).toBe('');
    expect(mediaId('')).toBe('');
  });
});

describe('postIdOf', () => {
  it('reads the id of a post page, and none on a feed', () => {
    expect(postIdOf('https://www.reddit.com/r/cats/comments/1ywdk1j/ear_scratches_broke_my_cat/')).toBe('1ywdk1j');
    expect(postIdOf('https://www.reddit.com/user/x/comments/1ywdk1j')).toBe('1ywdk1j');
    expect(postIdOf('https://www.reddit.com/r/cats/')).toBe('');
    expect(postIdOf('')).toBe('');
  });
});

describe('normalizeCreated', () => {
  it('turns Reddit\'s timestamp into plain UTC ISO 8601', () => {
    expect(normalizeCreated('2026-10-13T11:04:05.164000+0000')).toBe('2026-10-13T11:04:05Z');
    expect(normalizeCreated('2026-10-13T11:04:05Z')).toBe('2026-10-13T11:04:05Z');
    expect(normalizeCreated('2026-10-13T11:04:05+0530')).toBe('2026-10-13T11:04:05+05:30');
    expect(normalizeCreated('2026-10-13T11:04:05')).toBe('2026-10-13T11:04:05Z');
  });
  it('is empty for anything else, so no folder gets a mangled date', () => {
    expect(normalizeCreated('')).toBe('');
    expect(normalizeCreated('yesterday')).toBe('');
    expect(normalizeCreated('2026-10-13')).toBe('');
  });
});

const video: RedditPost = { id: 'a1', permalink: 'https://www.reddit.com/r/odd/comments/a1/who/', title: 'Who: me? <yes>', subreddit: 'odd', author: 'x', created: '2026-01-02T03:04:05Z', type: 'video', player: '', preview: '', summary: '', assets: [{ url: 'https://v.redd.it/a1/HLSPlaylist.m3u8?x=1', kind: 'hls', mime: '', label: '' }] };

describe('assetPaths', () => {
  it('one file: Reddit, username, subreddit, date, then the title', () => {
    const p = post('image');
    expect(assetPaths(p)).toEqual(['Reddit/ex_cep_tion/wallpaper/2026-10-28/Glau Pass [3840x2160].png']);
    expect(postPath(p)).toBe(assetPaths(p)[0]);
  });

  it('a gallery is a folder named after the title, with numbered files', () => {
    const p = post('gallery');
    const paths = assetPaths(p);
    expect(paths[0]).toBe('Reddit/thisecommercelife/comics/2026-10-13/The day all billionaires died…/01.png');
    expect(paths[19]).toBe('Reddit/thisecommercelife/comics/2026-10-13/The day all billionaires died…/20.png');
    expect(postPath(p)).toBe('Reddit/thisecommercelife/comics/2026-10-13/The day all billionaires died…');
  });

  it('a name another post has gets the post id', () => {
    expect(assetPaths(video, true)).toEqual(['Reddit/x/odd/2026-01-02/Who me yes [a1].mp4']);
    expect(assetPaths(post('gallery'), true)[0]).toBe('Reddit/thisecommercelife/comics/2026-10-13/The day all billionaires died… [1x4toay]/01.png');
  });

  it('an HLS asset saves as mp4, and reserved characters leave every segment', () => {
    expect(assetPaths(video)).toEqual(['Reddit/x/odd/2026-01-02/Who me yes.mp4']);
  });

  it('a crosspost goes under the user who crossposted it', () => {
    expect(postPath(post('crosspost'))).toBe('Reddit/has_some_chill/LivingBackgrounds/2026-10-24/Found on SCRYR Faerie.mp4');
  });

  it('a post on a profile goes in the u_ folder Reddit gives it', () => {
    expect(assetPaths({ ...video, subreddit: '' })).toEqual(['Reddit/x/u_x/2026-01-02/Who me yes.mp4']);
    expect(assetPaths({ ...video, subreddit: 'u/x' })).toEqual(['Reddit/x/u_x/2026-01-02/Who me yes.mp4']);
  });

  it('a missing fact never drops a level', () => {
    expect(assetPaths({ ...video, author: '', subreddit: '', created: '', title: '' })).toEqual(['Reddit/unknown user/unknown subreddit/undated/post.mp4']);
    expect(assetPaths({ ...video, author: '[deleted]' })).toEqual(['Reddit/[deleted]/odd/2026-01-02/Who me yes.mp4']);
  });

  it('a long title is cut so the name stays under Chrome\'s limit', () => {
    expect(postName({ ...video, title: 'x'.repeat(300) })).toBe('x'.repeat(100));
  });

  it('invisible characters, reserved names and ~ never reach the downloads API', () => {
    // A zero width joiner inside an emoji sequence, a soft hyphen, a bidi mark: Chromium and Firefox refuse paths holding them.
    expect(postName({ ...video, title: 'Me when it compiles \u{1F937}\u200D\u2642\uFE0F \u00ADsoft \u200Fmark' })).toBe('Me when it compiles \u{1F937}\u2642\uFE0F soft mark');
    expect(assetPaths({ ...video, title: '~500 photos', author: 'u~ser' })).toEqual(['Reddit/u ser/odd/2026-01-02/500 photos.mp4']);
    expect(assetPaths({ ...video, author: 'con', subreddit: 'aux', title: 'nul' })).toEqual(['Reddit/_con/_aux/2026-01-02/_nul.mp4']);
    expect(postName({ ...video, title: '...hidden' })).toBe('hidden');
    // Cut between characters, never inside a surrogate pair.
    expect(postName({ ...video, title: '\u{1F600}'.repeat(120) })).toBe('\u{1F600}'.repeat(100));
  });
});

describe('sidecar', () => {
  it('post.json in the folder of a gallery, with every file and its source', () => {
    const p = post('gallery');
    const paths = assetPaths(p);
    const s = sidecar(p, paths, new Date('2026-10-28T19:20:00.123Z'));
    expect(s.filename).toBe('Reddit/thisecommercelife/comics/2026-10-13/The day all billionaires died…/post.json');
    const body = JSON.parse(s.json);
    expect(body).toMatchObject({
      source: 'reddit',
      id: '1x4toay',
      url: 'https://www.reddit.com/r/comics/comments/1x4toay/the_day_all_billionaires_died/',
      subreddit: 'comics',
      author: 'thisecommercelife',
      title: '"The day all billionaires died…"',
      created: '2026-10-13T11:04:05Z',
      type: 'gallery',
      downloaded: '2026-10-28T19:20:00Z',
    });
    expect(body.files).toHaveLength(20);
    expect(body.files[0]).toEqual({ name: '01.png', source: 'https://i.redd.it/ktgekf69v7vh1.png' });
    expect(body.files[19]).toEqual({ name: '20.png', source: 'https://i.redd.it/g79cuk69v7vh1.png' });
    expect(s.json.endsWith('\n')).toBe(true);
  });

  it('a title with a dot in it keeps the whole title', () => {
    expect(sidecarPath(assetPaths({ ...video, title: 'Mod v1.2' }))).toBe('Reddit/x/odd/2026-01-02/Mod v1.2.json');
  });

  it('a single file gets a .json beside it', () => {
    const s = sidecar(video, assetPaths(video), new Date(0));
    expect(s.filename).toBe('Reddit/x/odd/2026-01-02/Who me yes.json');
    expect(JSON.parse(s.json).files).toEqual([{ name: 'Who me yes.mp4', source: 'https://v.redd.it/a1/HLSPlaylist.m3u8?x=1' }]);
  });
});

describe('assetAllowed', () => {
  const page = 'https://www.reddit.com/r/comics/';
  it('takes Reddit media hosts and the page origin, nothing else', () => {
    expect(assetAllowed('https://i.redd.it/a.png', page)).toBe(true);
    expect(assetAllowed('https://v.redd.it/a/HLSPlaylist.m3u8', page)).toBe(true);
    expect(assetAllowed('https://packaged-media.redd.it/a/pb/m2-res_1080p.mp4?e=1', page)).toBe(true);
    expect(assetAllowed('https://www.reddit.com/gallery/abc', page)).toBe(true);
    expect(assetAllowed('http://127.0.0.1:8787/media/reddit/g1.png', 'http://127.0.0.1:8787/reddit.html')).toBe(true);
    expect(assetAllowed('https://i.imgur.com/a.png', page)).toBe(false);
    expect(assetAllowed('https://evil.example/redd.it/a.png', page)).toBe(false);
    expect(assetAllowed('https://xredd.it/a.png', page)).toBe(false);
    expect(assetAllowed('http://127.0.0.1:8787/x.png', page)).toBe(false);
    expect(assetAllowed('file:///C:/x.png', 'file:///C:/')).toBe(false);
    expect(assetAllowed('not a url', page)).toBe(false);
  });
});

import type { Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, expectAudioMatch, expectAvPair, expectFramesMatch, finished, newestEntry, test, view, type Magpie } from '../fixtures';
import { testsiteDir } from '../paths';

const FIXTURES = join(testsiteDir, 'public', 'media', 'reddit');
const md5 = (buf: Buffer) => createHash('md5').update(buf).digest('hex');
const fixtureMd5 = (name: string) => md5(readFileSync(join(FIXTURES, name)));

/**
 * The post.json the background wrote for the post with `id`, decoded from the
 * data: URL it handed the downloads API. Playwright saves extension downloads
 * under names of its own, so the URL is the reliable way to find it.
 */
async function sidecarFor(popup: Page, id: string): Promise<{ filename: string; body: Record<string, unknown> }> {
  let found: { filename: string; body: Record<string, unknown> } | undefined;
  await expect
    .poll(async () => {
      const items = await popup.evaluate(() => chrome.downloads.search({}).then((list) => list.map((d) => ({ url: d.url, filename: d.filename, state: d.state }))));
      for (const d of items) {
        if (!d.url.startsWith('data:application/json') || d.state !== 'complete') continue;
        const body = JSON.parse(decodeURIComponent(d.url.slice(d.url.indexOf(',') + 1))) as Record<string, unknown>;
        if (body.id === id) found = { filename: d.filename, body };
      }
      return found !== undefined;
    })
    .toBe(true);
  return found!;
}

/** The post row whose permalink holds `part`. Post rows carry the permalink as their URL. */
function post(popup: Page, part: string) {
  return popup.locator(`[data-testid="candidate"][data-url*="${part}"]`);
}

/** Open the feed and the popup for its tab, where every post is a row. */
async function openFeed(magpie: Magpie) {
  const page = await magpie.context.newPage();
  await page.goto('/reddit.html');
  const popup = await magpie.popupFor(page);
  await expect(post(popup, '/comments/gal1/')).toBeVisible({ timeout: 15_000 });
  return { page, popup };
}

/**
 * Open a post's sheet, check how many files it lists, and press Download.
 * Returns the job ids of the group, in file order. A small file is saved
 * within milliseconds, so the ids come from the job events the popup gets,
 * which carry every job from the moment it is queued.
 */
async function startPost(popup: Page, part: string, files: number): Promise<string[]> {
  await view(popup, 'This page');
  const row = post(popup, part);
  await row.getByRole('button').first().click();
  const sheet = popup.getByTestId('sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('post-files').locator('li')).toHaveCount(files, { timeout: 15_000 });
  // "images" when every file is a picture, else "files".
  await expect(sheet.getByTestId('start')).toHaveText(new RegExp(`^Download ${files} (file|image)${files === 1 ? '' : 's'}( again)?$`));
  await popup.evaluate(() => {
    const seen = new Map<string, number>();
    (window as unknown as { __jobs: Map<string, number> }).__jobs = seen;
    chrome.runtime.onMessage.addListener((m: { magpie?: string; event?: { type: string; jobs?: { id: string; group?: { index: number } }[] } }) => {
      if (m?.magpie === 'ui' && m.event?.type === 'jobs') for (const j of m.event.jobs ?? []) if (j.group) seen.set(j.id, j.group.index);
    });
  });
  await sheet.getByTestId('start').click();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => popup.evaluate(() => (window as unknown as { __jobs: Map<string, number> }).__jobs.size)).toBe(files);
  const ids = await popup.evaluate(() => [...(window as unknown as { __jobs: Map<string, number> }).__jobs].sort((a, b) => a[1] - b[1]).map(([id]) => id));
  expect(ids, 'one job per file').toHaveLength(files);
  return ids;
}

test('a feed lists one row per post with what it holds, and never the ad', async ({ magpie }) => {
  const { popup } = await openFeed(magpie);
  const rows = popup.getByTestId('candidate');
  // gallery, image, gif, video, hls video. A link or text post has nothing to save, and the ad is not a shreddit-post.
  await expect(rows).toHaveCount(5);
  await expect(popup.locator('[data-testid="candidate"][data-url*="/comments/ad1/"]')).toHaveCount(0);
  await expect(post(popup, '/comments/gal1/')).toContainText('r/magpietest · Gallery');
  await expect(post(popup, '/comments/gal1/').getByTestId('candidate-title')).toHaveText('Four noisy squares');
  await expect(post(popup, '/comments/img1/')).toContainText('JPG image');
  await expect(post(popup, '/comments/gif1/')).toContainText('GIF');
  await expect(post(popup, '/comments/vid1/')).toContainText('Video 720p');
  await expect(post(popup, '/comments/hls1/')).toContainText('Video');
  await expect(post(popup, '/comments/lnk1/')).toHaveCount(0);
  await expect(post(popup, '/comments/txt1/')).toHaveCount(0);
  // Rows in page order, top of the page first.
  await expect(rows.first()).toHaveAttribute('data-url', /gal1/);
  await expect(rows.last()).toHaveAttribute('data-url', /hls1/);
  // The post's preview is its tile; nothing is fetched to make one.
  await expect(post(popup, '/comments/gal1/').getByTestId('thumb')).toHaveAttribute('src', /\/media\/reddit\/single\.jpg/);
});

test('gallery: every original saved byte for byte into one folder, one history entry for the post', async ({ magpie }) => {
  const { popup } = await openFeed(magpie);
  const previous = await newestEntry(popup);
  const ids = await startPost(popup, '/comments/gal1/', 4);

  // The four files are one row on Downloads, and while they download the post's card is gray; opening it shows that row.
  await view(popup, 'Downloads');
  const group = popup.getByTestId('job-group').first();
  await expect(group).toBeVisible();
  expect(((await group.getAttribute('data-jobs')) ?? '').split(' ').sort()).toEqual([...ids].sort());
  await view(popup, 'This page');
  const row = post(popup, '/comments/gal1/');
  await expect(row).toHaveAttribute('data-state', 'queued');
  await row.getByRole('button').first().click();
  await expect(popup.getByRole('tab', { name: /Downloads/ })).toHaveAttribute('aria-selected', 'true');
  await expect(popup.getByTestId('job-group').first()).toHaveClass(/flash/);
  await expect(popup.getByTestId('job-group').first()).toContainText('4 files');

  const { jobId, filename } = await finished(popup, previous);
  expect(filename).toBe('Reddit/fixture/magpietest/Four noisy squares');
  await view(popup, 'History');
  const entry = popup.locator(`[data-testid="archive-entry"][data-job-id="${jobId}"]`);
  await expect(entry).toContainText('4 files');
  await expect(entry.getByTestId('archive-title')).toHaveText('Four noisy squares');
  await expect(popup.getByTestId('job')).toHaveCount(0);
  await expect(popup.getByTestId('job-group')).toHaveCount(0);

  // The files, in slot order, are the originals.
  const want = ['g1.png', 'g2.png', 'g3.png', 'g4.png'].map(fixtureMd5);
  expect(new Set(want).size, 'fixtures differ').toBe(4);
  for (const [i, id] of ids.entries()) {
    const file = await magpie.exportJob(popup, id, `reddit-gallery-${i + 1}.png`);
    expect(md5(readFileSync(file)), `file ${i + 1}`).toBe(want[i]);
  }

  // post.json beside the files: subreddit, title, author, date, URL, and where each file came from.
  const { body } = await sidecarFor(popup, 'gal1');
  expect(body).toMatchObject({
    source: 'reddit',
    id: 'gal1',
    url: 'http://127.0.0.1:8787/r/magpietest/comments/gal1/four_noisy_squares/',
    subreddit: 'magpietest',
    author: 'fixture',
    title: 'Four noisy squares',
    created: '2026-10-28T10:00:00Z',
    type: 'gallery',
  });
  expect(body.downloaded).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(body.files).toEqual([1, 2, 3, 4].map((n) => ({ name: `0${n}.png`, source: `http://127.0.0.1:8787/crawl/reddit/g${n}.png` })));

  // Saved: the post stays where it was on This page, with a check mark that names its folder and file count.
  await view(popup, 'This page');
  await expect(row).toHaveAttribute('data-state', 'archived');
  await expect(row.getByTestId('archived-badge')).toHaveAttribute('title', /Four noisy squares \(4 files\)$/);
  await expect(popup.getByTestId('candidate').first()).toHaveAttribute('data-url', /gal1/);
  await expect(row).toContainText('r/magpietest · Gallery');
});

test('gif: the original GIF, not the MP4 the player uses', async ({ magpie }) => {
  const { popup } = await openFeed(magpie);
  const previous = await newestEntry(popup);
  const [id] = await startPost(popup, '/comments/gif1/', 1);
  const { filename } = await finished(popup, previous);
  expect(filename).toBe('Reddit/fixture/magpietest/A test pattern.gif');
  const file = await magpie.exportJob(popup, id!, 'reddit-gif.gif');
  expect(md5(readFileSync(file))).toBe(fixtureMd5('anim.gif'));
  // A single file gets its .json beside it, naming that one file.
  const { body } = await sidecarFor(popup, 'gif1');
  expect(body).toMatchObject({ type: 'gif', author: 'fixture', created: '2026-10-28T10:00:00Z' });
  expect(body.files).toEqual([{ name: 'A test pattern.gif', source: 'http://127.0.0.1:8787/media/reddit/anim.gif' }]);
});

test('video: the largest packaged MP4, audio included, in one fetch', async ({ magpie }) => {
  const { popup } = await openFeed(magpie);
  const previous = await newestEntry(popup);
  const [id] = await startPost(popup, '/comments/vid1/', 1);
  const { filename } = await finished(popup, previous);
  expect(filename).toBe('Reddit/fixture/magpietest/Harbor with audio.mp4');
  const file = await magpie.exportJob(popup, id!, 'reddit-video.mp4');
  expect(md5(readFileSync(file))).toBe(fixtureMd5('m2-res_720p.mp4'));
  expectAvPair(file);
});

test('video without packaged MP4s: the HLS master at its best quality, audio merged', async ({ magpie }) => {
  const { popup } = await openFeed(magpie);
  const previous = await newestEntry(popup);
  const [id] = await startPost(popup, '/comments/hls1/', 1);
  const { filename } = await finished(popup, previous);
  expect(filename).toBe('Reddit/fixture/magpietest/Night train, HLS only.mp4');
  const file = await magpie.exportJob(popup, id!, 'reddit-hls.mp4');
  expectFramesMatch(file, '720');
  expectAudioMatch(file);
});

/** What Reddit's player does as a post scrolls into view: fetch the video's HLS master, or load the GIF's MP4 in a <video>. */
async function play(page: Page) {
  await page.evaluate(async () => {
    await fetch('/media/hls-fmp4/master.m3u8').then((r) => r.text());
    const v = document.createElement('video');
    v.muted = true;
    v.src = '/media/reddit/m2-res_360p.mp4';
    document.body.append(v);
    await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
  });
}

test('playing posts: the streams their players load go under the posts, with no rows of their own', async ({ magpie }) => {
  const { page, popup } = await openFeed(magpie);
  const rows = popup.locator('[data-testid="candidate"]');
  const posts = await rows.count();
  await play(page);
  // A stream nobody's player lists still gets a row, and says when the sniffer has caught up.
  await page.evaluate(() => fetch('/media/hls-ts/index.m3u8').then((r) => r.text()));
  await expect(popup.locator('[data-testid="candidate"][data-url*="/hls-ts/"]')).toBeVisible({ timeout: 15_000 });
  const urls = await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-url')));
  expect(urls.filter((u) => /hls-fmp4|m2-res_360p/.test(u ?? ''))).toEqual([]);
  expect(urls).toHaveLength(posts + 1);
});

test('a post page: a stream the post does not list is still filed by user and subreddit', async ({ magpie }) => {
  const url = 'http://127.0.0.1:8787/r/magpietest/comments/lnk1/an_article/';
  const post = '<shreddit-post id="t3_lnk1" created-timestamp="2026-10-28T10:00:00.000000+0000" post-type="link" permalink="/r/magpietest/comments/lnk1/an_article/" content-href="https://example.com/clip" post-title="An article elsewhere" subreddit-prefixed-name="r/magpietest" author="fixture"></shreddit-post>';
  await magpie.context.route(url, (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>An embedded clip</title>${post}` }));
  const page = await magpie.context.newPage();
  await page.goto(url);
  await page.evaluate(() => fetch('/media/hls-fmp4/master.m3u8').then((r) => r.text()));
  const popup = await magpie.popupFor(page);
  // The clip is the only row: the link post around it has nothing to save.
  await expect(popup.locator('[data-testid="candidate"][data-url*="/hls-fmp4/"]')).toBeVisible({ timeout: 15_000 });
  await expect(popup.getByTestId('candidate')).toHaveCount(1);
  const dir = await magpie.keepNames(page);
  await popup.locator('[data-testid="candidate"][data-url*="/hls-fmp4/"]').getByRole('button').first().click();
  await expect(popup.getByTestId('save-as')).toHaveAttribute('title', /^Downloads\/Reddit\/fixture\/magpietest\/An embedded clip.*\.mp4$/, { timeout: 15_000 });
  await popup.getByTestId('sheet').getByTestId('start').click();
  const saved = () => readdirSync(dir, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => f.endsWith('.mp4'));
  await expect.poll(saved, { timeout: 60_000 }).toEqual([expect.stringMatching(/^Reddit\/fixture\/magpietest\/An embedded clip.*\.mp4$/)]);
});

test('on disk: username, subreddit, title, and a name already taken gets the post id', async ({ magpie }) => {
  const { page, popup } = await openFeed(magpie);
  const dir = await magpie.keepNames(page);
  const tree = () =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => relative(dir, join(f.parentPath, f.name)).replaceAll('\\', '/'))
      .sort();
  const at = 'Reddit/fixture/magpietest';

  await startPost(popup, '/comments/gif1/', 1);
  await startPost(popup, '/comments/gal1/', 4);
  const first = [`${at}/A test pattern.gif`, `${at}/A test pattern.json`, ...['01.png', '02.png', '03.png', '04.png', 'post.json'].map((n) => `${at}/Four noisy squares/${n}`)];
  await expect.poll(tree, { timeout: 30_000 }).toEqual([...first].sort());
  expect(md5(readFileSync(join(dir, at, 'Four noisy squares', '01.png')))).toBe(fixtureMd5('g1.png'));

  await startPost(popup, '/comments/gal1/', 4);
  const second = ['01.png', '02.png', '03.png', '04.png', 'post.json'].map((n) => `${at}/Four noisy squares [gal1]/${n}`);
  await expect.poll(tree, { timeout: 30_000 }).toEqual([...first, ...second].sort());
});

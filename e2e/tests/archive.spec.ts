import type { Page } from '@playwright/test';
import { download, expect, openCandidate, openSettings, playAndWait, start, test, view, type Magpie } from '../fixtures';

async function setArchiveSize(magpie: Magpie, n: number) {
  const popup = await magpie.popup();
  await openSettings(popup);
  const input = popup.getByTestId('archive-size');
  await expect(input).toHaveValue('25');
  // Typing alone saves nothing; Enter commits, so a half typed number never trims history.
  await input.fill(String(n));
  await input.press('Enter');
  await expect(popup.getByTestId('saved')).toHaveClass(/opacity-100/);
  await popup.close();
}

function candidate(page: Page, urlPart: string) {
  return page.locator(`[data-testid="candidate"][data-url*="${urlPart}"]`);
}

test('a finished download moves to history and its media is marked as downloaded', async ({ magpie }) => {
  const page = await magpie.context.newPage();
  await playAndWait(page, '/hls-ts.html');
  const popup = await magpie.popup();
  const { filename } = await download(popup, '/media/hls-ts/index.m3u8');
  expect(filename).toBe('Harbor at Dusk.mp4');

  await view(popup, 'History');
  const entry = popup.getByTestId('archive-entry');
  await expect(entry).toHaveCount(1);
  await expect(entry.getByTestId('archive-title')).toHaveText('Harbor at Dusk');
  await expect(entry).toContainText('0:20');
  await expect(popup.getByTestId('job')).toHaveCount(0);

  // Already downloaded: still listed, with a check mark that says when and as what. The sheet says so before a second copy.
  await view(popup, 'This page');
  const row = candidate(popup, '/media/hls-ts/index.m3u8');
  await expect(row).toHaveAttribute('data-state', 'archived');
  const badge = row.getByTestId('archived-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAttribute('title', /^Downloaded .+ as Harbor at Dusk\.mp4$/);
  const sheet = await openCandidate(popup, '/media/hls-ts/index.m3u8');
  await expect(sheet.getByTestId('archived-note')).toContainText('Harbor at Dusk.mp4');
  await expect(sheet.getByTestId('start')).toHaveText(/^Download.* again$/);
  await popup.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  // Downloads lists what the page has that is already saved, with the same check mark, and opens the same sheet.
  const forTab = await magpie.popupFor(page);
  await view(forTab, 'Downloads');
  await expect(forTab.getByRole('heading', { name: 'Downloaded from this page' })).toBeVisible({ timeout: 15_000 });
  const again = forTab.getByTestId('downloaded');
  await expect(again).toHaveCount(1);
  await expect(again.getByTestId('archived-badge')).toHaveAttribute('title', /as Harbor at Dusk\.mp4$/);
  await again.getByRole('button').first().click();
  await expect(forTab.getByTestId('sheet').getByTestId('archived-note')).toContainText('Harbor at Dusk.mp4');
  await forTab.close();

  // The row's More menu opens the page in a new tab.
  await view(popup, 'History');
  await entry.hover();
  await entry.getByRole('button', { name: 'More' }).click();
  const opened = magpie.context.waitForEvent('page');
  await popup.getByRole('menuitem', { name: 'Open page' }).click();
  await expect(await opened).toHaveURL('http://127.0.0.1:8787/hls-ts.html');

  // Removing the entry makes the media available again.
  await entry.hover();
  await entry.getByRole('button', { name: 'More' }).click();
  await popup.getByRole('menuitem', { name: 'Remove from history' }).click();
  await expect(entry).toHaveCount(0);
  await view(popup, 'This page');
  await expect(row.first()).toBeVisible();
  await expect(row.first().getByTestId('archived-badge')).toHaveCount(0);
  await expect(popup.getByTestId('downloaded')).toHaveCount(0);
});

test('media keeps its place on the page once it is downloaded', async ({ magpie }) => {
  const page = await magpie.context.newPage();
  await playAndWait(page, '/hls-ts.html');
  await page.evaluate(() => fetch('/media/hls-byterange/index.m3u8').then((r) => r.text()));
  const popup = await magpie.popupFor(page);
  const urls = () => popup.getByTestId('candidate').evaluateAll((els) => els.map((e) => e.getAttribute('data-url')));
  await expect.poll(async () => (await urls()).length, { timeout: 15_000 }).toBe(2);
  const before = await urls();
  // The one on top: downloaded media used to move into a section below the rest.
  await download(popup, new URL(before[0]!).pathname);
  await view(popup, 'This page');
  await expect(popup.getByTestId('candidate').first()).toHaveAttribute('data-state', 'archived');
  expect(await urls()).toEqual(before);
  await expect(popup.getByTestId('candidate').first().getByTestId('archived-badge')).toBeVisible();
  await expect(popup.getByTestId('candidate').last().getByTestId('archived-badge')).toHaveCount(0);
});

test('history size keeps the newest entries, and 0 turns history off', async ({ magpie }) => {
  await setArchiveSize(magpie, 1);
  const progressive = await magpie.context.newPage();
  await playAndWait(progressive, '/progressive.html');
  const hls = await magpie.context.newPage();
  await playAndWait(hls, '/hls-ts.html');
  const popup = await magpie.popup();

  await download(popup, '/media/progressive/clip.mp4');
  const entries = popup.getByTestId('archive-entry');
  // A plain MP4's length comes from its movie header, and a plain file is marked like a stream.
  await expect(entries.first()).toContainText('0:20');
  await expect(candidate(popup, '/media/progressive/clip.mp4').first()).toHaveAttribute('data-state', 'archived');
  await download(popup, '/media/hls-ts/index.m3u8');
  await expect(entries).toHaveCount(1);
  await expect(entries.first().getByTestId('archive-title')).toHaveText('Harbor at Dusk');
  // The entry that fell out no longer marks its media.
  await expect(candidate(popup, '/media/progressive/clip.mp4').first()).toHaveAttribute('data-state', 'fresh');

  const settings = await magpie.popup();
  await openSettings(settings);
  await settings.getByTitle('Keep one entry less').click();
  await expect(settings.getByTestId('archive-size')).toHaveValue('0');
  await expect(entries).toHaveCount(0);

  // History off: a finished download leaves the list with no record, and hides nothing.
  // The segments are cached by now, so the job can be gone before a count check runs; record that it was listed.
  const row = candidate(popup, '/media/hls-ts/index.m3u8').first();
  await expect(row).toBeVisible();
  await popup.evaluate(() => {
    const w = window as unknown as { __jobsSeen: number };
    w.__jobsSeen = 0;
    new MutationObserver(() => (w.__jobsSeen = Math.max(w.__jobsSeen, document.querySelectorAll('[data-testid="job"]').length))).observe(document.body, { subtree: true, childList: true });
  });
  await start(popup, '/media/hls-ts/index.m3u8');
  await view(popup, 'Downloads');
  const jobs = popup.getByTestId('job');
  await expect(jobs).toHaveCount(0, { timeout: 60_000 });
  expect(await popup.evaluate(() => (window as unknown as { __jobsSeen: number }).__jobsSeen)).toBe(1);
  await expect(popup.getByText('Nothing downloading')).toBeVisible();
  await expect(entries).toHaveCount(0);
  await view(popup, 'This page');
  await expect(row).toBeVisible();
});

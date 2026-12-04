/**
 * Turns fragmented MP4 files into plain ones with the engine's own SampleIndex
 * (src/engine/plain.ts), the way OutputFile.finish does, and checks each result
 * against its source with ffprobe inside WSL: the same packets in each stream,
 * with the same timestamps, sizes, keyframe flags and bytes.
 *
 *   node scripts/plain-check.ts <file.mp4>... [--out <dir>]
 *
 * Each result is written beside its source as <name>.plain.mp4, or into <dir>.
 * Also the way to make a recording from Magpie 0.10.0 or older seekable: those
 * were saved fragmented.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, openSync, readSync, statSync, writeSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';

const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 15) || (major === 23 && minor < 5)) {
  console.error(`plain-check needs Node 22.15 or newer for module.registerHooks; this is Node ${process.versions.node}.`);
  process.exit(1);
}

// The engine's modules import each other without a file extension, as the bundler expects; Node needs the .ts spelled out.
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        // Not a .ts module: resolve it as written.
      }
    }
    return nextResolve(specifier, context);
  },
});
const { SampleIndex } = await import('../src/engine/plain.ts');

/** Bytes per read. Not a round number, so box headers fall across reads. */
const READ = 1_000_003;

function wslPath(winPath: string): string {
  if (process.platform !== 'win32') return winPath;
  return winPath.replace(/^([A-Za-z]):[\\/]/, (_, d: string) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
}

function ffprobe(args: string[]): string {
  const opts = { encoding: 'utf8' as const, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] as ('ignore' | 'pipe')[] };
  return process.platform === 'win32' ? execFileSync('wsl', ['-u', 'trevor', '--', 'ffprobe', ...args], opts) : execFileSync('ffprobe', args, opts);
}

/** Stream indexes of `file`, with each stream's type. */
function streams(file: string): { index: number; type: string }[] {
  const out = ffprobe(['-v', 'error', '-show_entries', 'stream=index,codec_type', '-of', 'csv=p=0', wslPath(file)]);
  return out
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => ({ index: Number(l.split(',')[0]), type: l.split(',')[1]?.trim() ?? '' }));
}

/** One line per packet of stream `index`: pts, dts, size, flags and the hash of its bytes. */
function packets(file: string, index: number): string[] {
  const out = ffprobe(['-v', 'error', '-select_streams', String(index), '-show_entries', 'packet=pts,dts,size,flags,data_hash', '-show_data_hash', 'md5', '-of', 'csv=p=0', wslPath(file)]);
  return out
    .split('\n')
    .filter((l) => l.trim())
    .map((line) => {
      // ffprobe says in two ways that the edit list cuts a packet off (AAC priming): side data in a
      // fragmented file, the discard flag in a plain one. Keep pts, dts, size, keyframe or not, and hash.
      const [pts, dts, size, flags = '', hash] = line.trim().split(',');
      return [pts, dts, size, flags[0], hash].join(',');
    });
}

/** Write the plain copy of `source` to `target`. Null when the index refuses the file, with the reason. */
function convert(source: string, target: string): { refused: string | null; moov: number; ms: number } {
  const index = new SampleIndex();
  const fd = openSync(source, 'r');
  const size = statSync(source).size;
  const buf = new Uint8Array(READ);
  const started = performance.now();
  for (let at = 0; at < size; ) {
    const n = readSync(fd, buf, 0, READ, at);
    if (n <= 0) break;
    index.watch(buf.subarray(0, n));
    at += n;
  }
  closeSync(fd);
  const plain = index.plain();
  const ms = performance.now() - started;
  if (!plain) return { refused: index.refused ?? 'nothing to index', moov: 0, ms };
  copyFileSync(source, target);
  const out = openSync(target, 'r+');
  writeSync(out, plain.moov, 0, plain.moov.byteLength, size);
  writeSync(out, plain.head, 0, plain.head.byteLength, 0);
  closeSync(out);
  return { refused: null, moov: plain.moov.byteLength, ms };
}

const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const outDir = outAt >= 0 ? args[outAt + 1] : undefined;
const files = args.filter((a, i) => a !== '--out' && (outAt < 0 || i !== outAt + 1));
if (!files.length) {
  console.error('usage: node scripts/plain-check.ts <file.mp4>... [--out <dir>]');
  process.exit(1);
}

let failed = 0;
for (const source of files) {
  const target = join(outDir ?? dirname(source), `${basename(source).replace(/\.mp4$/i, '')}.plain.mp4`);
  const made = convert(source, target);
  if (made.refused) {
    failed++;
    console.log(`FAIL  ${source}: the index refused it (${made.refused})`);
    continue;
  }
  console.log(`${source}: read in ${Math.round(made.ms)} ms, moov of ${made.moov} bytes, written to ${target}`);
  const before = streams(source);
  const after = streams(target);
  if (before.length !== after.length || before.some((s, i) => s.type !== after[i]?.type)) {
    failed++;
    console.log(`FAIL  streams: ${before.map((s) => s.type).join(', ')} became ${after.map((s) => s.type).join(', ')}`);
    continue;
  }
  for (const s of before) {
    const want = packets(source, s.index);
    const got = packets(target, s.index);
    const same = got.filter((g, i) => g === want[i]).length;
    const ok = got.length === want.length && same === want.length;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${s.type} packets: ${same} of ${want.length} the same (${got.length} in the plain file)`);
    if (!ok) {
      const at = got.findIndex((g, i) => g !== want[i]);
      console.log(`      first difference at packet ${at}: fragmented ${want[at] ?? 'none'} | plain ${got[at] ?? 'none'}`);
    }
  }
}
process.exit(failed ? 1 : 0);

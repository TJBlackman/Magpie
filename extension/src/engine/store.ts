import type { SampleIndex } from './plain';

/**
 * Output file for a job. Prefers OPFS so a multi GB job never sits in memory.
 * Firefox refuses OPFS in private browsing ("Security error when calling
 * GetDirectory"), and with "Always use private browsing mode" that includes the
 * extension's own background page. Then chunks are held as Blob parts and
 * joined at the end, which costs RAM equal to the file size until the save.
 *
 * With a SampleIndex the file is watched as it is written, and a fragmented
 * MP4 is finished as a plain one (see plain.ts), which players can seek in.
 */
export class OutputFile {
  private writable: FileSystemWritableFileStream | null = null;
  private handle: FileSystemFileHandle | null = null;
  private parts: Blob[] | null = null;
  bytes = 0;

  private static opfs: Promise<FileSystemDirectoryHandle | null> | null = null;

  /** @param index reads every byte appended; null for a file saved exactly as it was fetched */
  constructor(
    readonly name: string,
    private readonly index: SampleIndex | null = null,
  ) {}

  /**
   * The OPFS jobs directory, or null when the browser refuses OPFS here.
   * Without persistent storage both browsers cap the extension at 10 GiB, about
   * five hours of a 5 Mbps stream. The unlimitedStorage permission lifts that in
   * Chrome; Firefox also needs persist(), which it grants that permission silently.
   */
  static dir(): Promise<FileSystemDirectoryHandle | null> {
    OutputFile.opfs ??= navigator.storage
      .persist()
      .catch(() => false)
      .then(() => navigator.storage.getDirectory())
      .then((root) => root.getDirectoryHandle('jobs', { create: true }))
      .catch((e: unknown) => {
        console.warn('OPFS unavailable, buffering downloads in memory:', e);
        return null;
      });
    return OutputFile.opfs;
  }

  /** True when this file is buffered in memory instead of OPFS. */
  get inMemory(): boolean {
    return this.parts !== null;
  }

  async open(): Promise<void> {
    const dir = await OutputFile.dir();
    if (!dir) {
      this.parts = [];
      return;
    }
    this.handle = await dir.getFileHandle(this.name, { create: true });
    this.writable = await this.handle.createWritable({ keepExistingData: false });
  }

  async append(chunk: Uint8Array): Promise<void> {
    this.index?.watch(chunk);
    if (this.parts) {
      // Blob copies the bytes, so callers may reuse their buffer.
      this.parts.push(new Blob([chunk as unknown as ArrayBufferView<ArrayBuffer>]));
    } else {
      if (!this.writable) throw new Error('output not open');
      await this.writable.write(chunk as unknown as ArrayBufferView<ArrayBuffer>);
    }
    this.bytes += chunk.byteLength;
  }

  /**
   * Replace the first bytes of the file with `bytes` of the same length, e.g.
   * an init segment with real durations once a live recording ends. Call it
   * right before finish(): later appends would land after `bytes`, not at the end.
   */
  async overwriteStart(bytes: Uint8Array): Promise<void> {
    if (this.parts) {
      if (this.parts[0]?.size !== bytes.byteLength) throw new Error('overwriteStart: first chunk has a different size');
      this.parts[0] = new Blob([bytes as unknown as ArrayBufferView<ArrayBuffer>]);
      return;
    }
    if (!this.writable) throw new Error('output not open');
    await this.writable.write({ type: 'write', position: 0, data: bytes as unknown as ArrayBufferView<ArrayBuffer> });
  }

  /**
   * Turn the fragmented MP4 written so far into a plain one, when the index
   * could follow all of it: the moov with the sample tables goes after the
   * last byte, and the first bytes become free space and the header of one
   * mdat over the rest. Otherwise the file stays as it is. The moov is written
   * first, so a failure before the last write leaves the fragmented file, with
   * bytes after its last fragment that players pass over.
   */
  private async makePlain(): Promise<void> {
    let plain: ReturnType<SampleIndex['plain']> = null;
    try {
      plain = this.index?.plain() ?? null;
    } catch (e) {
      console.warn('The file stays a fragmented MP4:', e);
    }
    if (!plain) return;
    if (this.parts) {
      const all = new Blob(this.parts);
      this.parts = [new Blob([plain.head as unknown as ArrayBufferView<ArrayBuffer>]), all.slice(plain.head.byteLength), new Blob([plain.moov as unknown as ArrayBufferView<ArrayBuffer>])];
    } else {
      if (!this.writable) throw new Error('output not open');
      // By position: overwriteStart may have left the cursor at the start of the file.
      await this.writable.write({ type: 'write', position: this.bytes, data: plain.moov as unknown as ArrayBufferView<ArrayBuffer> });
      await this.writable.write({ type: 'write', position: 0, data: plain.head as unknown as ArrayBufferView<ArrayBuffer> });
    }
    this.bytes += plain.moov.byteLength;
  }

  async finish(): Promise<File> {
    await this.makePlain();
    if (this.parts) {
      const file = new File(this.parts, this.name);
      this.parts = [];
      return file;
    }
    if (!this.writable || !this.handle) throw new Error('output not open');
    await this.writable.close();
    this.writable = null;
    return this.handle.getFile();
  }

  async abort(): Promise<void> {
    if (this.parts) {
      this.parts = [];
      return;
    }
    try {
      await this.writable?.abort();
    } catch {
      /* ignore */
    }
    this.writable = null;
    await OutputFile.remove(this.name);
  }

  static async remove(name: string): Promise<void> {
    try {
      const dir = await OutputFile.dir();
      await dir?.removeEntry(name);
    } catch {
      /* already gone */
    }
  }

  /** Delete leftovers from crashed sessions. */
  static async sweep(keep: Set<string>): Promise<void> {
    try {
      const dir = await OutputFile.dir();
      if (!dir) return;
      // Chrome supports async iteration of directory handles; Firefox too (111+).
      for await (const [name] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
        if (!keep.has(name)) await dir.removeEntry(name).catch(() => {});
      }
    } catch {
      /* OPFS unavailable */
    }
  }
}

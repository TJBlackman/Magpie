import { describe, expect, it } from 'vitest';
import { audioOnlyVariant, liveStartIndex, parseAttributes, parseHls, type HlsMedia } from './hls';
import { detect } from './detect';

describe('parseAttributes', () => {
  it('handles quoted and bare values', () => {
    expect(parseAttributes('BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"')).toEqual({
      BANDWIDTH: '1280000',
      RESOLUTION: '1280x720',
      CODECS: 'avc1.4d401f,mp4a.40.2',
      AUDIO: 'aud',
    });
  });
});

describe('parseHls', () => {
  it('parses a master playlist', () => {
    const p = parseHls(
      `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360/index.m3u8`,
      'https://cdn.example/v/master.m3u8',
    );
    expect(p.kind).toBe('master');
    if (p.kind !== 'master') return;
    expect(p.variants).toHaveLength(2);
    expect(p.variants[0]!.uri).toBe('https://cdn.example/v/720/index.m3u8');
    expect(p.variants[0]!.audio).toBe('aud');
    expect(p.renditions[0]!.uri).toBe('https://cdn.example/v/audio/index.m3u8');
  });

  it('starts each segment at the running sum of the lengths before it', () => {
    const p = parseHls('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\na.ts\n#EXTINF:3.5,\nb.ts\n#EXTINF:2,\nc.ts\n#EXT-X-ENDLIST', 'https://a/x.m3u8');
    if (p.kind !== 'media') throw new Error('expected a media playlist');
    expect(p.segments.map((s) => s.start)).toEqual([0, 4, 7.5]);
  });

  it('parses a media playlist with map, key, byterange', () => {
    const p = parseHls(
      `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x000102030405060708090a0b0c0d0e0f
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@0
seg.m4s
#EXTINF:3.5,
#EXT-X-BYTERANGE:500
seg.m4s
#EXT-X-ENDLIST`,
      'https://cdn.example/v/720/index.m3u8',
    );
    expect(p.kind).toBe('media');
    if (p.kind !== 'media') return;
    expect(p.endList).toBe(true);
    expect(p.container).toBe('fmp4');
    expect(p.segments).toHaveLength(2);
    expect(p.segments[0]!.sequence).toBe(10);
    expect(p.segments[0]!.map?.uri).toBe('https://cdn.example/v/720/init.mp4');
    expect(p.segments[0]!.key.method).toBe('AES-128');
    expect(p.segments[0]!.key.iv?.[15]).toBe(0x0f);
    expect(p.segments[1]!.byteRange).toEqual({ length: 500, offset: 1000 });
    expect(p.totalDuration).toBeCloseTo(7.5);
    expect(p.segments.map((s) => s.title)).toEqual(['', '']);
    expect(p.twitch).toBe(false);
  });

  it('keeps the EXTINF title and notices Twitch tags', () => {
    const p = parseHls(
      `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-TWITCH-ELAPSED-SECS:13065.052
#EXT-X-DISCONTINUITY
#EXTINF:2.000,Amazon|2474283100494
ad.ts
#EXT-X-DISCONTINUITY
#EXTINF:2.000,live
a.ts
#EXTINF:2,
b.ts
#EXTINF:2
c.ts`,
      'https://usw2x.playlist.ttvnw.net/v1/playlist/x.m3u8',
    );
    if (p.kind !== 'media') throw new Error('not a media playlist');
    expect(p.twitch).toBe(true);
    expect(p.segments.map((s) => s.title)).toEqual(['Amazon|2474283100494', 'live', '', '']);
    expect(p.segments.map((s) => s.duration)).toEqual([2, 2, 2, 2]);
    expect(p.segments.map((s) => s.discontinuity)).toEqual([true, true, false, false]);
  });

  it('dates each segment from the last PROGRAM-DATE-TIME plus the durations since', () => {
    const p = parseHls(
      `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:40
#EXTINF:2,
early.ts
#EXT-X-PROGRAM-DATE-TIME:2026-11-23T20:00:00.000Z
#EXTINF:2.002,
a.ts
#EXTINF:2,
b.ts
#EXT-X-PROGRAM-DATE-TIME:2026-11-23T20:01:00.500+00:00
#EXTINF:2,
c.ts`,
      'https://cdn.example/live/index.m3u8',
    );
    if (p.kind !== 'media') throw new Error('not a media playlist');
    const at = Date.parse('2026-11-23T20:00:00.000Z');
    expect(p.segments.map((s) => s.date)).toEqual([undefined, at, at + 2002, at + 60_500]);
  });

  it('reads an LL-HLS playlist as its whole segments, and keeps the playlists it reports on', () => {
    // The shape a low latency packager with separate audio serves: parts and a preload hint for the segment
    // in progress, which has no EXTINF yet, and reports on the stream's other playlists.
    const p = parseHls(
      `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=2.32000
#EXT-X-PART-INF:PART-TARGET=0.58000
#EXT-X-MEDIA-SEQUENCE:6829
#EXT-X-MAP:URI="stream_k_vo_b1200000_init.m4s"
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T16:30:47.706Z
#EXTINF:1.00000,
stream_k_vo_b1200000.msn6829.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T16:30:48.706Z
#EXT-X-PART:DURATION=0.50000,INDEPENDENT=YES,URI="stream_k_vo_b1200000.msn6830.0.m4s"
#EXT-X-PART:DURATION=0.50000,INDEPENDENT=YES,URI="stream_k_vo_b1200000.msn6830.1.m4s"
#EXTINF:1.00000,
stream_k_vo_b1200000.msn6830.m4s
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T16:30:49.706Z
#EXT-X-PART:DURATION=0.50000,INDEPENDENT=YES,URI="stream_k_vo_b1200000.msn6831.0.m4s"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="stream_k_vo_b1200000.msn6831.1.m4s"
#EXT-X-RENDITION-REPORT:URI="chunklist_k_session27811008_vo_b500000_cmaf.m3u8",LAST-MSN=6831,LAST-PART=0
#EXT-X-RENDITION-REPORT:URI="chunklist_k_session27811008_ao_b500000_cmaf.m3u8",LAST-MSN=6831,LAST-PART=0`,
      'https://edge.example/llhls/app/stream/chunklist_k_session27811008_vo_b1200000_cmaf.m3u8',
    );
    if (p.kind !== 'media') throw new Error('not a media playlist');
    expect(p.endList).toBe(false);
    expect(p.container).toBe('fmp4');
    expect(p.segments.map((s) => s.sequence)).toEqual([6829, 6830]);
    expect(p.segments.map((s) => s.uri.split('/').pop())).toEqual(['stream_k_vo_b1200000.msn6829.m4s', 'stream_k_vo_b1200000.msn6830.m4s']);
    expect(p.segments[1]!.date).toBe(Date.parse('2026-12-02T16:30:48.706Z'));
    expect(p.reports).toEqual([
      'https://edge.example/llhls/app/stream/chunklist_k_session27811008_vo_b500000_cmaf.m3u8',
      'https://edge.example/llhls/app/stream/chunklist_k_session27811008_ao_b500000_cmaf.m3u8',
    ]);
  });

  it('numbers the stretches between discontinuities, counting those that left a live window', () => {
    const p = parseHls(
      `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:20
#EXT-X-DISCONTINUITY-SEQUENCE:3
#EXTINF:4,
a.ts
#EXTINF:4,
b.ts
#EXT-X-DISCONTINUITY
#EXTINF:4,
c.ts`,
      'https://cdn.example/live/index.m3u8',
    );
    if (p.kind !== 'media') throw new Error('not a media playlist');
    expect(p.segments.map((s) => s.epoch)).toEqual([3, 3, 4]);
    // The count above the segments is not a discontinuity before the first of them.
    expect(p.segments.map((s) => s.discontinuity)).toEqual([false, false, true]);
  });
});

describe('audioOnlyVariant', () => {
  it('is a variant whose codecs are all audio, and never one with a picture size or without codecs', () => {
    expect(audioOnlyVariant({ codecs: 'mp4a.40.2' })).toBe(true);
    expect(audioOnlyVariant({ codecs: 'ec-3, ac-3' })).toBe(true);
    expect(audioOnlyVariant({ codecs: 'avc1.4d401f,mp4a.40.2' })).toBe(false);
    expect(audioOnlyVariant({ codecs: 'mp4a.40.2', resolution: '1280x720' })).toBe(false);
    expect(audioOnlyVariant({})).toBe(false);
  });
});

describe('detect', () => {
  it('flags manifests by mime or extension', () => {
    expect(detect({ url: 'https://a/b/master.m3u8', mime: 'application/octet-stream', resourceType: 'xmlhttprequest', contentLength: 100 })).toBe('hls');
    expect(detect({ url: 'https://a/b/x?y=1', mime: 'application/vnd.apple.mpegurl', resourceType: 'xmlhttprequest', contentLength: 100 })).toBe('hls');
    expect(detect({ url: 'https://a/b/m.mpd', mime: 'application/dash+xml', resourceType: 'xmlhttprequest', contentLength: 100 })).toBe('dash');
  });
  it('ignores segments and small xhr video', () => {
    expect(detect({ url: 'https://a/seg001.ts', mime: 'video/mp2t', resourceType: 'xmlhttprequest', contentLength: 5e6 })).toBeNull();
    expect(detect({ url: 'https://a/chunk-1.m4s', mime: 'video/mp4', resourceType: 'xmlhttprequest', contentLength: 5e6 })).toBeNull();
    expect(detect({ url: 'https://a/clip.mp4', mime: 'video/mp4', resourceType: 'xmlhttprequest', contentLength: 1e5 })).toBeNull();
  });
  it('flags <video src> and big xhr files', () => {
    expect(detect({ url: 'https://a/clip.mp4', mime: 'video/mp4', resourceType: 'media', contentLength: null })).toBe('file');
    expect(detect({ url: 'https://a/clip.mp4', mime: 'video/mp4', resourceType: 'xmlhttprequest', contentLength: 5e7 })).toBe('file');
  });
});

describe('liveStartIndex', () => {
  const media = (durations: number[]) => ({ segments: durations.map((duration) => ({ duration })) }) as unknown as HlsMedia;
  it('keeps at most the lead in from a long window', () => {
    expect(liveStartIndex(media([10, 10, 10, 10, 10, 10]), 30)).toBe(3);
    expect(liveStartIndex(media(Array(1800).fill(2)), 30)).toBe(1785);
  });
});

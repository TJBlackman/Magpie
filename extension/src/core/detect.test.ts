import { describe, expect, it } from 'vitest';
import { manifestUrl, sameRendition, sameStream } from './detect';

describe('manifestUrl', () => {
  it('drops LL-HLS delivery directives and keeps everything else', () => {
    expect(manifestUrl('https://cam.example/live/index.m3u8?token=abc&_HLS_msn=1234&_HLS_part=2&_HLS_skip=YES')).toBe(
      'https://cam.example/live/index.m3u8?token=abc',
    );
    expect(manifestUrl('https://cam.example/live/index.m3u8')).toBe('https://cam.example/live/index.m3u8');
  });
});

describe('sameStream', () => {
  const base = 'https://cam.example/live/index.m3u8';
  it('treats cache busters and timestamps as reloads of one stream', () => {
    expect(sameStream(`${base}?_=1729500000000`, `${base}?_=1729500002000`)).toBe(true);
    expect(sameStream(base, `${base}?t=1729500002`)).toBe(true);
  });
  it('treats a Math.random() cache buster as a reload of one stream', () => {
    expect(sameStream(`${base}?nc=0.7340912345678&v=1.2`, `${base}?nc=0.0519823377125&v=1.2`)).toBe(true);
    expect(sameStream(`${base}?nc=0.7340912345678&v=1.2`, `${base}?nc=0.0519823377125&v=1.3`)).toBe(false);
    // A short decimal is a setting, not a cache buster.
    expect(sameStream(`${base}?speed=0.5`, `${base}?speed=1.5`)).toBe(false);
  });
  it('treats rotating tokens as one stream', () => {
    expect(sameStream(`${base}?id=cam1&token=a8f3k2j9d0s7l1q4`, `${base}?id=cam1&token=z9x8c7v6b5n4m3q2`)).toBe(true);
  });
  it('treats LL-HLS reloads as one stream', () => {
    expect(sameStream(`${base}?_HLS_msn=10&_HLS_part=1`, `${base}?_HLS_msn=11&_HLS_part=0`)).toBe(true);
  });
  it('keeps streams apart when a short id differs', () => {
    expect(sameStream(`${base}?cam=1`, `${base}?cam=2`)).toBe(false);
    expect(sameStream(`${base}?cam=front`, base)).toBe(false);
  });
  it('keeps different paths and hosts apart', () => {
    expect(sameStream(base, 'https://cam.example/live/other.m3u8')).toBe(false);
    expect(sameStream(base, 'https://cdn.example/live/index.m3u8')).toBe(false);
  });
});

describe('sameRendition', () => {
  const dir = 'https://edge.example/llhls/app/ngrp:cam_1.f4v_cmaf/';
  it('takes playlists named after another session for renditions of one stream', () => {
    expect(sameRendition(`${dir}chunklist_k_session76359142_vo_b1200000_cmaf.m3u8`, `${dir}chunklist_k_session27811008_vo_b1200000_cmaf.m3u8`)).toBe(true);
    // The bitrate is a long number too: any quality of the stream belongs to it.
    expect(sameRendition(`${dir}chunklist_k_session76359142_vo_b1200000_cmaf.m3u8`, `${dir}chunklist_k_session27811008_vo_b2400000_cmaf.m3u8?_HLS_msn=12`)).toBe(true);
    expect(sameRendition(`${dir}chunklist_w1502839472_b2000000.m3u8`, `${dir}chunklist_w88213370_b2000000.m3u8`)).toBe(true);
  });
  it('keeps apart other names, other directories, and names without a long number', () => {
    expect(sameRendition(`${dir}chunklist_k_session76359142_vo_b1200000_cmaf.m3u8`, `${dir}chunklist_k_session27811008_ao_b500000_cmaf.m3u8`)).toBe(false);
    expect(sameRendition(`${dir}chunklist_w1502839472.m3u8`, 'https://edge.example/llhls/app/ngrp:cam_2.f4v_cmaf/chunklist_w1502839472.m3u8')).toBe(false);
    expect(sameRendition(`${dir}video_720.m3u8`, `${dir}video_720.m3u8`)).toBe(false);
    expect(sameRendition(`${dir}video_720.m3u8`, `${dir}video_480.m3u8`)).toBe(false);
  });
});

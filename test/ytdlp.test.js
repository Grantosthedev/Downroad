const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildDownloadArgs,
  buildInfoArgs,
  chooseInstagramFileUrl,
  chooseInstagramVideoUrl,
  contextualizeDiagnosis,
  diagnoseYtdlpError,
  findConflictingDownload,
  extractAvailableQualities,
  hasOnlyLegacyFormat,
  removePartialDownloadFiles,
  youtubeRuntimeArgs,
} = require('../src/ytdlp');

test('classifies a dropped connection as an interrupted download', () => {
  const diagnosis = diagnoseYtdlpError('ERROR: [download] Got error: 19739 bytes read, 10323569 more expected. Giving up after 5 retries');
  assert.equal(diagnosis.code, 'incomplete_download');
  assert.match(diagnosis.message, /Check your connection/);
});

test('passes a size cap to yt-dlp only when one is set', () => {
  const base = { url: 'https://youtu.be/a', quality: '1080', outputPath: '/tmp', ffmpegDir: '/bin', platform: 'youtube', denoPath: '/missing' };
  assert.equal(buildDownloadArgs(base).includes('--max-filesize'), false);
  const capped = buildDownloadArgs({ ...base, maxFileSize: '2G' });
  assert.equal(capped[capped.indexOf('--max-filesize') + 1], '2G');
});

test('finds downloads that would share a file in the same folder', () => {
  const active = new Map([
    ['running', { options: { url: 'https://youtu.be/a', outputPath: '/clips', title: 'Great: Video' } }],
    ['no-options', {}],
  ]);
  const find = (options) => findConflictingDownload(active, options);

  assert.equal(find({ url: 'https://youtu.be/a', outputPath: '/clips/', title: null }), 'running');
  assert.equal(find({ url: 'https://youtu.be/b', outputPath: '/clips', title: 'GREAT: VIDEO' }), 'running');
  assert.equal(find({ url: 'https://youtu.be/a', outputPath: '/other', title: 'Great: Video' }), null);
  assert.equal(find({ url: 'https://youtu.be/b', outputPath: '/clips', title: 'Another Video' }), null);
  assert.equal(find({ url: 'https://youtu.be/b', outputPath: '/clips', title: null }), null);
});

test('removes only the partial files of the cancelled download', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'downroad-partials-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const own = ['a.f137.mp4.part', 'a.f137.mp4.ytdl', 'a.f137.mp4.part-Frag1', 'a.f140.m4a.part'];
  const others = ['other.f137.mp4.part', 'other.mp4.ytdl', 'a.f137.mp4', 'a.f137.mp4.partner', 'finished.mp4'];
  for (const file of [...own, ...others]) fs.writeFileSync(path.join(dir, file), '');

  removePartialDownloadFiles([path.join(dir, 'a.f137.mp4'), path.join(dir, 'a.f140.m4a')]);

  assert.deepEqual(fs.readdirSync(dir).sort(), [...others].sort());
  assert.doesNotThrow(() => removePartialDownloadFiles());
  assert.doesNotThrow(() => removePartialDownloadFiles([path.join(dir, 'missing-dir', 'a.mp4')]));
});

function executable(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'downroad-deno-'));
  const file = path.join(dir, 'deno');
  fs.writeFileSync(file, '#!/bin/sh\n');
  fs.chmodSync(file, 0o755);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

test('distinguishes 403 access rejection from actual 429 rate limiting', () => {
  const forbidden = diagnoseYtdlpError('ERROR: unable to download video data: HTTP Error 403: Forbidden');
  assert.equal(forbidden.code, 'access_forbidden');
  assert.equal(forbidden.httpStatus, 403);
  assert.doesNotMatch(forbidden.message, /rate.?limit/i);

  const limited = diagnoseYtdlpError('ERROR: HTTP Error 429: Too Many Requests');
  assert.equal(limited.code, 'rate_limited');
  assert.equal(limited.httpStatus, 429);
  assert.match(limited.message, /rate-limiting/i);
});

test('prioritizes actionable runtime and token evidence over a trailing 403', () => {
  const runtime = diagnoseYtdlpError([
    'WARNING: No supported JavaScript runtime could be found.',
    'ERROR: HTTP Error 403: Forbidden',
  ].join('\n'));
  assert.equal(runtime.code, 'js_runtime_missing');

  const token = diagnoseYtdlpError([
    'WARNING: GVS PO Token was not provided.',
    'ERROR: HTTP Error 403: Forbidden',
  ].join('\n'));
  assert.equal(token.code, 'po_token_required');
});

test('identifies TikTok verification challenges without blaming YouTube', () => {
  const diagnosis = diagnoseYtdlpError([
    '[TikTok] Solving JS challenge using native Python implementation',
    '[TikTok] Downloading webpage with challenge cookie',
    'ERROR: [TikTok] 7660967336047807758: Unable to extract universal data for rehydration',
  ].join('\n'));

  assert.equal(diagnosis.code, 'tiktok_challenge');
  assert.match(diagnosis.message, /TikTok blocked/i);
  assert.doesNotMatch(diagnosis.message, /YouTube|player/i);
});

test('recognizes TikTok sigi failures and prioritizes a terminal 403', () => {
  const sigi = diagnoseYtdlpError('ERROR: [TikTok] 123: Unable to extract sigi state');
  assert.equal(sigi.code, 'tiktok_challenge');
  assert.doesNotMatch(sigi.message, /YouTube/i);

  const forbidden = diagnoseYtdlpError([
    'WARNING: [TikTok] 123: Unable to extract sigi state',
    'ERROR: HTTP Error 403: Forbidden',
  ].join('\n'));
  assert.equal(forbidden.code, 'access_forbidden');
  assert.equal(forbidden.httpStatus, 403);
});

test('does not treat an unrelated bare Forbidden string as platform rate limiting', () => {
  const result = diagnoseYtdlpError('ERROR: Permission denied: Forbidden to write file');
  assert.equal(result.code, 'upstream_error');
  assert.doesNotMatch(result.message, /rate.?limit/i);
});

test('injects the bundled Deno runtime only into YouTube operations', (t) => {
  const deno = executable(t);
  assert.deepEqual(youtubeRuntimeArgs('youtube', deno), ['--js-runtimes', `deno:${deno}`]);
  assert.deepEqual(youtubeRuntimeArgs('instagram', deno), []);

  const infoArgs = buildInfoArgs({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    platform: 'youtube',
    ffmpegPath: '/tmp/ffmpeg',
    denoPath: deno,
  });
  assert.ok(infoArgs.includes(`deno:${deno}`));
  assert.equal(infoArgs.includes('--no-warnings'), false);
});

test('keeps YouTube client selection under yt-dlp control', (t) => {
  const deno = executable(t);
  const args = buildDownloadArgs({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    quality: '1080',
    outputPath: '/tmp',
    title: 'Video',
    ffmpegDir: '/tmp',
    platform: 'youtube',
    denoPath: deno,
  });

  assert.ok(args.includes(`deno:${deno}`));
  assert.equal(args.includes('--no-warnings'), false);
  assert.equal(args.some(arg => /player[_-]client/.test(arg)), false);
  assert.equal(args.some(arg => /android_vr|web_embedded/.test(arg)), false);
});

test('adds automatic recovery arguments only to YouTube operations', (t) => {
  const deno = executable(t);
  const recoveryArgs = [
    '--plugin-dirs', '/tmp/plugins',
    '--extractor-args', 'youtube:player_client=mweb',
  ];

  const youtubeArgs = buildInfoArgs({
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    platform: 'youtube',
    ffmpegPath: '/tmp/ffmpeg',
    denoPath: deno,
    recoveryArgs,
  });
  const instagramArgs = buildInfoArgs({
    url: 'https://www.instagram.com/reel/example/',
    platform: 'instagram',
    ffmpegPath: '/tmp/ffmpeg',
    denoPath: deno,
    recoveryArgs,
  });

  assert.ok(youtubeArgs.includes('/tmp/plugins'));
  assert.ok(youtubeArgs.includes('youtube:player_client=mweb'));
  assert.equal(instagramArgs.includes('/tmp/plugins'), false);
});

test('sends a cleaned X post to yt-dlp and keeps clip points on YouTube', (t) => {
  const deno = executable(t);
  const rawUrl = 'https://x.com/junglerockres/status/2124952586700591526/video/1?a=dOSEUEp09_ZYR7JRPjs&s=46';
  const cleanUrl = 'https://x.com/junglerockres/status/2124952586700591526/video/1';

  const infoArgs = buildInfoArgs({
    url: rawUrl,
    platform: 'x',
    ffmpegPath: '/tmp/ffmpeg',
    denoPath: deno,
    recoveryArgs: ['--extractor-args', 'youtube:player_client=mweb'],
  });
  assert.equal(infoArgs.at(-1), cleanUrl);
  assert.ok(infoArgs.includes('--playlist-items'));
  assert.equal(infoArgs.includes(`deno:${deno}`), false);
  assert.equal(infoArgs.includes('youtube:player_client=mweb'), false);

  const downloadArgs = buildDownloadArgs({
    url: rawUrl,
    quality: '1080',
    startTime: '00:00:01',
    endTime: '00:00:05',
    outputPath: '/tmp',
    title: 'Jungle Rock',
    ffmpegDir: '/tmp',
    platform: 'x',
    denoPath: deno,
  });
  assert.equal(downloadArgs.at(-1), cleanUrl);
  assert.ok(downloadArgs.includes('--playlist-items'));
  assert.equal(downloadArgs.includes('--download-sections'), false);
  assert.equal(downloadArgs.includes(`deno:${deno}`), false);
});

test('explains X posts that are locked or have no video', () => {
  const locked = diagnoseYtdlpError('ERROR: [twitter] 1: NSFW tweet requires authentication. Use --cookies');
  assert.equal(locked.code, 'x_login_required');
  assert.match(locked.message, /public videos/i);
  assert.doesNotMatch(locked.message, /cookie/i);

  const photo = diagnoseYtdlpError('ERROR: [twitter] 1: Media #1 is not a video');
  assert.equal(photo.code, 'x_no_video');
  assert.match(photo.message, /No video on this X post/);

  const blocked = diagnoseYtdlpError('ERROR: [twitter] 1: Could not retrieve guest token');
  assert.equal(blocked.code, 'x_request_blocked');
  assert.doesNotMatch(blocked.message, /YouTube/i);
});

test('does not download a Reel cover when the file URL is a photo', () => {
  const coverOnly = {
    url: 'https://cdninstagram.com/reel-cover.jpg',
    thumbnail: 'https://cdninstagram.com/reel-cover.jpg',
    duration: 5,
    ext: 'jpg',
  };
  assert.equal(chooseInstagramVideoUrl(coverOnly), '');
  assert.equal(chooseInstagramFileUrl(coverOnly), 'https://cdninstagram.com/reel-cover.jpg');

  const withVideo = {
    ...coverOnly,
    formats: [
      { url: 'https://cdninstagram.com/reel-cover.jpg', ext: 'jpg', vcodec: 'none' },
      { url: 'https://cdninstagram.com/reel-video.mp4', ext: 'mp4', vcodec: 'avc1' },
    ],
  };
  assert.equal(chooseInstagramFileUrl(withVideo), 'https://cdninstagram.com/reel-video.mp4');
});

test('reports a final playback rejection without asking for cookies', () => {
  const diagnosis = diagnoseYtdlpError('Sign in to confirm you’re not a bot');
  assert.match(contextualizeDiagnosis(diagnosis).message, /automatic recovery/i);
  assert.doesNotMatch(contextualizeDiagnosis(diagnosis).message, /cookie|connect/i);
});

test('names qualities the way YouTube does, whichever way up the video is', () => {
  const labels = (sizes) => extractAvailableQualities(sizes.map(([width, height]) => ({ width, height, vcodec: 'avc1' })))
    .map(quality => `${quality.label}:${quality.height}`);
  assert.deepEqual(labels([[1080, 1920], [720, 1280], [480, 854], [360, 640]]), ['1080p:1080', '720p:720', '480p:480', '360p:360']);
  assert.deepEqual(labels([[3840, 1600], [1920, 800], [1280, 534]]), ['4K:2160', '1080p:1080', '720p:720']);
  assert.deepEqual(labels([[1440, 1080], [320, 240]]), ['1080p:1080', '240p:240']);
});

test('spots a session that YouTube limited to its old 360p file', () => {
  const legacy = { format_id: '18', height: 360, vcodec: 'avc1' };
  const audio = { format_id: '140', vcodec: 'none' };
  assert.equal(hasOnlyLegacyFormat([legacy, audio]), true);
  assert.equal(hasOnlyLegacyFormat([legacy, { format_id: '134', height: 360, vcodec: 'avc1' }]), false);
  assert.equal(hasOnlyLegacyFormat([audio]), false);
});

test('only the last attempt may download the old 360p file', () => {
  const base = { url: 'https://youtu.be/a', outputPath: '/tmp', ffmpegDir: '/bin', platform: 'youtube', denoPath: '/missing' };
  const selector = (options) => { const args = buildDownloadArgs({ ...base, ...options }); return args[args.indexOf('-f') + 1]; };
  for (const quality of ['best', '1080', 'audio']) {
    assert.match(selector({ quality }), /best\[format_id!=18\]$/);
    assert.match(selector({ quality, allowLegacyFormat: true }), /\/best$/);
  }
  assert.match(selector({ quality: '1080' }), /\[aspect_ratio<1\]\[width<=1080\]\[height<=1920\]/);
});

test('recognises rejections that a retry can get past', () => {
  assert.equal(diagnoseYtdlpError('ERROR: [youtube] a: The page needs to be reloaded.').code, 'session_rejected');
  assert.equal(diagnoseYtdlpError('ERROR: [youtube] a: Requested format is not available. Use --list-formats').code, 'format_unavailable');
  assert.equal(diagnoseYtdlpError('ERROR: [youtube] a: Please sign in. Use --cookies').code, 'login_required');
});

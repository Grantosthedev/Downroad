const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyError,
  classifyReasonCode,
  configureSentryReporting,
  fingerprintFor,
  reportError,
  scrubSentryEvent,
  scrubString,
} = require('../src/sentry-report');

test('classifies expected user and platform failures without reporting noise', () => {
  assert.equal(classifyError(new Error('This video is private.')), 'expected');
  assert.equal(classifyError('Network error. Check your connection.'), 'expected');
  assert.equal(classifyError('HTTP Error 429: Too Many Requests'), 'expected');
  assert.equal(classifyError('HTTP Error 403: Forbidden'), 'platform');
  assert.equal(classifyError('The platform rejected this video stream.'), 'platform');
  assert.equal(classifyError('nsig extraction failed because yt-dlp is outdated'), 'platform');
  assert.equal(classifyError(new TypeError('Cannot read properties of undefined')), 'bug');
});

test('classifies structured engine reasons without relying on user copy', () => {
  assert.equal(classifyReasonCode('login_required', new Error('Verified session required')), 'expected');
  assert.equal(classifyReasonCode('access_forbidden', new Error('Rejected')), 'platform');
  assert.equal(classifyReasonCode('unknown_engine_error', new Error('Odd failure')), 'bug');
});

test('groups platform regressions by platform and phase', () => {
  assert.deepEqual(
    fingerprintFor('platform', { platform: 'YouTube', phase: 'fetch-info' }),
    ['downroad-platform', 'youtube', 'fetch-info'],
  );
  assert.equal(fingerprintFor('bug', { platform: 'youtube', phase: 'download' }), undefined);
});

test('scrubs URLs, account names, and sensitive context fields', () => {
  const event = scrubSentryEvent({
    message: 'Failed at https://youtube.com/watch?v=secret for /Users/grant/Downloads/video.mp4',
    user: { email: 'person@example.com' },
    request: {
      url: 'https://youtube.com/watch?v=secret',
      headers: { authorization: 'secret' },
      data: 'clipboard payload',
    },
    extra: {
      filePath: '/Users/grant/Downloads/video.mp4',
      project: 'Client Name',
      stderr: 'See https://example.com/private and /Users/grant/tmp/log',
    },
    exception: {
      values: [{
        stacktrace: {
          frames: [{ filename: 'file:///Users/grant/app/src/main.js' }],
        },
      }],
    },
  });

  assert.equal(event.user, undefined);
  assert.equal(event.request.url, '[Filtered]');
  assert.equal(event.request.headers, undefined);
  assert.equal(event.extra.filePath, '[Filtered]');
  assert.equal(event.extra.project, '[Filtered]');
  assert.doesNotMatch(event.message, /youtube\.com|\/Users\/grant/);
  assert.doesNotMatch(event.extra.stderr, /example\.com|\/Users\/grant/);
  assert.match(event.exception.values[0].stacktrace.frames[0].filename, /Users\/\[Filtered\]/);
});

test('reports only actionable errors with safe tags and context', () => {
  const captured = [];
  const scopeState = { tags: {}, contexts: {} };
  const fakeSentry = {
    withScope(callback) {
      const scope = {
        setLevel: level => { scopeState.level = level; },
        setTag: (key, value) => { scopeState.tags[key] = value; },
        setFingerprint: value => { scopeState.fingerprint = value; },
        setContext: (key, value) => { scopeState.contexts[key] = value; },
      };
      return callback(scope);
    },
    captureException(error) {
      captured.push(error);
      return 'event-id';
    },
  };

  configureSentryReporting(fakeSentry);
  assert.equal(reportError(new Error('This video is private.'), { phase: 'fetch-info' }), null);
  assert.equal(reportError(new Error('Verified session required'), {
    phase: 'fetch-info',
    reasonCode: 'login_required',
  }), null);
  assert.equal(captured.length, 0);

  const eventId = reportError(new TypeError('Unexpected parser failure'), {
    phase: 'parse-info',
    platform: 'youtube',
    reasonCode: 'access_forbidden',
    httpStatus: 403,
    architecture: 'arm64',
    details: { url: 'https://example.com/private', filePath: '/Users/grant/file' },
  });

  assert.equal(eventId, 'event-id');
  assert.equal(captured.length, 1);
  assert.equal(scopeState.tags.error_class, 'platform');
  assert.equal(scopeState.level, 'warning');
  assert.equal(scopeState.tags.phase, 'parse-info');
  assert.equal(scopeState.tags.reason_code, 'access_forbidden');
  assert.equal(scopeState.tags.http_status, '403');
  assert.equal(scopeState.tags.architecture, 'arm64');
  assert.equal(scopeState.contexts.failure.url, '[Filtered]');
  assert.equal(scopeState.contexts.failure.filePath, '[Filtered]');
});

test('scrubString keeps useful text while removing private locations', () => {
  const result = scrubString('open file:///Users/grant/a.txt from https://example.com/x');
  assert.match(result, /open \[Filtered file URL\] from \[Filtered URL\]/);
});

test('folder and file names do not change how a failure is classified', () => {
  const failure = (folder) => `Unable to rename file: [Errno 2] No such file or directory: '${folder}/a.mp4.part' -> '${folder}/a.mp4'`;
  assert.equal(classifyError(failure('/Users/grant/Private Sessions')), 'bug');
  assert.equal(classifyError(failure('/Volumes/Drive/Deleted Scenes')), 'bug');
  assert.equal(classifyError(`Could not open /Users/grant/Removed Clips/a.mp4`), 'bug');
  assert.equal(classifyError(`This video is private: '/Users/grant/a.mp4'`), 'expected');
});

test('scrubString removes whole paths, titles, and media IDs from yt-dlp output', () => {
  const destination = scrubString('[yt-dlp] [download] Destination: /Volumes/XG24 1/Client Job/Some Title.f137.mp4');
  assert.equal(destination, '[yt-dlp] [download] Destination: [Filtered path]');

  const merge = scrubString('[Merger] Merging formats into "/Users/grant/YT Clips/Some Title.mp4"');
  assert.equal(merge, '[Merger] Merging formats into "[Filtered path]"');

  const rename = scrubString("Unable to rename file: '/Users/grant/Some Title.part' -> '/Users/grant/Some Title'");
  assert.equal(rename, "Unable to rename file: '[Filtered path]' -> '[Filtered path]'");

  assert.equal(scrubString('[youtube] MAbvgA76tS0: Downloading webpage'), '[youtube] [Filtered ID]: Downloading webpage');
  assert.equal(scrubString('[info] VUFcUVkv11E: Downloading 1 format(s): 135+140'), '[info] [Filtered ID]: Downloading 1 format(s): 135+140');
  assert.equal(scrubString('[youtube] [jsc:deno] Solving JS challenges using deno'), '[youtube] [jsc:deno] Solving JS challenges using deno');
  assert.equal(scrubString('[download]  42.6% of  463.21MiB at   10.00MiB/s ETA 00:26'), '[download]  42.6% of  463.21MiB at   10.00MiB/s ETA 00:26');
});

test('scrubSentryEvent removes paths and titles from click breadcrumbs', () => {
  const event = scrubSentryEvent({
    breadcrumbs: [
      { category: 'ui.click', message: 'div#pathDisplay.path-display[title="/Volumes/XG24 1/Client Job/2021"]' },
      { category: 'ui.click', message: 'span.queue-item__title[title="A Video Title..."' },
      { category: 'console', data: { arguments: ['[yt-dlp]', '[download] Destination: /Volumes/XG24 1/Client Job/a.mp4'] } },
    ],
  });
  const serialized = JSON.stringify(event);
  assert.doesNotMatch(serialized, /XG24|Client Job|A Video Title/);
  assert.equal(event.breadcrumbs[0].message, 'div#pathDisplay.path-display[title="[Filtered]"]');
  assert.equal(event.breadcrumbs[1].message, 'span.queue-item__title[title="[Filtered]"]');
});

test('stack frame filenames keep the app path but not the volume name', () => {
  const event = scrubSentryEvent({
    exception: { values: [{ stacktrace: { frames: [{ filename: '/Volumes/My Drive/Downroad.app/src/main.js' }] } }] },
  });
  assert.equal(event.exception.values[0].stacktrace.frames[0].filename, '/Volumes/[Filtered]/Downroad.app/src/main.js');
});

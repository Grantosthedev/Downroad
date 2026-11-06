const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'downroad-exit-'));
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') {
    return { app: { getPath: () => userData, isPackaged: false } };
  }
  return realLoad.call(this, request, ...rest);
};

const { startDownload } = require('../src/ytdlp');
const { configureSentryReporting } = require('../src/sentry-report');

const reports = [];
configureSentryReporting({
  withScope: (callback) => callback({ setLevel() {}, setTag() {}, setFingerprint() {}, setContext() {} }),
  captureException: (error) => { reports.push(error.message); return 'event-id'; },
});

function installFakeYtdlp(body) {
  const bin = path.join(userData, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, 'yt-dlp_macos');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function runDownload() {
  let settle;
  const finished = new Promise((resolve) => { settle = resolve; });
  const proc = startDownload(
    { url: 'https://youtu.be/a', quality: 'best', outputPath: userData, title: 'clip', platform: 'youtube' },
    () => {},
    () => settle({ completed: true }),
    (message, diagnosis, failure) => settle({ message, diagnosis, failure }),
  );
  return { proc, finished };
}

const noLogs = (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
};

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));
test.beforeEach(() => { reports.length = 0; });

test('a download stopped by Downroad is not reported and still lists its files', async (t) => {
  noLogs(t);
  installFakeYtdlp('echo "[download] Destination: /tmp/clip.f137.mp4"\nexec sleep 30');
  const { proc, finished } = runDownload();
  await new Promise((resolve) => proc.stdout.once('data', resolve));

  proc.kill('SIGTERM');
  const result = await finished;

  assert.equal(proc.signalCode, 'SIGTERM');
  assert.deepEqual(reports, []);
  assert.deepEqual(result.failure.destinations, ['/tmp/clip.f137.mp4']);
});

test('a download killed from outside the app is still reported', async (t) => {
  noLogs(t);
  installFakeYtdlp('echo started\nexec sleep 30');
  const { proc, finished } = runDownload();
  await new Promise((resolve) => proc.stdout.once('data', resolve));

  process.kill(proc.pid, 'SIGKILL');
  await finished;

  assert.equal(proc.killed, false);
  assert.equal(reports.length, 1);
});

test('a failing download is still reported', async (t) => {
  noLogs(t);
  installFakeYtdlp('echo "something odd happened" >&2\nexit 1');
  const { finished } = runDownload();

  const result = await finished;

  assert.equal(result.diagnosis.code, 'unknown_engine_error');
  assert.equal(reports.length, 1);
});

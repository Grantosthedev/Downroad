const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createYoutubeRetry,
  isYoutubeRecoveryError,
  providerArgs,
} = require('../src/youtube-recovery');

test('retries only YouTube playback rejection failures', () => {
  for (const code of ['access_forbidden', 'login_required', 'po_token_required', 'sabr_only']) {
    assert.equal(isYoutubeRecoveryError({ code }), true);
  }
  for (const code of ['age_restricted', 'private_content', 'rate_limited', 'network_error']) {
    assert.equal(isYoutubeRecoveryError({ code }), false);
  }
});

const clientsOf = (attempt) => attempt.recoveryArgs.find(arg => arg.startsWith('youtube:player_client='));

test('recovery never relies on mweb alone, which YouTube limits to 360p', async () => {
  const next = createYoutubeRetry({ startProvider: async () => ['--pot'] });
  const first = await next({ code: 'access_forbidden' });
  assert.equal(clientsOf(first), 'youtube:player_client=tv_simply,web_embedded');
  assert.ok(first.recoveryArgs.includes('--pot'));
  assert.notEqual(first.allowLegacyFormat, true);

  const last = await next({ code: 'unavailable' });
  assert.equal(last.allowLegacyFormat, true);
  assert.notEqual(clientsOf(last), 'youtube:player_client=mweb');
  assert.equal(await next({ code: 'access_forbidden' }), null);
});

test('recovery tries the normal request again after an engine update', async () => {
  const next = createYoutubeRetry({ refreshEngine: async () => true, startProvider: async () => [] });
  assert.equal(clientsOf(await next({ code: 'format_unavailable' })), undefined);
  assert.ok(clientsOf(await next({ code: 'format_unavailable' })));
});

test('recovery survives a failed engine check and a provider that will not start', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fail = async () => { throw new Error('nope'); };
  const next = createYoutubeRetry({ refreshEngine: fail, startProvider: fail });
  assert.ok(clientsOf(await next({ code: 'session_rejected' })));
});

test('videos that are really gone are not retried', async () => {
  const next = createYoutubeRetry({ startProvider: async () => [] });
  assert.equal(await next({ code: 'unavailable' }), null);
  assert.equal(await next({ code: 'private_content' }), null);
});

test('builds an isolated provider configuration', () => {
  const args = providerArgs('http://127.0.0.1:45678');
  assert.ok(args.includes('--plugin-dirs'));
  assert.ok(args.includes('youtubepot-bgutilhttp:base_url=http://127.0.0.1:45678'));
  assert.equal(args.some(value => /cookie/i.test(value)), false);
});

// Runs the desktop interface in a phone browser: the same renderer.js talks to this instead of Electron.
(() => {
  document.documentElement.classList.add('phone-web');
  // The login sheet appears before renderer.js applies the theme.
  (() => {
    let theme = 'auto';
    try { theme = JSON.parse(localStorage.getItem('downroad.settings'))?.theme || 'auto'; } catch { /* use auto */ }
    const light = theme === 'light' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: light)').matches);
    document.documentElement.classList.toggle('light-mode', light);
  })();

  const SHARE_LIMIT_BYTES = 256 * 1024 * 1024;
  const POLL_MS = 900;
  const MAX_POLL_FAILURES = 40;
  const HISTORY_KEY = 'downroad.history';
  const SETTINGS_KEY = 'downroad.settings';
  const MAX_HISTORY = 100;
  const PENDING_KEY = 'downroad.pending';
  const CODE_KEY = 'downroad.code';
  const LATER_KEY = 'downroad.later';
  const MAX_LATER = 30;
  const OFFLINE_RETRY_MS = 8000;
  const CONNECTING_NOTE_MS = 900;
  const BLOB_BYTES = 16 * 1024 * 1024;
  const PENDING_MAX_MS = 3 * 60 * 60 * 1000;
  const POLL_TIMEOUT_MS = 15000;
  const STALL_MS = 20000;
  const MAX_STALLS = 8;
  const BUSY_RETRY_MS = 3000;
  const MAX_BUSY_RETRIES = 100;

  // iPads say they are Macs, but no Mac has a touch screen.
  const isIOS = !/Android/.test(navigator.userAgent) && (/iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

  const deviceName = /Android/.test(navigator.userAgent) ? 'Android'
    : /iPhone|iPod/.test(navigator.userAgent) ? 'iPhone'
      : isIOS ? 'iPad' : 'Phone';

  // AbortSignal.timeout is missing before iOS 16.
  function timeoutSignal(ms) {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), ms);
    return abort.signal;
  }

  const translate = (text) => (typeof t === 'function' ? t(text) : text);
  const friendlyCodes = {
    not_logged_in: 'That invite\'s been removed. Ask for a new one.',
    blocked: 'This network\'s blocking the Mac. Try different Wi-Fi.',
    friend_limit: 'Two at a time, fam. Wait for one to finish.',
    mac_busy: 'The Mac\'s busy with other downloads. Try again in a minute.',
    mac_disk_full: 'The Mac\'s disk is nearly full. Tell whoever owns it.',
    too_many_requests: 'Easy, fam. Too many lookups. Wait a minute.',
    not_found: 'That file\'s gone. Downloads only stay on the Mac for 30 minutes.',
    unreachable: 'Can\'t reach the Mac. It\'s probably asleep or offline.',
  };

  function apiError(body, status) {
    const error = new Error(friendlyCodes[body?.code] ? translate(friendlyCodes[body.code]) : (body?.error || translate(friendlyCodes.unreachable)));
    error.code = body?.code;
    error.status = status;
    return error;
  }

  /* ---------- Storage on this phone ---------- */

  function readJson(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage full or disabled: keep working without saving */ }
  }

  /* ---------- Links saved while the Mac is off ---------- */

  const readLater = () => readJson(LATER_KEY, []);

  function firstLink(text) {
    // Share sheets often copy a caption along with the link.
    return /https?:\/\/\S+/.exec(text)?.[0] || String(text).trim();
  }

  // Returns what to tell the person.
  function saveForLater(text) {
    const url = firstLink(text);
    if (!url || !detectPlatform(url)) return 'That\'s not a link Downroad can download.';
    const links = readLater();
    if (links.includes(url)) return 'Already saved.';
    if (links.length >= MAX_LATER) return 'That\'s plenty saved. Let the Mac catch up first.';
    writeJson(LATER_KEY, [...links, url]);
    return 'Saved. Open this page when the Mac\'s on and it\'ll download.';
  }

  const dropLater = (url) => writeJson(LATER_KEY, readLater().filter(link => link !== url));

  /* ---------- The direct link to the Mac that made the invite ---------- */

  let code = '';
  let link = null;

  function useCode(next) {
    link?.close();
    code = next;
    link = code ? window.createDownroadLink(code) : null;
    try {
      if (code) localStorage.setItem(CODE_KEY, code);
      else localStorage.removeItem(CODE_KEY);
    } catch { /* private browsing: the invite link still works while the page is open */ }
  }

  function linkFetch(pathname, { headers = {}, ...options } = {}) {
    if (!link) return Promise.reject(apiError({ code: 'not_logged_in' }, 401));
    return link.fetch(pathname, { ...options, headers: { ...headers, Authorization: `Bearer ${code}` } });
  }

  async function rawRequest(pathname, { method = 'GET', body, timeoutMs } = {}) {
    let res;
    let data;
    try {
      res = await linkFetch(pathname, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: timeoutMs ? timeoutSignal(timeoutMs) : undefined,
      });
      data = await res.json();
    } catch (error) {
      if (error.status) throw error;
      throw apiError({ code: error.code === 'blocked' ? 'blocked' : 'unreachable' });
    }
    if (!res.ok) throw apiError(data, res.status);
    return data;
  }

  /* ---------- Start screen: everything waits here until the phone has reached the Mac ---------- */

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  function startScreen() {
    const overlay = element('div', 'phone-sheet-overlay phone-sheet-overlay--start');
    const sheet = element('form', 'phone-sheet');
    const logo = element('img', 'phone-sheet__logo');
    logo.src = 'logo-text.svg';
    logo.alt = 'Downroad';
    const text = element('p', 'phone-sheet__text phone-sheet__text--center');
    const input = element('input', 'phone-sheet__input');
    input.setAttribute('aria-label', 'Invite link');
    input.autocomplete = 'off';
    input.autocapitalize = 'off';
    input.spellcheck = false;
    input.inputMode = 'url';
    input.placeholder = 'https://';
    const button = element('button', 'phone-sheet__primary');
    button.type = 'submit';
    const retry = element('button', 'phone-sheet__secondary');
    retry.type = 'button';
    const saved = element('ul', 'phone-sheet__saved');
    retry.hidden = true;
    saved.hidden = true;
    sheet.append(logo, text, saved, input, button, retry);
    overlay.append(sheet);
    document.body.append(overlay);

    // Resolves when the button is tapped, with whatever was typed.
    const ask = (message, label, wantsLink) => new Promise((resolve) => {
      text.textContent = translate(message);
      input.hidden = !wantsLink;
      retry.hidden = true;
      saved.hidden = true;
      button.hidden = false;
      button.textContent = translate(label);
      sheet.onsubmit = (event) => {
        event.preventDefault();
        resolve(input.value);
      };
    });
    const wait = () => {
      text.textContent = translate('Connecting to the Mac...');
      input.hidden = true;
      button.hidden = true;
      retry.hidden = true;
      saved.hidden = true;
    };
    // The Mac is off. Keeps links for later, and resolves when Try Again is tapped.
    const offline = () => new Promise((resolve) => {
      const showSaved = () => {
        saved.textContent = '';
        for (const url of readLater()) {
          const row = element('li', 'phone-sheet__saved-link');
          const remove = element('button', 'phone-sheet__remove');
          remove.type = 'button';
          remove.setAttribute('aria-label', 'Remove saved link');
          remove.innerHTML = icon('cancel-01', 'ui-icon');
          remove.addEventListener('click', () => { dropLater(url); showSaved(); });
          row.append(element('span', '', midTruncate(url.replace(/^https?:\/\/(?:www\.)?/, ''), 34)), remove);
          saved.append(row);
        }
        saved.hidden = !readLater().length;
      };
      text.textContent = translate('Can\'t reach the Mac. Save links here and they\'ll download when it\'s back.');
      input.hidden = false;
      input.value = '';
      button.hidden = false;
      button.textContent = translate('Save for Later');
      retry.hidden = false;
      retry.textContent = translate('Try Again');
      retry.onclick = resolve;
      showSaved();
      sheet.onsubmit = async (event) => {
        event.preventDefault();
        let link = input.value;
        if (!link) link = await navigator.clipboard?.readText?.().catch(() => '') || '';
        text.textContent = translate(saveForLater(link));
        input.value = '';
        showSaved();
      };
    });
    return { ask, wait, offline, close: () => overlay.remove() };
  }

  function codeFrom(text) {
    return /[#&]code=([\w-]+)/.exec(text)?.[1] || '';
  }

  const hello = () => rawRequest('/api/hello', { method: 'POST', body: { device: deviceName } });

  // Keeps looking for the Mac behind the offline screen. False means Try Again was tapped.
  async function macIsBack(screen) {
    let tapped = false;
    const tap = screen.offline().then(() => { tapped = true; return false; });
    const search = (async () => {
      while (!tapped) {
        await new Promise(resolve => setTimeout(resolve, OFFLINE_RETRY_MS));
        if (tapped) break;
        try {
          await hello();
          return true;
        } catch (error) {
          if (error.status === 401) return false;
        }
      }
      return false;
    })();
    return Promise.race([tap, search]);
  }

  async function connectToMac(firstMessage = '') {
    let screen = null;
    const open = () => {
      screen ||= startScreen();
      return screen;
    };
    let message = firstMessage;
    for (;;) {
      while (!code) {
        useCode(codeFrom(await open().ask(message || 'Paste your invite link', 'Connect', true)));
        message = code ? '' : 'That\'s not an invite link. Copy the whole thing.';
      }
      // A quick connection should not flash a message first.
      const note = setTimeout(() => open().wait(), screen ? 0 : CONNECTING_NOTE_MS);
      try {
        await hello();
        clearTimeout(note);
        screen?.close();
        return;
      } catch (error) {
        clearTimeout(note);
        if (error.status === 401) {
          useCode('');
          message = friendlyCodes.not_logged_in;
        } else if (error.code === 'blocked') {
          await open().ask(friendlyCodes.blocked, 'Try Again', false);
        } else if (await macIsBack(open())) {
          screen.close();
          return;
        }
      }
    }
  }

  function takeInviteCode() {
    const found = codeFrom(window.location.hash);
    // Keep the invite out of browser history and anything copied from the address bar.
    if (found) history.replaceState(null, '', window.location.pathname);
    return found;
  }

  // An invite opened in a tab already on this page only changes the #fragment, so nothing reloads.
  window.addEventListener('hashchange', () => {
    const found = takeInviteCode();
    if (!found) return;
    useCode(found);
    window.location.reload();
  });

  function savedCode() {
    try { return localStorage.getItem(CODE_KEY) || ''; } catch { return ''; }
  }

  useCode(takeInviteCode() || savedCode());
  let connected = new Promise((resolve) => {
    // The start screen uses renderer.js for its wording, which loads after this file.
    document.addEventListener('DOMContentLoaded', () => resolve(connectToMac()));
  });

  async function request(pathname, options) {
    await connected;
    try {
      return await rawRequest(pathname, options);
    } catch (error) {
      if (error.status !== 401) throw error;
      if (code) {
        useCode('');
        connected = connectToMac(friendlyCodes.not_logged_in);
      }
      await connected;
      return rawRequest(pathname, options);
    }
  }

  /* ---------- Local data: settings and history live on each phone, not on the Mac ---------- */

  const defaultSettings = {
    downloadPath: 'Photos',
    quality: 'best',
    autoPaste: false,
    showInFinder: false,
    instantDownload: false,
    mode: 'unhinged',
    theme: 'auto',
    activeProject: null,
    projects: [],
    projectHues: {},
    projectSubfolders: {},
  };

  function addHistory(entry) {
    const history = readJson(HISTORY_KEY, []);
    if (entry.jobId && history.some(item => item.jobId === entry.jobId)) return;
    history.unshift({
      id: crypto.randomUUID(),
      videoId: '',
      uploader: '',
      channel: '',
      channelUrl: '',
      uploadDate: '',
      description: '',
      duration: 0,
      viewCount: null,
      likeCount: null,
      categories: [],
      tags: [],
      license: '',
      clipStart: null,
      clipEnd: null,
      filePath: '',
      project: null,
      downloadedAt: new Date().toISOString(),
      ...entry,
    });
    writeJson(HISTORY_KEY, history.slice(0, MAX_HISTORY));
  }

  /* ---------- Pending: iOS drops background pages, so unsaved downloads are picked up again on load ---------- */

  const readPending = () => readJson(PENDING_KEY, []).filter(item => Date.now() - item.startedAt < PENDING_MAX_MS);

  function addPending(item) {
    writeJson(PENDING_KEY, [...readPending(), { ...item, startedAt: Date.now() }]);
  }

  function dropPending(ids) {
    writeJson(PENDING_KEY, readPending().filter(item => !ids.includes(item.id)));
  }

  /* ---------- Save sheet: Safari only opens the share sheet right after a tap ---------- */

  const finished = new Map();
  let sheetOverlay = null;

  function canShareFiles(files) {
    try {
      return Boolean(navigator.share && navigator.canShare?.({ files }));
    } catch {
      return false;
    }
  }

  function downloadLink(entry) {
    const anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(entry.file);
    anchor.download = entry.fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 60000);
  }

  // Only iOS needs the share sheet to reach Photos. Android puts a normal download in the gallery by itself.
  function savesDirectly(entry) {
    return !isIOS || entry.size > SHARE_LIMIT_BYTES;
  }

  // Browsers drop downloads that start in the same instant.
  function downloadLinks(entries) {
    entries.forEach((entry, index) => setTimeout(() => downloadLink(entry), index * 800));
  }

  let sheetEntries = [];
  let sharing = false;

  function closeSaveSheet() {
    sheetOverlay?.remove();
    sheetOverlay = null;
    sheetEntries = [];
  }

  function finishSaving(entries) {
    dropPending(entries.map(entry => entry.id));
    closeSaveSheet();
  }

  function showSaveSheet(entries) {
    closeSaveSheet();
    sheetEntries = entries;
    const direct = entries.filter(savesDirectly);
    const shareable = entries.filter(entry => !savesDirectly(entry));
    const files = shareable.map(entry => entry.file);
    const nativeShare = files.length > 0 && canShareFiles(files);
    const toPhotos = shareable.every(entry => !entry.mimeType.startsWith('audio/'));

    sheetOverlay = element('div', 'phone-sheet-overlay');
    const sheet = element('div', 'phone-sheet');
    const count = entries.length > 1 ? ` (${entries.length})` : '';
    sheet.append(element('p', 'phone-sheet__title', `${translate('Ready. Save it to your phone.')}${count}`));
    if (entries.length === 1 && entries[0].title) {
      sheet.append(element('p', 'phone-sheet__file', midTruncateTitle(entries[0].title)));
    }
    if (isIOS && direct.length) {
      sheet.append(element('p', 'phone-sheet__text', translate('Over 256 MB is too big for Safari to send to Photos. It\'ll land in Files, or pick a lower quality.')));
    } else if (nativeShare && toPhotos) {
      sheet.append(element('p', 'phone-sheet__text', translate('Tap Save Video or Save Image in the next sheet.')));
    }
    const error = element('p', 'phone-sheet__error');

    const primary = element('button', 'phone-sheet__primary');
    primary.type = 'button';
    primary.textContent = translate(!isIOS ? 'Save' : nativeShare && toPhotos ? 'Save to Photos' : 'Save to Files');
    primary.addEventListener('click', async () => {
      error.textContent = '';
      if (!nativeShare) {
        downloadLinks(entries);
        finishSaving(entries);
        return;
      }
      sharing = true;
      try {
        await navigator.share({ files });
        downloadLinks(direct);
        shareable.forEach((entry) => { entry.file = null; });
        finishSaving(entries);
      } catch (err) {
        // Backing out of the share sheet is not an error, and the file is kept for another try.
        if (err?.name !== 'AbortError') error.textContent = err?.message || String(err);
      } finally {
        sharing = false;
      }
    });

    const later = element('button', 'phone-sheet__secondary', translate('Not now'));
    later.type = 'button';
    later.addEventListener('click', () => finishSaving(entries));

    sheet.append(error, primary, later);
    sheetOverlay.append(sheet);
    document.body.append(sheetOverlay);
  }

  function midTruncateTitle(text) {
    return typeof midTruncate === 'function' ? midTruncate(text, 55) : text;
  }

  async function fetchFile(entry, onProgress) {
    if (entry.file) return;
    // Finished pieces become Blobs, which Safari can keep on disk instead of in memory.
    const blobs = [];
    let chunks = [];
    let chunkBytes = 0;
    let received = 0;
    let stalls = 0;
    // Locking the phone or changing networks cuts the transfer, so it carries on from the last byte.
    while (received < entry.size) {
      const before = received;
      const abort = new AbortController();
      let stallTimer = null;
      const watch = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => abort.abort(), STALL_MS);
      };
      try {
        watch();
        const res = await linkFetch(`/api/downloads/${entry.id}/file`, {
          headers: received ? { Range: `bytes=${received}-` } : {},
          signal: abort.signal,
        });
        if (!res.ok) {
          const error = apiError(await res.json().catch(() => ({})), res.status);
          error.final = res.status < 500;
          throw error;
        }
        if (received && res.status !== 206) {
          blobs.length = 0;
          chunks = [];
          chunkBytes = 0;
          received = 0;
        }
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          watch();
          chunks.push(value);
          chunkBytes += value.length;
          received += value.length;
          if (chunkBytes >= BLOB_BYTES) {
            blobs.push(new Blob(chunks));
            chunks = [];
            chunkBytes = 0;
          }
          onProgress?.(received / entry.size);
        }
      } catch (error) {
        if (error.final) throw error;
      } finally {
        clearTimeout(stallTimer);
      }
      if (received >= entry.size) break;
      stalls = received > before ? 0 : stalls + 1;
      if (stalls >= MAX_STALLS) throw apiError({ code: 'unreachable' });
      await wait(1000);
    }
    entry.file = new File([...blobs, ...chunks], entry.fileName, { type: entry.mimeType });
  }

  let pendingBatch = [];
  let pendingTimer = null;

  // Downloads that finish close together share one sheet, and a new one never replaces a sheet that is waiting.
  function queueForSaving(entries) {
    pendingBatch.push(...entries);
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(function flush() {
      if (sharing) {
        pendingTimer = setTimeout(flush, 700);
        return;
      }
      const batch = [...new Set([...sheetEntries, ...pendingBatch])];
      pendingBatch = [];
      if (batch.length) showSaveSheet(batch);
    }, 700);
  }

  /* ---------- Keep the screen on while something is downloading: iOS pauses the page when it locks ---------- */

  let busyCount = 0;
  let wakeLock = null;

  async function updateWakeLock() {
    if (busyCount > 0 && !wakeLock && document.visibilityState === 'visible') {
      try {
        const lock = await navigator.wakeLock?.request('screen');
        if (!lock) return;
        wakeLock = lock;
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      } catch { return; /* Low Power Mode refuses, which only means the screen may lock. */ }
    }
    if (busyCount === 0 && wakeLock) wakeLock.release().catch(() => {});
  }

  async function whileBusy(work) {
    busyCount += 1;
    updateWakeLock();
    try {
      return await work();
    } finally {
      busyCount -= 1;
      updateWakeLock();
    }
  }

  /* ---------- Download tracking ---------- */

  const listeners = {
    progress: new Set(),
    complete: new Set(),
    error: new Set(),
    cancelled: new Set(),
    focus: new Set(),
  };
  const emit = (name, data) => listeners[name].forEach(callback => callback(data));
  const subscribe = (name) => (callback) => {
    listeners[name].add(callback);
    return () => listeners[name].delete(callback);
  };
  const noopSubscribe = () => () => {};

  const cancelledJobs = new Set();
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  async function waitForJob(id, onUpdate) {
    let failures = 0;
    for (;;) {
      if (cancelledJobs.has(id)) return { status: 'cancelled' };
      let job;
      try {
        job = await request(`/api/downloads/${id}`, { timeoutMs: POLL_TIMEOUT_MS });
        failures = 0;
      } catch (error) {
        // A locked phone or a network change drops requests, so keep trying for a while.
        if (error.status === 404) return { status: 'error', error: translate('That file\'s gone. Downloads only stay on the Mac for 30 minutes.') };
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) return { status: 'error', error: error.message, keepPending: true };
        await wait(POLL_MS * 2);
        continue;
      }
      if (job.status !== 'downloading') return job;
      onUpdate?.(job);
      await wait(POLL_MS);
    }
  }

  function pathForEntry(entry) {
    return `/${entry.id}/${entry.fileName}`;
  }

  async function finishVideoDownload(id, meta) {
    const job = await waitForJob(id, (update) => {
      emit('progress', {
        id,
        percent: update.percent,
        speed: update.speed,
        eta: update.eta,
        status: update.statusKey || undefined,
        title: update.title || undefined,
      });
    });
    if (job.status !== 'complete' && !job.keepPending) dropPending([id]);
    if (job.status === 'cancelled') {
      emit('cancelled', { id });
      return;
    }
    if (job.status !== 'complete') {
      emit('error', { id, error: job.error || translate(friendlyCodes.unreachable) });
      return;
    }
    const entry = { ...job, title: meta.title || job.title };
    finished.set(pathForEntry(entry), entry);
    const sending = (fraction) => emit('progress', {
      id, percent: 99.5, speed: '', eta: '', status: 'sending_to_phone', convertPercent: Math.floor(fraction * 100),
    });
    try {
      sending(0);
      await fetchFile(entry, sending);
    } catch (error) {
      if (cancelledJobs.has(id)) return;
      if (error.final) dropPending([id]);
      emit('error', { id, error: error.message });
      return;
    }
    if (cancelledJobs.has(id)) return;
    addHistory({
      jobId: id,
      title: entry.title || entry.fileName,
      thumbnail: meta.thumbnail || '',
      duration: meta.duration || 0,
      quality: meta.quality || 'best',
      fileSize: entry.size,
      format: entry.fileName.split('.').pop(),
      webpageUrl: meta.url,
      platform: meta.platform || '',
      mediaType: entry.mimeType.startsWith('audio/') ? 'audio' : 'video',
    });
    emit('complete', { id, filePath: pathForEntry(entry) });
    queueForSaving([entry]);
  }

  const carousels = new Map();

  async function finishMediaDownload(id, options) {
    const job = await waitForJob(id);
    if (job.status !== 'complete') {
      if (!job.keepPending) dropPending([id]);
      throw new Error(job.error || translate(friendlyCodes.unreachable));
    }
    const entry = { ...job, title: options.title };
    await fetchFile(entry);
    finished.set(pathForEntry(entry), entry);
    if (!options.carouselGroupId || !readJson(HISTORY_KEY, []).some(item => item.carouselGroupId === options.carouselGroupId)) {
      addHistory({
        jobId: id,
        title: options.title || options.filename || entry.fileName,
        thumbnail: options.thumbnail || '',
        quality: 'best',
        fileSize: entry.size,
        format: entry.fileName.split('.').pop(),
        webpageUrl: options.webpageUrl || '',
        platform: 'instagram',
        mediaType: options.mediaType || 'image',
        carouselGroupId: options.carouselGroupId,
      });
    }
    return entry;
  }

  // Carousel photos take a download slot each, so they wait for one instead of failing.
  async function startMediaJob(options) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request('/api/downloads', {
          method: 'POST',
          body: { kind: 'media', url: options.url, filename: options.filename, mediaType: options.mediaType },
        });
      } catch (error) {
        const busy = error.code === 'friend_limit' || error.code === 'mac_busy';
        if (!busy || attempt >= MAX_BUSY_RETRIES) throw error;
        await wait(BUSY_RETRY_MS);
      }
    }
  }

  async function resumePending() {
    await connected;
    const media = [];
    for (const item of readPending()) {
      let job;
      try {
        job = await request(`/api/downloads/${item.id}`, { timeoutMs: POLL_TIMEOUT_MS });
      } catch (error) {
        if (error.status === 404) dropPending([item.id]);
        continue;
      }
      if (job.status === 'cancelled') {
        dropPending([item.id]);
      } else if (item.kind === 'media') {
        media.push(item);
      } else {
        addDownloadToQueue(item.id, item.meta.title || job.title || 'Video', item.meta.quality || 'best');
        whileBusy(() => finishVideoDownload(item.id, item.meta));
      }
    }
    if (!media.length) return;
    const results = await whileBusy(() => Promise.allSettled(media.map(item => finishMediaDownload(item.id, item.meta))));
    const entries = results.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (entries.length) queueForSaving(entries);
  }

  // A link that can't reach the Mac is kept, so nobody has to find it again.
  async function lookUp(pathname, url) {
    try {
      return await request(pathname, { method: 'POST', body: { url } });
    } catch (error) {
      if (error.code !== 'unreachable') throw error;
      throw new Error(translate(saveForLater(url)));
    }
  }

  async function downloadSaved(url) {
    if (detectPlatform(url) !== 'instagram') {
      const { id } = await window.api.startDownload({ url, quality: settings.quality, startTime: '', endTime: '', title: '' });
      // The queue swaps these names for the real title once yt-dlp knows it.
      const names = { youtube: 'YouTube video', tiktok: 'TikTok video', x: 'X video' };
      addDownloadToQueue(id, names[detectPlatform(url)], settings.quality);
      return;
    }
    const post = await request('/api/media-info', { method: 'POST', body: { url } });
    if (!post?.items?.length) throw new Error('Nothing to download');
    const title = post.caption ? midTruncate(post.caption, 80) : `Instagram post by @${post.owner}`;
    const carouselGroupId = `later_${crypto.randomUUID()}`;
    try {
      for (const [index, item] of post.items.entries()) {
        await window.api.downloadImage({
          url: item.url,
          filename: post.owner ? `${post.owner}_${index + 1}` : `instagram_${index + 1}`,
          title,
          webpageUrl: url,
          mediaType: item.type,
          thumbnail: item.thumbnail || '',
          carouselGroupId,
        });
      }
    } finally {
      window.api.finishCarousel(carouselGroupId);
    }
  }

  async function downloadLater() {
    await connected;
    const links = readLater();
    if (!links.length) return;
    showStatus('info', translate('Downloading what you saved.'));
    for (const url of links) {
      // The Mac runs two at a time for each phone, so videos wait for a slot.
      for (let attempt = 0; ; attempt++) {
        try {
          await downloadSaved(url);
          dropLater(url);
          break;
        } catch (error) {
          const busy = error.code === 'friend_limit' || error.code === 'mac_busy';
          if (busy && attempt < MAX_BUSY_RETRIES) {
            await wait(BUSY_RETRY_MS);
            continue;
          }
          // Still saved if the Mac went away again. Anything else would only fail again.
          if (error.code === 'unreachable') return;
          dropLater(url);
          showStatus('error', `${translate('Couldn\'t download a saved link.')} ${error.message}`);
          break;
        }
      }
    }
  }

  window.addEventListener('load', async () => {
    await resumePending();
    downloadLater();
  });

  /* ---------- The same surface renderer.js uses on desktop ---------- */

  const settings = { ...defaultSettings, ...readJson(SETTINGS_KEY, {}) };
  // Same one-time repair as repairLoweredQuality on the Mac.
  if (!settings.loweredQualityRepaired) {
    const standard = ['best', 'audio', '720', '1080', '1440', '2160'];
    if (!standard.includes(String(settings.quality))) settings.quality = 'best';
    settings.loweredQualityRepaired = true;
    writeJson(SETTINGS_KEY, settings);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const urlInput = document.getElementById('urlInput');
    if (!urlInput) return;
    document.querySelectorAll('.time-input').forEach((input) => { input.inputMode = 'numeric'; });
    const help = document.querySelector('.help-popover__disclaimer');
    if (help) help.textContent = help.textContent.replace('projects keep your downloads organised. ', '');
    urlInput.inputMode = 'url';
    urlInput.autocapitalize = 'off';
    urlInput.setAttribute('autocorrect', 'off');
    urlInput.enterKeyHint = 'go';

    // Safari only shares the clipboard after a tap, so this stands in for the Mac's auto-paste.
    if (!navigator.clipboard?.readText) return;
    const paste = element('button', 'phone-paste', translate('Paste'));
    paste.type = 'button';
    paste.addEventListener('click', async () => {
      let text = '';
      try { text = await navigator.clipboard.readText(); } catch { /* Paste was declined */ }
      const link = firstLink(text);
      if (!link) {
        urlInput.focus();
        return;
      }
      urlInput.value = link;
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    urlInput.after(paste);
  });

  window.addEventListener('focus', () => emit('focus'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    updateWakeLock();
    emit('focus');
  });

  window.api = {
    fetchVideoInfo: (url) => lookUp('/api/info', url),
    fetchMediaInfo: (url) => lookUp('/api/media-info', url),
    fetchCarouselVideos: (url) => request('/api/carousel', { method: 'POST', body: { url } }),
    proxyImage: async (url) => (await request('/api/proxy-image', { method: 'POST', body: { url } }).catch(() => ({}))).dataUri || null,

    startDownload: async (options) => {
      const job = await request('/api/downloads', {
        method: 'POST',
        body: {
          url: options.url,
          quality: options.quality,
          startTime: options.startTime,
          endTime: options.endTime,
          title: options.title,
        },
      });
      const meta = {
        url: options.url,
        title: options.title,
        thumbnail: options.thumbnail,
        duration: options.duration,
        quality: options.quality,
        platform: detectPlatform(options.url) || '',
      };
      addPending({ id: job.id, kind: 'video', meta });
      whileBusy(() => finishVideoDownload(job.id, meta));
      return { id: job.id };
    },

    downloadImage: (options) => whileBusy(async () => {
      const job = await startMediaJob(options);
      addPending({
        id: job.id,
        kind: 'media',
        meta: {
          title: options.title,
          filename: options.filename,
          thumbnail: options.thumbnail,
          webpageUrl: options.webpageUrl,
          mediaType: options.mediaType,
          carouselGroupId: options.carouselGroupId,
        },
      });
      const entry = await finishMediaDownload(job.id, options);
      if (options.carouselGroupId) {
        const group = carousels.get(options.carouselGroupId) || [];
        carousels.set(options.carouselGroupId, group);
        group.push(entry);
        entry.group = group;
      } else {
        queueForSaving([entry]);
      }
      return { filePath: pathForEntry(entry), fileSize: entry.size };
    }),

    // Phone only. The renderer calls this once every photo in a carousel is done, so they save together.
    finishCarousel: (groupId, { cancelled } = {}) => {
      const group = carousels.get(groupId);
      carousels.delete(groupId);
      if (!group) return;
      if (cancelled) dropPending(group.map(entry => entry.id));
      else queueForSaving(group);
    },

    cancelDownload: async (id) => {
      if (!id) return { cancelled: false };
      cancelledJobs.add(id);
      dropPending([id]);
      await request(`/api/downloads/${id}`, { method: 'DELETE' }).catch(() => {});
      return { cancelled: true };
    },

    // The queue's "show file" button becomes "save this again" on a phone.
    revealInFinder: async (filePath) => {
      const entry = finished.get(filePath);
      if (!entry) return { found: false };
      const entries = entry.group || [entry];
      try {
        for (const item of entries) await fetchFile(item);
      } catch (error) {
        showStatus('warning', error.message);
        return { found: true };
      }
      showSaveSheet(entries);
      return { found: true };
    },

    getSettings: async () => { await connected; return { ...settings }; },
    setSetting: async (key, value) => {
      settings[key] = value;
      writeJson(SETTINGS_KEY, settings);
    },
    getAppVersion: async () => '',
    getYtdlpVersion: async () => '',
    updateYtdlp: async () => ({ updated: false }),
    checkYtdlpUpdate: async () => ({ updated: false }),
    checkAppUpdate: async () => ({ status: 'idle' }),
    getAppUpdateStatus: async () => ({ status: 'idle' }),
    installUpdate: async () => ({ success: false }),

    selectFolder: async () => null,
    getClipboard: async () => '',
    cleanupPartialFiles: async () => {},
    showNotification: async () => {},
    openExternal: async (url) => { window.open(url, '_blank', 'noopener'); },
    saveFile: async ({ defaultPath, content }) => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([content]));
      link.download = String(defaultPath || 'downroad.txt').split('/').pop();
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      return { saved: true };
    },

    getProjects: async () => [],
    getActiveProject: async () => null,
    setActiveProject: async () => null,
    createProject: async () => null,
    deleteProject: async () => [],
    setProjectSubfolder: async () => {},

    getHistory: async () => readJson(HISTORY_KEY, []),
    deleteHistoryEntry: async (id) => {
      const next = readJson(HISTORY_KEY, []).filter(entry => entry.id !== id);
      writeJson(HISTORY_KEY, next);
      return next;
    },
    clearHistory: async () => { writeJson(HISTORY_KEY, []); return []; },
    updateHistoryEntryProject: async () => null,

    onDownloadProgress: subscribe('progress'),
    onDownloadComplete: subscribe('complete'),
    onDownloadError: subscribe('error'),
    onDownloadCancelled: subscribe('cancelled'),
    onWindowFocus: subscribe('focus'),
    onYtdlpUpdated: noopSubscribe,
    onBackgroundActivity: noopSubscribe,
    onHistoryEntryUpdated: noopSubscribe,
    onAppUpdateStatus: noopSubscribe,
  };
})();

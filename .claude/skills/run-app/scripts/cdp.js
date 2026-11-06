// Evaluates JavaScript in the running Downroad window and optionally saves a screenshot.
// Usage: node cdp.js "<expression>" [screenshot.png]
const fs = require('fs');

const [expression, screenshotPath] = process.argv.slice(2);
const PORT = 9333;

async function findPage() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
      if (page) return page;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No Downroad window on port ${PORT} after 30s. Start it with: npm start -- -- --remote-debugging-port=${PORT}`);
}

(async () => {
  if (!expression) throw new Error('Usage: node cdp.js "<expression>" [screenshot.png]');
  const page = await findPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.result);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });

  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  console.log(JSON.stringify(result.value, null, 2));

  if (screenshotPath) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
    console.log(`Screenshot: ${screenshotPath}`);
  }
  ws.close();
})().catch((err) => { console.error(err.message); process.exit(1); });

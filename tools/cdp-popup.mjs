// 开发用：通过 CDP 打开扩展的 popup 页面，等异步数据加载完，打印文本并截图。
// 用法: node tools/cdp-popup.mjs <debugPort> <url> <outPng> [waitMs]
import { writeFileSync } from 'node:fs';

const port = process.argv[2] || '9222';
const url = process.argv[3];
const outPng = process.argv[4] || '';
const waitMs = Number(process.argv[5] || 5000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openTarget() {
  // 新版 Chrome/Edge 的 /json/new 只接受 PUT
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!response.ok) throw new Error(`/json/new failed: ${response.status}`);
  return response.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;
    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const messageId = ++id;
            pending.set(messageId, { res, rej });
            socket.send(JSON.stringify({ id: messageId, method, params }));
          });
        },
        close: () => socket.close(),
      });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const { res, rej } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) rej(new Error(JSON.stringify(message.error)));
      else res(message.result);
    });
    socket.addEventListener('error', () => reject(new Error('websocket error')));
  });
}

const target = await openTarget();
const client = await connect(target.webSocketDebuggerUrl);
await client.send('Runtime.enable');
await sleep(waitMs);

const evaluated = await client.send('Runtime.evaluate', {
  expression: 'document.body ? document.body.innerText : "(no body)"',
  returnByValue: true,
});
console.log(evaluated.result.value);

if (outPng) {
  const shot = await client.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(outPng, Buffer.from(shot.data, 'base64'));
  console.log(`[screenshot] ${outPng}`);
}

client.close();
process.exit(0);

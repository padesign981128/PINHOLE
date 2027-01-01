// web/sw.js
let swPort = null;
let currentResolve = null;
let currentChunks = [];
let currentMeta = null;

self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('message', e => {
  if (e.data && e.data.type === 'INIT_PORT') {
    swPort = e.ports[0];
    swPort.onmessage = ev => {
      if (ev.data.type === 'RECV') handleFrame(ev.data.data);
    };
  }
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (!url.pathname.includes('/proxy/')) return;
  e.respondWith(handleRequest(e.request, url));
});

function handleRequest(request, url) {
  return new Promise((resolve, reject) => {
    if (!swPort) { reject(new Error('bridge not ready')); return; }
    currentResolve = resolve;
    currentChunks = [];
    currentMeta = null;

    const header = {
      method: request.method,
      path: '/' + url.pathname.split('/proxy/')[1],
      headers: Object.fromEntries(request.headers.entries()),
    };
    swPort.postMessage({type:'SEND', data: encodeFrame(0x01, header, null)});
  });
}

function handleFrame(buf) {
  const bytes = new Uint8Array(buf);
  const typ = bytes[0];
  let rest = bytes.slice(1);
  let header = null, body = rest;

  if (typ === 0x04 || typ === 0x07) {
    const hl = new DataView(rest.buffer, rest.byteOffset, 4).getUint32(0);
    header = JSON.parse(new TextDecoder().decode(rest.slice(4, 4 + hl)));
    body = rest.slice(4 + hl);
  }

  if (typ === 0x04) {
    currentMeta = header;
  } else if (typ === 0x05) {
    currentChunks.push(body);
  } else if (typ === 0x06) {
    const total = currentChunks.reduce((a, b) => a + b.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of currentChunks) { merged.set(c, off); off += c.length; }

    const headers = new Headers();
    for (const [k, v] of Object.entries(currentMeta.headers || {})) {
      try { headers.set(k, v); } catch (_) { /* skip 非法头 */ }
    }
    currentResolve(new Response(merged, {status: currentMeta.status, headers}));
    currentResolve = null;
  } else if (typ === 0x07) {
    currentResolve(new Response(header.message, {status: 502}));
    currentResolve = null;
  }
}

function encodeFrame(typ, header, body) {
  const hb = header ? new TextEncoder().encode(JSON.stringify(header)) : null;
  const hl = hb ? hb.length : 0;
  const total = 1 + (header ? 4 + hl : 0) + (body ? body.length : 0);
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  view.setUint8(0, typ);
  let off = 1;
  if (header) {
    view.setUint32(off, hl); off += 4;
    new Uint8Array(buf).set(hb, off); off += hl;
  }
  if (body) new Uint8Array(buf).set(body, off);
  return buf;
}
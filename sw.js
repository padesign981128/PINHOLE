let swPort = null;
let nextId = 1;
const pending = new Map();

self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'INIT_PORT') {
    swPort = e.ports[0];
    swPort.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'RECV') {
        handleFrame(ev.data.data);
      }
    };
  }
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (!url.pathname.includes('/proxy/')) return;
  e.respondWith(handleProxyFetch(e.request, url));
});

async function handleProxyFetch(request, url) {
  if (!swPort) {
    return new Response('bridge not ready', { status: 503 });
  }

  const id = nextId++;
  if (nextId > 0xffffffff) nextId = 1;

  const marker = '/proxy/';
  const idx = url.pathname.indexOf(marker);
  const subPath = url.pathname.slice(idx + marker.length);
  const targetPath = '/' + subPath + url.search;

  // 先注册 pending，避免响应先于注册返回
  const responsePromise = new Promise((resolve) => {
    pending.set(id, {
      resolve,
      meta: null,
      chunks: [],
    });
  });

  let bodyBuf = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    try {
      bodyBuf = await request.arrayBuffer();
    } catch (_) {
      bodyBuf = null;
    }
  }

  const headers = {};
  for (const [k, v] of request.headers.entries()) {
    headers[k] = v;
  }

  swPort.postMessage({
    type: 'SEND',
    data: encodeFrame(0x01, id, {
      method: request.method,
      path: targetPath,
      headers,
    }, null),
  });

  if (bodyBuf && bodyBuf.byteLength > 0) {
    const MAX_CHUNK = 16 * 1024;
    const u8 = new Uint8Array(bodyBuf);
    for (let off = 0; off < u8.length; off += MAX_CHUNK) {
      const chunk = u8.slice(off, off + MAX_CHUNK);
      swPort.postMessage({
        type: 'SEND',
        data: encodeFrame(0x02, id, null, chunk),
      });
    }
  }

  swPort.postMessage({
    type: 'SEND',
    data: encodeFrame(0x03, id, null, null),
  });

  return responsePromise;
}

function handleFrame(buf) {
  const frame = decodeFrame(buf);
  if (!frame) return;

  const { typ, id, header, body } = frame;
  const ctx = pending.get(id);
  if (!ctx) return;

  if (typ === 0x04) {
    ctx.meta = header;
  } else if (typ === 0x05) {
    ctx.chunks.push(body);
  } else if (typ === 0x06) {
    pending.delete(id);
    const total = ctx.chunks.reduce((a, b) => a + b.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of ctx.chunks) {
      merged.set(c, off);
      off += c.length;
    }

    const status = (ctx.meta && ctx.meta.status) || 200;
    const responseHeaders = new Headers();
    const rawHeaders = (ctx.meta && ctx.meta.headers) || {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      try { responseHeaders.set(k, v); } catch (_) {}
    }

    const nullBodyStatus = [101, 204, 205, 304].includes(status);
    ctx.resolve(new Response(nullBodyStatus ? null : merged, {
      status,
      headers: responseHeaders,
    }));
  } else if (typ === 0x07) {
    pending.delete(id);
    ctx.resolve(new Response((header && header.message) || 'Agent error', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    }));
  }
}

function encodeFrame(typ, id, header, body) {
  const hb = header ? new TextEncoder().encode(JSON.stringify(header)) : null;
  const hl = hb ? hb.length : 0;
  const total = 1 + 4 + (hb ? 4 + hl : 0) + (body ? body.byteLength : 0);
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let off = 0;

  view.setUint8(off, typ); off += 1;
  view.setUint32(off, id, false); off += 4;

  if (hb) {
    view.setUint32(off, hl, false); off += 4;
    u8.set(hb, off); off += hl;
  }
  if (body && body.byteLength > 0) {
    u8.set(new Uint8Array(body), off);
  }
  return buf;
}

function decodeFrame(buf) {
  const u8 = new Uint8Array(buf);
  if (u8.length < 5) return null;

  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const typ = view.getUint8(0);
  const id = view.getUint32(1, false);
  let rest = u8.slice(5);
  let header = null;
  let body = rest;

  if (typ === 0x01 || typ === 0x04 || typ === 0x07) {
    if (rest.length < 4) return null;
    const rv = new DataView(rest.buffer, rest.byteOffset, rest.byteLength);
    const hl = rv.getUint32(0, false);
    if (rest.length < 4 + hl) return null;
    header = JSON.parse(new TextDecoder().decode(rest.slice(4, 4 + hl)));
    body = rest.slice(4 + hl);
  }
  return { typ, id, header, body };
}
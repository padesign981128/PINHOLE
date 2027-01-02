const SCOPE_PATH = new URL(self.registration.scope).pathname.endsWith('/')
  ? new URL(self.registration.scope).pathname
  : new URL(self.registration.scope).pathname + '/';

const PROXY_PREFIX = SCOPE_PATH + 'p/';

function toRootPrefix(prefix = PROXY_PREFIX) {
  return String(prefix || PROXY_PREFIX).replace(/\/$/, '');
}

let swPort = null;
let nextId = 1;
const pending = new Map();
const cookieJar = new Map();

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

function parseProxyRoute(url) {
  const path = url.pathname;
  const rootNoSlash = toRootPrefix(PROXY_PREFIX);

  if (path === rootNoSlash) {
    return { redirect: PROXY_PREFIX + url.search };
  }

  if (!path.startsWith(PROXY_PREFIX)) return null;

  const after = path.slice(PROXY_PREFIX.length);
  const slash = after.indexOf('/');
  const first = slash >= 0 ? after.slice(0, slash) : after;

  if (/^\d{1,5}$/.test(first)) {
    const port = parseInt(first, 10);
    if (port >= 1 && port <= 65535) {
      if (slash === -1) {
        return { redirect: PROXY_PREFIX + first + '/' + url.search };
      }
      const rest = after.slice(slash + 1);
      return {
        targetPort: port,
        internalPath: '/' + rest + url.search,
        mountPrefix: PROXY_PREFIX + first + '/',
      };
    }
  }

  return {
    targetPort: 0,
    internalPath: '/' + after + url.search,
    mountPrefix: PROXY_PREFIX,
  };
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  const route = parseProxyRoute(url);
  if (route) {
    if (route.redirect) {
      e.respondWith(Response.redirect(route.redirect, 302));
      return;
    }
    e.respondWith(handleProxyFetch(e.request, url, 'p', route));
    return;
  }

  if (url.pathname.includes('/proxy/')) {
    e.respondWith(handleProxyFetch(e.request, url, 'proxy', null));
    return;
  }

  if (SCOPE_PATH === '/' && e.request.referrer) {
    try {
      const refUrl = new URL(e.request.referrer);
      if (refUrl.origin === url.origin && refUrl.pathname.startsWith(PROXY_PREFIX)) {
        const p = url.pathname;
        if (p !== '/sw.js' && p !== '/index.html' && p !== '/' && !p.startsWith(PROXY_PREFIX)) {
          e.respondWith(handleProxyFetch(e.request, url, 'fallback', null));
        }
      }
    } catch (_) {}
  }
});

async function handleProxyFetch(request, url, mode, route) {
  if (!swPort) {
    return new Response('bridge not ready', { status: 503 });
  }

  const id = nextId++;
  if (nextId > 0xffffffff) nextId = 1;

  let internalPath;
  let targetPort = 0;
  let mountPrefix = PROXY_PREFIX;

  if (mode === 'p' && route) {
    internalPath = route.internalPath;
    targetPort = route.targetPort || 0;
    mountPrefix = route.mountPrefix || PROXY_PREFIX;
  } else if (mode === 'proxy') {
    const marker = '/proxy/';
    const idx = url.pathname.indexOf(marker);
    const sub = url.pathname.slice(idx + marker.length);
    internalPath = '/' + sub + url.search;
    mountPrefix = PROXY_PREFIX;
  } else {
    internalPath = url.pathname + url.search;
    mountPrefix = PROXY_PREFIX;
  }

  const responsePromise = new Promise((resolve) => {
    pending.set(id, {
      resolve,
      meta: null,
      headersObj: {},
      responseHeaders: null,
      chunks: [],
      needsRewrite: false,
      nullBody: false,
      controller: null,
      cancelled: false,
      resolved: false,
      mountPrefix,
      targetPort,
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
  let browserCookie = null;
  for (const [k, v] of request.headers.entries()) {
    if (k.toLowerCase() === 'cookie') {
      browserCookie = v;
      continue;
    }
    headers[k] = v;
  }

  const mergedCookie = mergeCookieHeader(browserCookie, internalPath);
  if (mergedCookie) {
    headers['cookie'] = mergedCookie;
  }

  const reqHeader = {
    method: request.method,
    path: internalPath,
    headers,
  };
  if (targetPort > 0) {
    reqHeader.targetPort = targetPort;
  }

  swPort.postMessage({
    type: 'SEND',
    data: encodeFrame(0x01, id, reqHeader, null),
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
    ctx.meta = header || {};
    if (header && Array.isArray(header.setCookies)) {
      updateCookieJar(header.setCookies);
    }
    ctx.headersObj = (header && header.headers) ? header.headers : {};

    const status = ctx.meta.status || 200;
    const rawHeaders = ctx.headersObj;
    const responseHeaders = new Headers();

    for (const [k, v] of Object.entries(rawHeaders)) {
      const lk = k.toLowerCase();
      if (lk === 'content-encoding' || lk === 'transfer-encoding' ||
          lk === 'connection' || lk === 'set-cookie') {
        continue;
      }
      const outVal = lk === 'location' ? rewriteLocation(v, ctx.mountPrefix) : v;
      try { responseHeaders.set(k, outVal); } catch (_) {}
    }

    ctx.responseHeaders = responseHeaders;

    const contentType = getHeaderCI(rawHeaders, 'content-type').toLowerCase();
    ctx.needsRewrite =
      contentType.includes('text/html') ||
      contentType.includes('text/css') ||
      contentType.includes('javascript');

    ctx.nullBody = [101, 204, 205, 304].includes(status);

    if (ctx.needsRewrite) {
      responseHeaders.delete('content-length');
    }

    if (ctx.nullBody) {
      ctx.resolved = true;
      pending.delete(id);
      ctx.resolve(new Response(null, { status, headers: responseHeaders }));
      return;
    }

    if (!ctx.needsRewrite) {
      const stream = new ReadableStream({
        start(controller) {
          ctx.controller = controller;
        },
        cancel() {
          ctx.cancelled = true;
          pending.delete(id);
        },
      });
      ctx.resolved = true;
      ctx.resolve(new Response(stream, { status, headers: responseHeaders }));
    }

  } else if (typ === 0x05) {
    if (ctx.needsRewrite) {
      if (body && body.length > 0) ctx.chunks.push(body);
    } else if (ctx.controller && !ctx.cancelled) {
      if (body && body.length > 0) {
        try { ctx.controller.enqueue(body); } catch (_) {}
      }
    }

  } else if (typ === 0x06) {
    pending.delete(id);

    if (!ctx.needsRewrite) {
      if (ctx.controller && !ctx.cancelled) {
        try { ctx.controller.close(); } catch (_) {}
      }
      return;
    }

    if (ctx.resolved) return;

    const total = ctx.chunks.reduce((a, b) => a + b.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of ctx.chunks) {
      merged.set(c, off);
      off += c.length;
    }

    let finalBody = merged;
    const contentType = getHeaderCI(ctx.headersObj, 'content-type').toLowerCase();
    const headers = ctx.responseHeaders || new Headers();

    if (merged.length > 0) {
      const text = new TextDecoder('utf-8').decode(merged);
      if (contentType.includes('text/html')) {
        finalBody = new TextEncoder().encode(rewriteHtml(text, ctx.mountPrefix));
        headers.set('content-type', 'text/html; charset=utf-8');
      } else if (contentType.includes('text/css')) {
        finalBody = new TextEncoder().encode(rewriteCss(text, ctx.mountPrefix));
        headers.set('content-type', 'text/css; charset=utf-8');
      } else if (contentType.includes('javascript')) {
        finalBody = new TextEncoder().encode(rewriteJs(text, ctx.mountPrefix));
        headers.set('content-type', 'application/javascript; charset=utf-8');
      }
    }

    ctx.resolved = true;
    ctx.resolve(new Response(finalBody, {
      status: ctx.meta ? (ctx.meta.status || 200) : 200,
      headers,
    }));

  } else if (typ === 0x07) {
    pending.delete(id);
    const msg = (header && header.message) || 'Agent error';
    if (ctx.controller && !ctx.cancelled) {
      try { ctx.controller.error(new Error(msg)); } catch (_) {}
    } else if (!ctx.resolved) {
      ctx.resolved = true;
      ctx.resolve(new Response(msg, {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }));
    }
  }
}

function getHeaderCI(obj, name) {
  const target = name.toLowerCase();
  for (const k of Object.keys(obj || {})) {
    if (k.toLowerCase() === target) return String(obj[k] || '');
  }
  return '';
}

function rewriteLocation(loc, mountPrefix = PROXY_PREFIX) {
  if (!loc) return loc;
  if (loc.startsWith('//')) return loc;

  const prefix = mountPrefix || PROXY_PREFIX;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(loc)) {
    try {
      const u = new URL(loc);
      if (u.origin === self.location.origin) {
        loc = u.pathname + u.search + u.hash;
      } else {
        return loc;
      }
    } catch (_) {
      return loc;
    }
  }

  if (loc.startsWith('/')) {
    if (loc.startsWith(prefix)) return loc;
    return prefix + loc.slice(1);
  }
  return loc;
}

function rewriteCss(css, mountPrefix = PROXY_PREFIX) {
  if (!css) return css;
  const root = toRootPrefix(mountPrefix);
  return css
    .replace(/url\(\s*(["']?)\x2f(?!\x2f)/gi, (_, q) => `url(${q}${root}/`)
    .replace(/@import\s+(["'])\x2f(?!\x2f)/gi, (_, q) => `@import ${q}${root}/`);
}

function rewriteJs(js, mountPrefix = PROXY_PREFIX) {
  if (!js) return js;
  const root = toRootPrefix(mountPrefix);
  const rootNoSlash = root.slice(1);

  js = js.replace(
    /((?:window\.)?location\.(?:assign|replace)\s*\(\s*(["']))\x2f(?!\x2f)([^"']*)\2/gi,
    (match, head, quote, rest) => {
      if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return match;
      return `${head}${root}\x2f${rest}${quote}`;
    }
  );

  js = js.replace(
    /((?:window\.)?location(?:\.href)?\s*=\s*(["']))\x2f(?!\x2f)([^"']*)\2/gi,
    (match, head, quote, rest) => {
      if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return match;
      return `${head}${root}\x2f${rest}${quote}`;
    }
  );

  return js;
}

function rewriteHtml(html, mountPrefix = PROXY_PREFIX) {
  if (!html) return html;
  if (html.includes('data-pinhole-shim="1"')) return html;

  const root = toRootPrefix(mountPrefix);
  const rootNoSlash = root.slice(1);
  let out = html;

  out = rewriteJs(out, mountPrefix);

  out = out.replace(
    /<base\b[^>]*href\s*=\s*(["'])\x2f(?!\x2f)([^"']*)\1[^>]*>/gi,
    (match, quote, rest) => {
      if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return match;
      return match.replace(
        /href\s*=\s*(["'])\x2f(?!\x2f)([^"']*)\1/i,
        `href=${quote}${root}/${rest}${quote}`
      );
    }
  );

  out = out.replace(
    /\b(href|src|action|poster|formaction|data)\s*=\s*(["'])\x2f(?!\x2f)([^"']*)\2/gi,
    (match, attr, quote, rest) => {
      if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return match;
      return `${attr}=${quote}${root}/${rest}${quote}`;
    }
  );

  out = out.replace(
    /\b(href|src|action)\s*=\x2f(?!\x2f)([^\s>]+)/gi,
    (match, attr, rest) => {
      if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return match;
      return `${attr}=${root}/${rest}`;
    }
  );

  out = out.replace(
    /\bsrcset\s*=\s*(["'])([^"']+)\1/gi,
    (match, quote, val) => {
      const rewritten = val.replace(
        /(^|,\s*)\x2f(?!\x2f)([^\s,]+)/g,
        (m2, pre, rest) => {
          if (rest === rootNoSlash || rest.startsWith(rootNoSlash + '\x2f')) return m2;
          return `${pre}${root}/${rest}`;
        }
      );
      return `srcset=${quote}${rewritten}${quote}`;
    }
  );

  out = out.replace(/url\(\s*(["']?)\x2f(?!\x2f)/gi, (_, q) => `url(${q}${root}/`);

  const shim = buildShimScript(mountPrefix);
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (m) => `${m}\n${shim}\n`);
  } else {
    out = shim + out;
  }
  return out;
}

function buildShimScript(mountPrefix = PROXY_PREFIX) {
  const prefix = mountPrefix || PROXY_PREFIX;
  const root = toRootPrefix(prefix);
  return `<script data-pinhole-shim="1">
(function(){
  var P = ${JSON.stringify(prefix)};
  var R = ${JSON.stringify(root)};
  if (window.__PINHOLE_SHIM__) return;
  window.__PINHOLE_SHIM__ = true;

  function mapUrl(u) {
    if (typeof u !== 'string') return u;
    var s = u.trim();
    if (!s) return u;
    if (s.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.startsWith('#')) return u;
    if (s.startsWith('/')) {
      if (s.startsWith(P) || s === R) return u;
      return P + s.slice(1);
    }
    return u;
  }

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(input, init) {
      if (typeof input === 'string') {
        input = mapUrl(input);
      } else if (input instanceof URL) {
        var mapped = mapUrl(input.href);
        if (mapped !== input.href) input = new URL(mapped, location.href);
      } else if (typeof Request !== 'undefined' && input instanceof Request) {
        var mu = mapUrl(input.url);
        if (mu !== input.url) input = new Request(mu, input);
      }
      return origFetch.call(this, input, init);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = mapUrl(String(url));
    return origOpen.apply(this, args);
  };

  ['pushState', 'replaceState'].forEach(function(fn) {
    var orig = history[fn];
    history[fn] = function(state, title, url) {
      if (typeof url === 'string') url = mapUrl(url);
      return orig.call(history, state, title, url);
    };
  });

  var origOpenWin = window.open;
  window.open = function(url) {
    var args = Array.prototype.slice.call(arguments);
    if (typeof url === 'string') args[0] = mapUrl(url);
    return origOpenWin.apply(this, args);
  };

  document.addEventListener('click', function(e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var raw = a.getAttribute('href');
    if (raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith(P)) {
      a.setAttribute('href', P + raw.slice(1));
    }
  }, true);

  document.addEventListener('submit', function(e) {
    var form = e.target;
    if (form && form.getAttribute) {
      var act = form.getAttribute('action');
      if (act && act.startsWith('/') && !act.startsWith('//') && !act.startsWith(P)) {
        form.setAttribute('action', P + act.slice(1));
      }
    }
  }, true);
})();
</script>`;
}

// ===== Cookie Jar =====

function parseSetCookie(line) {
  if (!line) return null;
  const parts = line.split(';').map(s => s.trim());
  if (!parts.length) return null;
  const eq = parts[0].indexOf('=');
  if (eq <= 0) return null;

  const name = parts[0].slice(0, eq).trim();
  const value = parts[0].slice(eq + 1).trim();
  let path = '/';
  let expiresAt = null;
  let maxAge = null;

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    const idx = p.indexOf('=');
    const k = (idx >= 0 ? p.slice(0, idx) : p).trim().toLowerCase();
    const v = idx >= 0 ? p.slice(idx + 1).trim() : '';
    if (k === 'path' && v) path = v;
    else if (k === 'max-age') {
      const n = parseInt(v, 10);
      if (!isNaN(n)) maxAge = n;
    } else if (k === 'expires' && v) {
      const t = Date.parse(v);
      if (!isNaN(t)) expiresAt = t;
    }
  }

  if (maxAge !== null) {
    expiresAt = maxAge <= 0 ? 0 : Date.now() + maxAge * 1000;
  }
  return { name, value, path, expiresAt };
}

function updateCookieJar(setCookies) {
  const now = Date.now();
  for (const line of setCookies) {
    const c = parseSetCookie(line);
    if (!c) continue;
    if (c.expiresAt !== null && c.expiresAt <= now) {
      cookieJar.delete(c.name);
    } else {
      cookieJar.set(c.name, c);
    }
  }
}

function pathMatches(requestPath, cookiePath) {
  if (!cookiePath || cookiePath === '/') return true;
  return requestPath === cookiePath ||
    requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : cookiePath + '/');
}

function mergeCookieHeader(existingHeader, internalPath) {
  const now = Date.now();
  const map = new Map();

  if (existingHeader) {
    existingHeader.split(';').forEach(pair => {
      const idx = pair.indexOf('=');
      if (idx > 0) {
        map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
      }
    });
  }

  for (const [name, c] of cookieJar.entries()) {
    if (c.expiresAt !== null && c.expiresAt <= now) {
      cookieJar.delete(name);
      continue;
    }
    if (pathMatches(internalPath, c.path)) {
      map.set(name, c.value);
    }
  }

  if (map.size === 0) return null;
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

// ===== Frame encode/decode =====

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
  const rest = u8.slice(5);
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
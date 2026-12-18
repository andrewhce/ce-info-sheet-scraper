'use strict';
// Optional lightweight headless Chromium/Edge DOM renderer for static-empty SPA school sites.
// Uses an already-installed Chrome/Edge binary with a disposable empty profile, never bypasses
// robots.txt or bot challenges, and sends EVERY request the browser makes (the page, its redirects, images, frames, scripts)
// through a local filtering proxy that applies assertPublicUrl, so a public page cannot point it at localhost or a private address.
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const CANDIDATES = process.platform === 'win32'
  ? [
    process.env.HEADLESS_BROWSER_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]
  : process.platform === 'darwin'
    ? [
      process.env.HEADLESS_BROWSER_PATH,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
    : [
      process.env.HEADLESS_BROWSER_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    ];

let cachedBrowser;
function findBrowser() {
  if (cachedBrowser !== undefined) return cachedBrowser;
  for (const p of CANDIDATES) {
    if (!p) continue;
    try {
      if (fs.statSync(p).isFile()) { cachedBrowser = p; return cachedBrowser; }
    } catch { /* try next */ }
  }
  cachedBrowser = null;
  return null;
}

/**
 * A tiny proxy on this computer: the browser is told to use it for everything (including 127.0.0.1), and each target is checked with
 * resolvePublic/assertPublic before anything is forwarded. When resolvePublic returns { url, address, family }, connections are pinned
 * to that validated IP address so a second DNS lookup cannot rebind to a private target.
 * -> Promise<{ port, close }>
 */
function startFilteringProxy(assertPublic, resolvePublic) {
  const checked = async (url) => {
    if (typeof resolvePublic === 'function') {
      const r = await resolvePublic(url);
      if (r && r.url) return r;
    }
    const u = (await assertPublic(url)) || new URL(url);
    return { url: u, address: null, family: 4 };
  };
  const bare = (h) => h.replace(/^\[|\]$/g, '');
  const tunnels = new Set();      // open https tunnels and plain http requests: closed together with the proxy
  const server = http.createServer(async (req, res) => {
    let target;
    try { target = await checked(req.url); } catch { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('blocked'); }
    const { url: u, address, family } = target;
    const headers = { ...req.headers, host: u.host };
    delete headers['proxy-connection'];
    const up = http.request({
      host: bare(u.hostname),
      port: u.port || 80,
      path: u.pathname + u.search,
      method: req.method,
      headers,
      ...(address ? { lookup: (_h, lopts, cb) => (lopts && lopts.all ? cb(null, [{ address, family }]) : cb(null, address, family)) } : {}),
    }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    tunnels.add(up);
    const cleanup = () => { tunnels.delete(up); };
    up.on('error', () => { cleanup(); if (!res.headersSent) res.writeHead(502); res.end(); });
    up.on('close', cleanup);
    res.on('close', () => { if (!res.writableEnded) up.destroy(); cleanup(); });
    req.pipe(up);
  });
  server.on('connect', async (req, socket, head) => {          // https: a tunnel to host:port
    let target;
    try { target = await checked('https://' + req.url); } catch { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const { url: u, address } = target;
    const up = net.connect(Number(u.port) || 443, address || bare(u.hostname), () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    tunnels.add(socket); tunnels.add(up);
    const drop = () => { socket.destroy(); up.destroy(); tunnels.delete(socket); tunnels.delete(up); };
    up.on('error', drop); socket.on('error', drop); up.on('close', drop); socket.on('close', drop);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => { server.close(); server.closeAllConnections && server.closeAllConnections(); for (const t of tunnels) t.destroy(); } }));
  });
}

/**
 * Renders a validated public HTTP(S) page using headless Edge/Chrome and returns its DOM HTML string.
 * Returns null cleanly if no local browser is installed or rendering fails/times out.
 */
async function fetchRenderedHtml(url, { timeoutMs = 16000, budgetMs = 4500, assertPublic, resolvePublic } = {}) {
  const bin = findBrowser();
  if (!bin) return null;
  if (typeof resolvePublic === 'function') await resolvePublic(url);
  else if (typeof assertPublic === 'function') await assertPublic(url);

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sis-headless-'));
  const proxy = (typeof assertPublic === 'function' || typeof resolvePublic === 'function')
    ? await startFilteringProxy(assertPublic, resolvePublic)
    : null;
  try {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      ...(proxy ? [`--proxy-server=http://127.0.0.1:${proxy.port}`, '--proxy-bypass-list=<-loopback>'] : []),      // <-loopback>: even 127.0.0.1 goes through the proxy, which refuses it
      ...(process.env.HEADLESS_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
      `--user-data-dir=${profileDir}`,
      `--virtual-time-budget=${Math.max(1000, Math.min(12000, Number(budgetMs) || 5000))}`,
      '--dump-dom',
      url,
    ];
    const { stdout } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return typeof stdout === 'string' && stdout.trim().length > 0 ? stdout : null;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    if (proxy) proxy.close();
  }
}

module.exports = { findBrowser, fetchRenderedHtml, startFilteringProxy };

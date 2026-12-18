'use strict';
// node tests/audit-fixes.test.js : regression tests for the fixes made from BUG-AUDIT.md (2026-12-15):
//   9  writeJson uses a temp file of its own        8  a malformed cookie is ignored, not a 500
//   3  a results zip is read by real bytes and future dates are refused      11 the biweekly schedule is two weeks apart
//   1  the headless browser cannot be pointed at a private address (needs Edge or Chrome; skipped without one)
//   10 an oversized results upload is refused before it is read to the end
// (Finding 2, the Google Sheet formula, is in tests/apps-script.test.js.)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const JSZip = require('jszip');
const ExcelJS = require('exceljs');

process.env.SESSION_SECRET = 'audit-test-session-secret-audit-test-0123456789';
process.env.PUBLIC_URL = 'https://audit.example.test';
process.env.GOOGLE_CLIENT_ID = 'audit-client'; process.env.GOOGLE_CLIENT_SECRET = 'audit-secret'; process.env.ALLOWED_EMAIL_DOMAIN = 'example.edu';
const auth = require('../src/auth');
const { writeJson, baseDomain } = require('../src/lib/util');
const { importPackage, readCapped, ShareError } = require('../src/lib/results-package');
const { computeNextRun } = require('../src/lib/scheduler');
const { findBrowser, fetchRenderedHtml, startFilteringProxy } = require('../src/lib/browser-fetch');
const { resolvePublicUrl } = require('../src/lib/fetcher');
const { createSlack } = require('../src/lib/slack');
const { createSettings } = require('../src/agent/settings');
const { createLedger } = require('../src/agent/usage');
const { filterSchoolsByStatus } = require('../src/lib/spreadsheet-export');
const { loadWorkbookLean } = require('../src/lib/xlsx-lean');

let passed = 0;
const ok = (name) => { passed++; console.log('  ok   ' + name); };
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-fixes-'));
  try {
    // ------------------------------------------------------------------------------------------ 9. writeJson
    const target = path.join(tmp, 'schools.json');
    await Promise.all(Array.from({ length: 40 }, (_, i) => new Promise((resolve) => setImmediate(() => { writeJson(target, { n: i, pad: 'x'.repeat(2000) }); resolve(); }))));
    assert.ok(typeof JSON.parse(fs.readFileSync(target, 'utf8')).n === 'number', 'the file is whole JSON');
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => /\.tmp$/.test(f)), [], 'no temp file is left behind');
    const names = [], realWrite = fs.writeFileSync;
    fs.writeFileSync = (f, ...a) => { if (/\.tmp$/.test(String(f))) names.push(String(f)); return realWrite(f, ...a); };
    try { writeJson(target, { a: 1 }); writeJson(target, { a: 2 }); } finally { fs.writeFileSync = realWrite; }
    assert.strictEqual(names.length, 2); assert.notStrictEqual(names[0], names[1], 'two writes of one file must not share a temp file');
    fs.mkdirSync(path.join(tmp, 'isdir.json'));
    assert.throws(() => writeJson(path.join(tmp, 'isdir.json'), { a: 1 }));      // the final rename fails after the temp file was written
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => /\.tmp$/.test(f)), [], 'a failed write cleans up its temp file');
    ok('writeJson: each write has a temp file of its own, the result is always whole, and a failed write leaves nothing behind');

    // ------------------------------------------------------------------------------------------ 8. malformed cookie
    for (const c of ['session=%', 'a=%E0%A4%A', 'session=%; other=1', '%=%; ;;; =x']) {
      const r = auth.authenticate({ headers: { cookie: c } });
      assert.strictEqual(r.user, null, c);
    }
    const good = auth.sign({ email: 'pat@example.edu', name: 'Pat', exp: Math.floor(Date.now() / 1000) + 600 });
    assert.strictEqual(auth.authenticate({ headers: { cookie: 'bad=%; session=' + encodeURIComponent(good) } }).user.email, 'pat@example.edu', 'a malformed neighbour does not hide a good session');
    ok('a malformed cookie is treated as absent (no crash), and a good session next to it still works');

    // ------------------------------------------------------------------------------------------ 3. results zip
    const result = (id, scrapedAt, extra = {}) => ({ id, name: 'School ' + id, status: 'error', scrapedAt, ...extra });
    const pack = async (files, mutate) => {
      const z = new JSZip();
      z.file('manifest.json', JSON.stringify({ kind: 'school-info-results', format: 1, createdAt: new Date().toISOString(), schools: files.length }));
      for (const [name, body] of files) z.file(name, body);
      let buf = await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      if (mutate) mutate(buf);
      return buf;
    };
    // a zip entry that holds 200 MB (a few hundred KB packed): the reader must stop after the first piece (a piece of packed data inflates to at most ~17 MB), not inflate it all
    const bombBuf = await pack([['results/bomb.json', Buffer.alloc(200 * 1024 * 1024, 120)]]);
    const zipBomb = await JSZip.loadAsync(bombBuf);
    const entry = zipBomb.file('results/bomb.json');
    let seen = 0;
    const open = entry.internalStream.bind(entry);
    entry.internalStream = (t) => { const h = open(t); h.on('data', (c) => { seen += c.length; }); return h; };
    await assert.rejects(() => readCapped(entry, 1024 * 1024), ShareError);
    assert.ok(seen < 50 * 1024 * 1024, 'it stopped within the first piece instead of inflating all 200 MB: ' + seen);
    // claim "1 byte" in both the local header and the central directory, for the one entry whose name contains `big-school`
    const lie = (buf) => { for (let i = 0; i + 50 < buf.length; i++) { const sig = buf.readUInt32LE(i); const lfh = sig === 0x04034b50, cdh = sig === 0x02014b50; if (!lfh && !cdh) continue; const nameAt = i + (lfh ? 30 : 46); const name = buf.toString('utf8', nameAt, nameAt + buf.readUInt16LE(i + (lfh ? 26 : 28))); if (name.includes('big-school')) buf.writeUInt32LE(1, i + (lfh ? 22 : 24)); } };
    const big = JSON.stringify(result('big-school', new Date().toISOString(), { pad: 'y'.repeat(5 * 1024 * 1024) }));
    const dir = path.join(tmp, 'results');
    let sum = await importPackage(await pack([['results/big-school.json', big]], lie), { resultsDir: dir });
    assert.strictEqual(sum.invalid, 1); assert.strictEqual(sum.added, 0); assert.ok(!fs.existsSync(path.join(dir, 'big-school.json')), 'a result bigger than the cap is never saved, whatever its header says');
    const soon = new Date(Date.now() + 30 * 86400000).toISOString();
    sum = await importPackage(await pack([['results/future-school.json', JSON.stringify(result('future-school', soon))], ['results/real-school.json', JSON.stringify(result('real-school', new Date().toISOString()))]]), { resultsDir: dir });
    assert.deepStrictEqual([sum.added, sum.invalid], [1, 1]); assert.ok(!fs.existsSync(path.join(dir, 'future-school.json')) && fs.existsSync(path.join(dir, 'real-school.json')));
    ok('results zip: an entry is read by its real size and abandoned at the cap (not the size its header claims); a result dated far in the future is refused, a normal one is added');

    // ------------------------------------------------------------------------------------------ 11. biweekly schedule
    const cfg = { frequency: 'biweekly', dayOfWeek: 2, hour: 14, minute: 0 };
    for (const [label, from] of [['before the target time', new Date(2026, 11, 15, 9, 0)], ['at the target time', new Date(2026, 11, 15, 14, 0)], ['after the target time', new Date(2026, 11, 15, 14, 5)], ['the next day', new Date(2026, 11, 16, 10, 0)]]) {
      const next = new Date(computeNextRun(cfg, from.getTime(), { afterRun: true }));
      const days = (next - from) / 86400000;
      assert.ok(days >= 13 && days < 15 && next.getDay() === 2 && next.getHours() === 14, `${label}: next run ${next} is ${days.toFixed(2)} days away`);
    }
    assert.strictEqual(new Date(computeNextRun(cfg, new Date(2026, 11, 15, 9, 0).getTime())).getDate(), 15, 'a plain calculation still picks today\'s target time');
    ok('biweekly: after a run the next one is two weeks away whether the run started before, at or after the target time');

    // ------------------------------------------------------------------------------------------ 1. the filtering proxy
    const hitsO = [];
    const origin = http.createServer((req, res) => { hitsO.push(req.url); res.end('hello from the public stand-in'); });
    const echo = net.createServer((s) => { s.on('error', () => {}); s.on('data', (d) => s.write(d)); });
    const portO = await listen(origin), portE = await listen(echo);
    const allow = async (url) => { const u = new URL(url); if (u.port !== String(portO) && u.port !== String(portE)) throw new Error('blocked ' + u.host); return u; };
    const proxy = await startFilteringProxy(allow);
    const viaProxy = (target) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: proxy.port, path: target, method: 'GET', headers: { host: new URL(target).host } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
      r.on('error', reject); r.end();
    });
    assert.strictEqual((await viaProxy(`http://127.0.0.1:${portO}/hello`)).body, 'hello from the public stand-in');
    const denied = await viaProxy('http://169.254.169.254/latest/meta-data/'); assert.strictEqual(denied.status, 403);
    assert.strictEqual((await viaProxy('http://localhost:4477/api/overview')).status, 403);
    const connect = (hostPort) => new Promise((resolve) => {
      const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\n\r\n`));
      let got = ''; s.on('data', (d) => { got += d; if (/\r\n\r\n/.test(got) && !/200/.test(got)) { s.end(); resolve({ line: got.split('\r\n')[0], s: null }); } else if (/200/.test(got) && /\r\n\r\n/.test(got)) resolve({ line: got.split('\r\n')[0], s }); });
    });
    const blockedTunnel = await connect('169.254.169.254:443'); assert.ok(/403/.test(blockedTunnel.line), blockedTunnel.line);
    const tunnel = await connect(`127.0.0.1:${portE}`); assert.ok(/200/.test(tunnel.line), tunnel.line);
    const echoed = await new Promise((resolve) => { tunnel.s.once('data', (d) => resolve(String(d))); tunnel.s.write('ping'); });
    assert.strictEqual(echoed, 'ping'); tunnel.s.end();
    proxy.close(); origin.close(); echo.close();
    ok('the filtering proxy forwards an allowed target (plain and https tunnel) and refuses localhost, the cloud metadata address and other private targets');

    // ------------------------------------------------------------------------------------------ 1. the real browser
    if (!findBrowser()) {
      console.log('  skip no Edge or Chrome is installed here, so the real-browser redirect test was not run');
    } else {
      const hitsB = [];
      const inner = http.createServer((req, res) => { hitsB.push(req.url); res.setHeader('Content-Type', 'text/html'); res.end('<html><body>INTERNAL-ADMIN-SECRET-9f3a</body></html>'); });
      const portB = await listen(inner);
      const pub = http.createServer((req, res) => {
        if (req.url === '/redir') { res.writeHead(302, { Location: `http://127.0.0.1:${portB}/secret` }); return res.end(); }
        res.setHeader('Content-Type', 'text/html');
        res.end(`<html><body><p>PUBLIC-PAGE-OK</p><img src="http://127.0.0.1:${portB}/img.png"><iframe src="http://127.0.0.1:${portB}/frame"></iframe><script>fetch('http://127.0.0.1:${portB}/xhr').catch(function(){});</script></body></html>`);
      });
      const portA = await listen(pub);
      const onlyA = async (url) => { const u = new URL(url); if (u.port !== String(portA)) throw new Error('blocked ' + u.host); return u; };
      const redirected = await fetchRenderedHtml(`http://127.0.0.1:${portA}/redir`, { assertPublic: onlyA, timeoutMs: 40000, budgetMs: 3000 });
      assert.ok(!String(redirected).includes('INTERNAL-ADMIN-SECRET'), 'the redirect target\'s page must not be rendered');
      assert.strictEqual(hitsB.length, 0, 'the private server was never reached by the redirect: ' + hitsB.join(','));
      const page = await fetchRenderedHtml(`http://127.0.0.1:${portA}/page`, { assertPublic: onlyA, timeoutMs: 40000, budgetMs: 3000 });
      assert.ok(String(page).includes('PUBLIC-PAGE-OK'), 'an allowed page still renders');
      assert.strictEqual(hitsB.length, 0, 'the private server was never reached by an image, a frame or a script: ' + hitsB.join(','));
      pub.close(); inner.close();
      ok('real browser: a public page that redirects to, or loads an image, frame or script from, a private address never reaches it, and a normal page still renders');
    }

    // ------------------------------------------------------------------------------------------ 10. oversized upload
    const port = 45790;
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js'), '--no-browser'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: path.join(tmp, 'srvdata'), PUBLIC_URL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', ALLOWED_EMAIL_DOMAIN: '' } });
    try {
      await new Promise((resolve, reject) => { let out = ''; child.stdout.on('data', (d) => { out += d; if (/dashboard:/i.test(out)) resolve(); }); child.stderr.on('data', (d) => { out += d; }); child.on('exit', () => reject(new Error('server exited: ' + out))); setTimeout(() => reject(new Error('server did not start: ' + out)), 30000); });
      const TOTAL = 160, MB = Buffer.alloc(1024 * 1024, 1);
      const outcome = await new Promise((resolve) => {
        let sent = 0, status = null, done = false;
        const finish = () => { if (!done) { done = true; resolve({ sent, status }); } };
        const r = http.request({ host: '127.0.0.1', port, path: '/api/results-package', method: 'POST', headers: { 'x-dashboard': '1', 'content-type': 'application/zip', 'content-length': TOTAL * 1024 * 1024 } }, (res) => { status = res.statusCode; res.resume(); res.on('end', finish); });
        r.on('error', finish);
        (function pump() { if (done || sent >= TOTAL) { if (sent >= TOTAL) r.end(); return; } sent++; if (r.write(MB)) setImmediate(pump); else r.once('drain', pump); })();
        setTimeout(finish, 60000);
      });
      assert.strictEqual(outcome.status, 413, 'status ' + outcome.status);
      assert.ok(outcome.sent < 150, 'the server answered before the whole body was sent (sent ' + outcome.sent + ' of ' + TOTAL + ' MB)');
      ok('an upload over the 100 MB cap is answered with 413 as soon as the cap is passed, without reading the rest');

      // oversized manual page upload (> 15 MB) is also rejected early via shared readRawCapped
      const MP_TOTAL = 24;
      const mpOutcome = await new Promise((resolve) => {
        let sent = 0, status = null, done = false;
        const finish = () => { if (!done) { done = true; resolve({ sent, status }); } };
        const r = http.request({ host: '127.0.0.1', port, path: '/api/manual-pages?school=test&url=https://example.edu&name=big.html', method: 'POST', headers: { 'x-dashboard': '1', 'content-type': 'text/html', 'content-length': MP_TOTAL * 1024 * 1024 } }, (res) => { status = res.statusCode; res.resume(); res.on('end', finish); });
        r.on('error', finish);
        (function pump() { if (done || sent >= MP_TOTAL) { if (sent >= MP_TOTAL) r.end(); return; } sent++; if (r.write(MB)) setImmediate(pump); else r.once('drain', pump); })();
        setTimeout(finish, 30000);
      });
      assert.strictEqual(mpOutcome.status, 413, 'manual-pages status ' + mpOutcome.status);
      ok('an oversized manual page upload (> 15 MB) is rejected immediately with 413');
    } finally { child.kill(); }

    // ------------------------------------------------------------------------------------------ 2026-12-18 audit fixes
    // #2 multi-label public suffixes in baseDomain
    assert.strictEqual(baseDomain('school.k12.ca.us'), 'school.k12.ca.us');
    assert.strictEqual(baseDomain('sub.school.k12.ca.us'), 'school.k12.ca.us');
    assert.strictEqual(baseDomain('school.pvt.k12.ca.us'), 'school.pvt.k12.ca.us');
    assert.strictEqual(baseDomain('stmarys.bham.sch.uk'), 'stmarys.bham.sch.uk');
    assert.strictEqual(baseDomain('sub.stmarys.bham.sch.uk'), 'stmarys.bham.sch.uk');
    assert.strictEqual(baseDomain('arden.nsw.edu.au'), 'arden.nsw.edu.au');
    assert.strictEqual(baseDomain('school.co.uk'), 'school.co.uk');
    assert.strictEqual(baseDomain('sub.school.co.uk'), 'school.co.uk');
    assert.strictEqual(baseDomain('www.example.com.'), 'example.com');
    ok('baseDomain handles k12.<st>.us, pvt.k12.<st>.us, *.sch.uk, <state>.edu.au, and co.uk');

    // #3 resolvePublicUrl returns pinned address & rejects mixed private/public DNS answers; proxy pins to resolved IP
    const pubDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const rPub = await resolvePublicUrl('https://school.example.edu/admissions', pubDns);
    assert.strictEqual(rPub.address, '93.184.216.34');
    assert.strictEqual(rPub.family, 4);
    await assert.rejects(() => resolvePublicUrl('https://dual.example.edu/', async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]), /private IP/i);
    const pinOrigin = http.createServer((req, res) => res.end('pinned-ok:' + req.headers.host));
    const pinPort = await listen(pinOrigin);
    const pinProxy = await startFilteringProxy(null, async (u) => ({ url: new URL(u), address: '127.0.0.1', family: 4 }));
    const pinRes = await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: pinProxy.port, path: `http://rebind.invalid:${pinPort}/test`, method: 'GET', headers: { host: `rebind.invalid:${pinPort}` } }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
      r.on('error', reject); r.end();
    });
    assert.strictEqual(pinRes.status, 200);
    assert.strictEqual(pinRes.body, `pinned-ok:rebind.invalid:${pinPort}`);
    pinProxy.close(); pinOrigin.close();
    ok('resolvePublicUrl and startFilteringProxy pin connections to the validated IP (preventing DNS rebinding)');

    // #4 xlsx-lean refuses zip entries inflating past 64 MB
    const xlsxDir = path.join(tmp, 'xlsx');
    fs.mkdirSync(xlsxDir, { recursive: true });
    const bombXlsx = new JSZip();
    bombXlsx.file('xl/workbook.xml', '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>');
    bombXlsx.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
    bombXlsx.file('xl/worksheets/sheet1.xml', Buffer.alloc(66 * 1024 * 1024, 32));
    const bombXlsxPath = path.join(xlsxDir, 'bomb.xlsx');
    fs.writeFileSync(bombXlsxPath, await bombXlsx.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    await assert.rejects(() => loadWorkbookLean(bombXlsxPath), /64 MB/);
    ok('xlsx-lean refuses workbook XML entries that unpack past 64 MB');

    // #5 slack.sendTest -> recordStatus preserves webhook config (and restricts mode on POSIX)
    const slackFile = path.join(tmp, 'slack-config.json');
    const slack = createSlack({ file: slackFile, env: {}, fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'ok' }) });
    slack.save({ webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX', notifyOn: 'all' });
    await slack.sendTest();
    assert.ok(slack.load().lastSentAt);
    assert.ok(slack.load().webhookUrl.includes('hooks.slack.com'));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(slackFile).mode & 0o077, 0);
    ok('slack.sendTest (recordStatus) updates config safely without dropping the webhook URL');

    // #8 & #19 results-package compares timestamps numerically, not lexically ('.500Z' beats 'Z')
    const tsDir = path.join(tmp, 'ts-results');
    await importPackage(await pack([['results/ts-school.json', JSON.stringify(result('ts-school', '2026-12-01T12:00:00Z'))]]), { resultsDir: tsDir });
    const tsNewer = await importPackage(await pack([['results/ts-school.json', JSON.stringify(result('ts-school', '2026-12-01T12:00:00.500Z'))]]), { resultsDir: tsDir });
    assert.strictEqual(tsNewer.updated, 1, 'fractional milliseconds must be treated as newer than whole-second Z');
    const tsSame = await importPackage(await pack([['results/ts-school.json', JSON.stringify(result('ts-school', '2026-12-01T12:00:00.500+00:00'))]]), { resultsDir: tsDir });
    assert.strictEqual(tsSame.same, 1, 'equivalent UTC offsets must be treated as equal');
    ok('results-package compares scrapedAt timestamps numerically');

    // #11 settings.save leaves no temp files behind
    const setDir = path.join(tmp, 'settings');
    const settings = createSettings(path.join(setDir, 'settings.json'), {});
    settings.save({ monthlyCapUsd: 25 });
    assert.deepStrictEqual(fs.readdirSync(setDir).filter((f) => /\.tmp$/.test(f)), []);
    assert.strictEqual(settings.publicView().monthlyCapUsd, 25);
    ok('settings.save uses writeJson and leaves no temp files');

    // #16 shared filterSchoolsByStatus
    const sampleSchools = [
      { id: 'a', status: 'ok', wrongSite: false, changesCount: 2, fills: 1, differs: 0 },
      { id: 'b', status: 'blocked', wrongSite: false, changesCount: 0, fills: 0, differs: 1 },
      { id: 'c', status: 'ok', wrongSite: true, changesCount: 0, fills: 0, differs: 0 },
      { id: 'd', status: 'not-scraped', wrongSite: false, changesCount: 0, fills: 0, differs: 0 },
    ];
    assert.deepStrictEqual(filterSchoolsByStatus(sampleSchools, 'problem').map((s) => s.id), ['b', 'c']);
    assert.deepStrictEqual(filterSchoolsByStatus(sampleSchools, 'updated').map((s) => s.id), ['a']);
    assert.deepStrictEqual(filterSchoolsByStatus(sampleSchools, 'fills').map((s) => s.id), ['a']);
    assert.deepStrictEqual(filterSchoolsByStatus(sampleSchools, 'differs').map((s) => s.id), ['b']);
    assert.deepStrictEqual(filterSchoolsByStatus(sampleSchools, 'blocked').map((s) => s.id), ['b']);
    ok('filterSchoolsByStatus matches problem, updated, fills, differs, and exact statuses');

    // #18 usage ledger monthly cache stays in sync across record() and external appends
    const ledgerFile = path.join(tmp, 'usage.jsonl');
    const ledger = createLedger(ledgerFile);
    const dec = new Date('2026-12-10T00:00:00Z');
    assert.strictEqual(ledger.monthSpend(dec), 0);
    ledger.record({ at: '2026-12-10T12:00:00Z', cost: 1.25 });
    assert.strictEqual(ledger.monthSpend(dec), 1.25);
    fs.appendFileSync(ledgerFile, JSON.stringify({ at: '2026-12-11T12:00:00Z', cost: 0.75 }) + '\n', 'utf8');
    assert.strictEqual(ledger.monthSpend(dec), 2);
    ok('usage ledger caches monthly totals and invalidates on external append');

    // #20 removeSchool cleans exports.json and verification.json entries for removed school
    const slData = path.join(tmp, 'sl-data');
    fs.mkdirSync(path.join(slData, 'results'), { recursive: true });
    writeJson(path.join(slData, 'schools.json'), { schools: [{ id: 'gone-school', name: 'Gone School', addedByHand: true }, { id: 'keep-school', name: 'Keep School' }] });
    writeJson(path.join(slData, 'added-schools.json'), [{ id: 'gone-school', name: 'Gone School', addedByHand: true }]);
    writeJson(path.join(slData, 'results', 'gone-school.json'), { id: 'gone-school', status: 'ok' });
    writeJson(path.join(slData, 'exports.json'), { 'gone-school': { at: '2026-12-01' }, 'keep-school': { at: '2026-12-01' } });
    writeJson(path.join(slData, 'verification.json'), { version: 1, checks: { 'gone-school|tuition': { verdict: 'correct' }, 'keep-school|tuition': { verdict: 'correct' } } });
    const slCheck = spawn(process.execPath, ['-e', `require('./src/lib/school-list').removeSchool('gone-school');`], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: slData } });
    await new Promise((resolve, reject) => slCheck.on('exit', (code) => code === 0 ? resolve() : reject(new Error('removeSchool exited ' + code))));
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(slData, 'exports.json'), 'utf8'))), ['keep-school']);
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(slData, 'verification.json'), 'utf8')).checks), ['keep-school|tuition']);
    ok('removeSchool cleans removed school entries from exports.json and verification.json');

    // import-workbook.js end-to-end staging, summary output, and cleanup
    const impData = path.join(tmp, 'imp-data');
    const impFile = path.join(tmp, 'mini-sheet.xlsx');
    const miniWb = new ExcelJS.Workbook();
    const tws = miniWb.addWorksheet('Master Template');
    tws.getCell(1, 1).value = 'Tuition';
    tws.getCell(2, 1).value = 'Grades';
    const lws = miniWb.addWorksheet('PSTP Schools');
    lws.getRow(1).values = ['Tier', 'School', 'Region', 'Website'];
    lws.getRow(2).values = [1, 'Example School', 'CA', 'https://example.edu'];
    const sws = miniWb.addWorksheet('Example School');
    sws.getCell(1, 2).value = 'Example School';
    sws.getCell(1, 3).value = 'https://example.edu';
    sws.getCell(2, 1).value = 'Tuition';
    sws.getCell(2, 2).value = '$50,000';
    await miniWb.xlsx.writeFile(impFile);
    let impOut = '', impErr = '';
    const impProc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'import-workbook.js'), impFile], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: impData } });
    impProc.stdout.on('data', (d) => { impOut += d; });
    impProc.stderr.on('data', (d) => { impErr += d; });
    const impCode = await new Promise((resolve) => impProc.on('exit', resolve));
    assert.strictEqual(impCode, 0, 'import-workbook failed: ' + impErr + impOut);
    assert.ok(impOut.includes('Schools in "PSTP Schools": 1'), 'summary line printed cleanly: ' + impOut);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(impData, 'schools.json'), 'utf8')).schools[0].id, 'example-school');
    assert.ok(fs.existsSync(path.join(impData, 'template.json')) && fs.existsSync(path.join(impData, 'sheet', 'example-school.json')));
    assert.deepStrictEqual(fs.readdirSync(impData).filter((f) => /\.import-stage-|\.bak-/.test(f)), [], 'no staging or backup leftovers');
    ok('import-workbook.js imports atomically, prints its summary without scoping errors, and cleans up temp directories');

    console.log(`\n${passed} checks passed.`);
  } catch (e) {
    console.error('\nFAILED:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    setTimeout(() => process.exit(process.exitCode || 0), 100);
  }
})();

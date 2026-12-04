// Mac Android Transfer: browse an Android phone over USB or Wi-Fi (adb) and copy files both ways at original quality.
// Run: node server.ts  → http://127.0.0.1:4600
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { startReceiver, macName, type Transfer } from './quickshare.ts';
import { startPhonePage, listShared, receiveInto, cleanName } from './phone-page.ts';

const run = promisify(execFile);
const PORT = 4600;
const HOST = '127.0.0.1';
const DEST = path.join(os.homedir(), 'Downloads', 'From Phone');
const CACHE = path.join(os.homedir(), 'Library', 'Caches', 'phone-transfer');
const bin = (name: string) => [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`].find(fs.existsSync) ?? name;
const ADB = bin('adb');
const FFMPEG = bin('ffmpeg');

const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|bmp|dng)$/i;
const VIDEO = /\.(mp4|mov|3gp|mkv|webm|avi|m4v)$/i;
const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', '3gp': 'video/3gpp',
  pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', txt: 'text/plain; charset=utf-8',
};

/** Single-quote a string for the phone's shell. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Only allow paths inside the phone's shared storage. */
export function phonePath(p: string | null): string {
  const n = path.posix.normalize(p || '/sdcard').replace(/\/+$/, '') || '/';
  if (!/^\/(sdcard|storage)(\/|$)/.test(n)) throw new Error('Path outside phone storage');
  return n;
}

/** Parse `stat -c '%F|%s|%Y|%n'` output. */
export function parseStat(out: string) {
  return out.split(/\r?\n/).filter(Boolean).map((line) => {
    const [type, size, mtime, ...rest] = line.split('|');
    return { name: rest.join('|'), dir: type === 'directory', size: Number(size), mtime: Number(mtime) };
  }).filter((e) => e.name && e.name !== '*' && !e.name.startsWith('.'));
}

/** "a.jpg" → "a (1).jpg" until `exists` says no. */
export async function freeName(name: string, exists: (n: string) => boolean | Promise<boolean>) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let i = 1; await exists(candidate); i++) candidate = `${base} (${i})${ext}`;
  return candidate;
}

// The phone in use. When it shows up twice (USB and Wi-Fi), every command must name one.
let serial = '';
const A = (...args: string[]) => (serial ? ['-s', serial, ...args] : args);
const shell = async (cmd: string) => (await run(ADB, A('shell', cmd), { maxBuffer: 64 * 1024 * 1024 })).stdout;

/** Parse `adb devices -l`. Wi-Fi devices have an address (ip:port) or a wireless-debugging name as serial. */
export function parseDevices(out: string) {
  return out.split('\n').slice(1).filter((l) => l.trim()).map((l) => {
    const [id, state] = l.trim().split(/\s+/);
    return { serial: id, state, wifi: /:\d+$|_adb-tls-connect/.test(id), model: (/model:(\S+)/.exec(l)?.[1] ?? 'Android phone').replace(/_/g, ' ') };
  });
}

const WIFI_FILE = path.join(CACHE, 'wifi-address.txt');
let lastReconnect = 0;

async function device() {
  let list = parseDevices((await run(ADB, ['devices', '-l'])).stdout);
  // No phone: quietly try Wi-Fi, at most every 10 s. Paired phones (Wireless debugging) announce
  // themselves on the network; phones switched with "Go wireless" are at the saved address.
  if (!list.some((d) => d.state === 'device') && Date.now() - lastReconnect > 10_000) {
    lastReconnect = Date.now();
    const targets = await wifiTargets();
    for (const t of targets) await run(ADB, ['connect', t], { timeout: 5000 }).catch(() => {});
    if (targets.length) list = parseDevices((await run(ADB, ['devices', '-l'])).stdout);
  }
  const ready = list.filter((d) => d.state === 'device');
  const pick = ready.find((d) => !d.wifi) ?? ready[0]; // the cable is faster, so prefer it
  serial = pick?.serial ?? '';
  if (pick) return { state: 'ready', model: pick.model, via: pick.wifi ? 'wifi' : 'usb', wifiReady: ready.some((d) => d.wifi) };
  if (list.some((d) => d.state === 'unauthorized')) return { state: 'unauthorized' };
  return { state: 'none' };
}

/** Addresses worth trying: phones announcing Wireless debugging, plus the saved "Go wireless" address. */
async function wifiTargets() {
  const { stdout } = await run(ADB, ['mdns', 'services'], { timeout: 5000 }).catch(() => ({ stdout: '' }));
  const found = parseMdns(stdout);
  if (fs.existsSync(WIFI_FILE)) found.push(fs.readFileSync(WIFI_FILE, 'utf8').trim());
  return found;
}

/** `adb mdns services` → ip:port of phones offering a Wireless debugging connection. */
export function parseMdns(out: string) {
  return [...out.matchAll(/_adb-tls-connect\._tcp\.?\s+(\d+\.\d+\.\d+\.\d+:\d+)/g)].map((m) => m[1]);
}

/** Pair with a phone using Android 11+ Wireless debugging ("Pair device with pairing code"). No cable needed. */
async function pairWifi(address: string, code: string) {
  if (!/^\d+\.\d+\.\d+\.\d+:\d+$/.test(address)) throw new Error('Type the IP address and port exactly as the phone shows it, like 192.168.1.5:37123');
  if (!/^\d{6}$/.test(code)) throw new Error('The pairing code is the 6 digits shown on the phone.');
  const { stdout } = await run(ADB, ['pair', address, code], { timeout: 15000 }).catch((e) => ({ stdout: String(e.stdout ?? '') }));
  if (!/Successfully paired/i.test(stdout)) throw new Error('Pairing failed. Check the code and try again. A new code appears each time you open the pairing screen.');
  lastReconnect = 0; // connect on the next status check
  for (let i = 0; i < 5; i++) { // the phone announces its connection port a moment after pairing
    await new Promise((r) => setTimeout(r, 1500));
    for (const t of await wifiTargets()) {
      const r = await run(ADB, ['connect', t], { timeout: 5000 }).catch(() => ({ stdout: '' }));
      if (/connected to/.test(r.stdout)) return { address: t };
    }
  }
  return { address: null }; // paired; the phone should connect on its own shortly
}

/** Switch the USB-connected phone to adb over Wi-Fi, so the cable can be unplugged. */
async function enableWifi() {
  const out = await shell('ip -f inet addr show wlan0');
  const ip = /inet (\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (!ip) throw new Error('Phone is not on Wi-Fi. Connect it to the same Wi-Fi as this Mac.');
  await run(ADB, A('tcpip', '5555'));
  const address = `${ip}:5555`;
  for (let i = 0; i < 5; i++) { // the phone's adb restarts in tcpip mode; give it a moment
    await new Promise((r) => setTimeout(r, 1500));
    const { stdout } = await run(ADB, ['connect', address], { timeout: 5000 }).catch(() => ({ stdout: '' }));
    if (/connected to/.test(stdout)) {
      fs.mkdirSync(CACHE, { recursive: true });
      fs.writeFileSync(WIFI_FILE, address);
      return { address };
    }
  }
  throw new Error(`Could not reach the phone at ${address}. Is this Mac on the same Wi-Fi?`);
}

async function list(dir: string) {
  const out = await shell(`cd ${q(dir)} && stat -L -c '%F|%s|%Y|%n' * 2>/dev/null; true`);
  return parseStat(out).map((e) => ({ ...e, kind: e.dir ? 'dir' : IMAGE.test(e.name) ? 'image' : VIDEO.test(e.name) ? 'video' : 'file' }));
}

async function thumb(p: string, mtime: string): Promise<string> {
  fs.mkdirSync(CACHE, { recursive: true });
  const key = crypto.createHash('sha1').update(`${p}|${mtime}|600`).digest('hex');
  const out = path.join(CACHE, `${key}.jpg`);
  if (fs.existsSync(out)) return out;
  const tmp = path.join(CACHE, `${key}.${crypto.randomUUID()}.jpg`);
  if (VIDEO.test(p)) {
    // ffmpeg reads the video through our own range endpoint, so only the needed bytes cross the cable.
    const url = `http://${HOST}:${PORT}/api/raw?path=${encodeURIComponent(p)}`;
    await run(FFMPEG, ['-v', 'error', '-ss', '0.5', '-i', url, '-frames:v', '1', '-vf', 'scale=600:-2', '-y', tmp]);
  } else {
    const src = `${tmp}${path.extname(p)}`;
    try {
      await run(ADB, A('pull', p, src));
      await run('sips', ['-s', 'format', 'jpeg', '-Z', '600', src, '--out', tmp]);
    } finally { fs.rmSync(src, { force: true }); }
  }
  fs.renameSync(tmp, out);
  return out;
}

async function raw(req: http.IncomingMessage, res: http.ServerResponse, p: string) {
  const size = Number((await shell(`stat -L -c %s ${q(p)}`)).trim());
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
  let start = 0, end = size - 1;
  if (m) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); }
    else if (m[2]) start = Math.max(0, size - +m[2]);
  }
  if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
  const ext = path.extname(p).slice(1).toLowerCase();
  res.writeHead(m ? 206 : 200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });
  const cmd = start === 0 && end === size - 1 ? `cat ${q(p)}`
    : `dd if=${q(p)} bs=65536 iflag=skip_bytes,count_bytes skip=${start} count=${end - start + 1} 2>/dev/null`;
  const child = spawn(ADB, A('exec-out', cmd));
  child.stdout.pipe(res);
  res.on('close', () => child.kill());
}

async function pull(p: string) {
  fs.mkdirSync(DEST, { recursive: true });
  const name = await freeName(path.posix.basename(p), (n) => fs.existsSync(path.join(DEST, n)));
  await run(ADB, A('pull', '-a', p, path.join(DEST, name)), { maxBuffer: 64 * 1024 * 1024 });
  return name;
}

// Fragmented MP4s (e.g. from Pexels) store duration 0 in the header, so Android's Gallery shows 00:00.
// Rewrite them as a normal MP4: streams copied as-is, no re-encode, no quality loss.
// shortcut: only looks for the fragment marker in the first 4 MB, which is where the header sits in these files.
export async function unfragment(file: string, name: string): Promise<string> {
  if (!/\.(mp4|m4v|mov)$/i.test(name)) return file;
  const head = Buffer.alloc(4 << 20);
  const fd = fs.openSync(file, 'r');
  const n = fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  if (!head.subarray(0, n).includes('mvex')) return file;
  const out = `${file}.mp4`;
  try {
    await run(FFMPEG, ['-v', 'error', '-i', file, '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-y', out]);
    return out;
  } catch {
    fs.rmSync(out, { force: true });
    return file; // send the original rather than fail
  }
}

async function push(req: http.IncomingMessage, dir: string, rawName: string) {
  const clean = path.basename(rawName || '');
  if (!clean || clean.startsWith('.')) throw new Error('Bad file name');
  const tmp = path.join(os.tmpdir(), `phone-transfer-${crypto.randomUUID()}`);
  try {
    await pipeline(req, fs.createWriteStream(tmp));
    const name = await freeName(clean, async (n) => (await shell(`[ -e ${q(`${dir}/${n}`)} ] && echo y; true`)).trim() === 'y');
    const target = `${dir}/${name}`;
    await run(ADB, A('push', await unfragment(tmp, clean), target), { maxBuffer: 64 * 1024 * 1024 });
    // Ask the phone to index it so it shows up in Gallery right away.
    // The scanner ignores the /sdcard alias; it needs the real path.
    const real = target.replace(/^\/sdcard(?=\/)/, '/storage/emulated/0');
    await shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${q(`file://${real}`)} >/dev/null 2>&1; true`);
    return name;
  } finally { fs.rmSync(tmp, { force: true }); fs.rmSync(`${tmp}.mp4`, { force: true }); }
}

// Files sent from the phone's Share sheet. Kept for 10 minutes after they finish so the page can show the result.
const SHARE_DIR = path.join(CACHE, 'shared');
let phonePage: ReturnType<typeof startPhonePage> | undefined;
const incoming = new Map<string, Transfer>();
const MAC_NAME = macName();
const publicTransfer = (t: Transfer) => ({
  id: t.id, from: t.from, pin: t.pin, state: t.state, error: t.error, text: t.text,
  files: t.files.map((f) => ({ name: f.name, size: f.size, received: f.received, path: f.path })),
});
const dialogs = new Map<string, ReturnType<typeof spawn>>();
/** AppleScript string literal; names come from the phone, so drop control characters and escape quotes. */
export const asString = (s: string) => `"${s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["\\]/g, '\\$&')}"`;

/** A native Accept / Decline window, so the transfer can be answered without the app page open. */
function askOnMac(t: Transfer) {
  const what = t.files.length ? `${t.files.length} file${t.files.length > 1 ? 's' : ''}` : 'a link or text';
  const lines = [
    `${t.from} wants to send ${what}.`, '', `PIN: ${t.pin} (check your phone shows the same)`, '',
    ...t.files.slice(0, 6).map((f) => `• ${f.name} (${(f.size / 1048576).toFixed(1)} MB)`),
    ...(t.files.length > 6 ? [`…and ${t.files.length - 6} more`] : []),
  ];
  const child = spawn('osascript', [
    '-e', 'tell me to activate',
    '-e', `display dialog ${lines.map(asString).join(' & return & ')} with title "Mac Android Transfer" buttons {"Decline", "Accept"} default button "Accept" with icon note giving up after 110`,
  ]);
  dialogs.set(t.id, child);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', () => {
    dialogs.delete(t.id);
    if (t.state !== 'waiting') return; // already answered in the app page
    if (/button returned:Accept/.test(out)) t.accept();
    else if (/button returned:Decline/.test(out)) t.decline();
  });
}

function onIncoming(t: Transfer) {
  if (!incoming.has(t.id)) {
    incoming.set(t.id, t);
    if (t.state === 'waiting') askOnMac(t);
  }
  if (t.state !== 'waiting') { dialogs.get(t.id)?.kill(); dialogs.delete(t.id); }
  if (t.state !== 'waiting' && t.state !== 'receiving') setTimeout(() => incoming.delete(t.id), 10 * 60_000).unref();
}

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  // Block other websites / DNS rebinding from driving the phone.
  const allowed = [`${HOST}:${PORT}`, `localhost:${PORT}`];
  if (!allowed.includes(req.headers.host ?? '') || (req.headers.origin && !allowed.some((a) => req.headers.origin === `http://${a}`))) {
    return json(res, 403, { error: 'Forbidden' });
  }
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(new URL('./index.html', import.meta.url)).pipe(res);
    }
    if (url.pathname === '/api/device') return json(res, 200, { ...(await device()), dest: DEST, macName: MAC_NAME });
    if (url.pathname === '/api/ls') return json(res, 200, await list(phonePath(url.searchParams.get('path'))));
    if (url.pathname === '/api/thumb') {
      const file = await thumb(phonePath(url.searchParams.get('path')), url.searchParams.get('m') ?? '');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000' });
      return fs.createReadStream(file).pipe(res);
    }
    if (url.pathname === '/api/raw') return await raw(req, res, phonePath(url.searchParams.get('path')));
    if (req.method === 'POST' && url.pathname === '/api/pull') return json(res, 200, { name: await pull(phonePath(url.searchParams.get('path'))) });
    if (req.method === 'PUT' && url.pathname === '/api/push') {
      return json(res, 200, { name: await push(req, phonePath(url.searchParams.get('dir')), url.searchParams.get('name') ?? '') });
    }
    if (req.method === 'POST' && url.pathname === '/api/wifi') return json(res, 200, await enableWifi());
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      return json(res, 200, await pairWifi(url.searchParams.get('address') ?? '', url.searchParams.get('code') ?? ''));
    }
    if (url.pathname === '/api/lan') return json(res, 200, { macName: MAC_NAME, ...(phonePage ? await phonePage.link() : { url: null }) });
    if (url.pathname === '/api/shared') return json(res, 200, listShared(SHARE_DIR));
    if (req.method === 'PUT' && url.pathname === '/api/share') return json(res, 200, { name: await receiveInto(req, SHARE_DIR, url.searchParams.get('name') ?? '') });
    if (req.method === 'POST' && url.pathname === '/api/unshare') {
      const name = cleanName(url.searchParams.get('name') ?? '');
      if (name) fs.rmSync(path.join(SHARE_DIR, name), { force: true });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/incoming') return json(res, 200, [...incoming.values()].map(publicTransfer));
    if (req.method === 'POST' && url.pathname === '/api/incoming/answer') {
      const t = incoming.get(url.searchParams.get('id') ?? '');
      if (!t) return json(res, 404, { error: 'That transfer is no longer waiting.' });
      url.searchParams.get('accept') === '1' ? t.accept() : t.decline();
      return json(res, 200, publicTransfer(t));
    }
    if (req.method === 'POST' && url.pathname === '/api/open') {
      fs.mkdirSync(DEST, { recursive: true });
      spawn('open', [DEST]);
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: (err as Error).message });
    else res.destroy();
  }
});

if (import.meta.main) {
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EADDRINUSE') throw err;
    if (!process.env.NO_BROWSER) spawn('open', [`http://${HOST}:${PORT}`]); // already running: just open the page
  });
  server.listen(PORT, HOST, () => {
    startReceiver({ dest: DEST, onUpdate: onIncoming });
    phonePage = startPhonePage({ dest: DEST, shareDir: SHARE_DIR, page: new URL('./phone.html', import.meta.url), macName: MAC_NAME });
    console.log(`Mac Android Transfer running at http://${HOST}:${PORT}  (close this window to stop)`);
    if (!process.env.NO_BROWSER) spawn('open', [`http://${HOST}:${PORT}`]); // the Mac app shows its own window
  });
}

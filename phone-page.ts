// A page any phone (Android or iPhone) opens from a QR code: send files to the Mac, download files the Mac shares.
// No app and no developer options. Served on the Wi-Fi, locked by a secret key carried in the QR link.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
export const LAN_PORT = 4601;

/** The Mac's Wi-Fi / Ethernet IPv4 address, preferring the built-in Wi-Fi (en0). */
export function lanAddress(): string | undefined {
  const ifs = os.networkInterfaces();
  const pick = (name: string) => ifs[name]?.find((a) => a.family === 'IPv4' && !a.internal)?.address;
  return pick('en0') ?? Object.keys(ifs).filter((n) => /^en\d/.test(n)).map(pick).find(Boolean);
}

/** A name safe to use in our folders: no path parts, no leading dots. */
export const cleanName = (n: string) => path.basename(n || '').replace(/^\.+/, '').replace(/[\u0000-\u001f]/g, '').slice(0, 200);

export function uniquePath(dir: string, name: string) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

/** Stream a request body into dir under a free name; a half-written file is removed on failure. */
export async function receiveInto(req: http.IncomingMessage, dir: string, rawName: string) {
  const name = cleanName(rawName);
  if (!name) throw new Error('Bad file name');
  fs.mkdirSync(dir, { recursive: true });
  const target = uniquePath(dir, name), part = `${target}.part`;
  try {
    await pipeline(req, fs.createWriteStream(part, { flags: 'wx' }));
    fs.renameSync(part, target);
    return path.basename(target);
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }
}

export function listShared(shareDir: string) {
  fs.mkdirSync(shareDir, { recursive: true });
  return fs.readdirSync(shareDir).filter((n) => !n.startsWith('.') && !n.endsWith('.part'))
    .map((name) => { const s = fs.statSync(path.join(shareDir, name)); return { name, size: s.size, mtime: s.mtimeMs }; })
    .sort((a, b) => b.mtime - a.mtime);
}

async function qrPng(text: string, out: string) {
  const script = `ObjC.import('CoreImage'); ObjC.import('AppKit');
function run(argv) {
  const f = $.CIFilter.filterWithName('CIQRCodeGenerator');
  f.setValueForKey($(argv[0]).dataUsingEncoding($.NSUTF8StringEncoding), 'inputMessage');
  f.setValueForKey($('M'), 'inputCorrectionLevel');
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(f.outputImage);
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(argv[1], true);
}`;
  await run('osascript', ['-l', 'JavaScript', '-e', script, text, out]);
}

export function startPhonePage(opts: { dest: string; shareDir: string; page: URL; macName: string }) {
  const key = crypto.randomBytes(16).toString('base64url'); // new each start, so old QR codes stop working
  const keyBuf = Buffer.from(key);
  const okKey = (k: string | null) => !!k && k.length === key.length && crypto.timingSafeEqual(Buffer.from(k), keyBuf);
  fs.rmSync(opts.shareDir, { recursive: true, force: true }); // shared copies don't outlive the app
  fs.mkdirSync(opts.shareDir, { recursive: true });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://phone');
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!okKey(url.searchParams.get('k'))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('This link has expired. Scan the QR code on the Mac again.');
    }
    try {
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        return fs.createReadStream(opts.page).pipe(res);
      }
      if (url.pathname === '/info') return send(200, { mac: opts.macName });
      if (url.pathname === '/files') return send(200, listShared(opts.shareDir));
      if (url.pathname === '/file') {
        const name = cleanName(url.searchParams.get('name') ?? '');
        const file = path.join(opts.shareDir, name);
        if (!name || !fs.existsSync(file)) return send(404, { error: 'That file is no longer shared.' });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        });
        return fs.createReadStream(file).pipe(res);
      }
      if (req.method === 'PUT' && url.pathname === '/upload') {
        return send(200, { name: await receiveInto(req, opts.dest, url.searchParams.get('name') ?? '') });
      }
      send(404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) send(500, { error: (err as Error).message }); else res.destroy();
    }
  });
  server.listen(LAN_PORT, '0.0.0.0');

  const qrFile = path.join(os.tmpdir(), `phone-page-qr-${process.pid}.png`);
  let lastUrl = '';
  return {
    /** Current link and QR code; rebuilt when the Mac's Wi-Fi address changes. */
    async link() {
      const ip = lanAddress();
      if (!ip) return { url: null, qr: null };
      const url = `http://${ip}:${LAN_PORT}/?k=${key}`;
      if (url !== lastUrl) { await qrPng(url, qrFile); lastUrl = url; }
      return { url, qr: `data:image/png;base64,${fs.readFileSync(qrFile).toString('base64')}` };
    },
  };
}

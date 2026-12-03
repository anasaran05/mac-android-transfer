// Receive files sent from an Android phone's Share sheet (Quick Share / Nearby Share), over Wi-Fi.
// Our own implementation of the open protocol: message formats from Google's Apache-2.0 Nearby protos,
// flow cross-checked against NearDrop's public notes. Node built-ins only; mDNS via macOS's dns-sd.
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

// ---------- minimal protobuf ----------
type Field = [number, Buffer | string | number | bigint | boolean | undefined];

function varint(v: bigint): Buffer {
  const out: number[] = [];
  let x = BigInt.asUintN(64, v);
  do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; out.push(b); } while (x);
  return Buffer.from(out);
}

/** Encode fields in order. Buffers/strings are length-delimited, numbers/bools are varints. */
export function pb(...fields: Field[]): Buffer {
  const parts: Buffer[] = [];
  for (const [no, v] of fields) {
    if (v === undefined) continue;
    if (Buffer.isBuffer(v) || typeof v === 'string') {
      const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
      parts.push(varint(BigInt((no << 3) | 2)), varint(BigInt(b.length)), b);
    } else {
      parts.push(varint(BigInt(no << 3)), varint(typeof v === 'boolean' ? (v ? 1n : 0n) : BigInt(v)));
    }
  }
  return Buffer.concat(parts);
}

export type Msg = Map<number, (Buffer | bigint)[]>;

export function unpb(buf: Buffer): Msg {
  const m: Msg = new Map();
  let i = 0;
  const readVarint = () => {
    let r = 0n, s = 0n;
    for (;;) {
      if (i >= buf.length) throw new Error('truncated varint');
      const b = buf[i++];
      r |= BigInt(b & 0x7f) << s; s += 7n;
      if (!(b & 0x80)) return r;
    }
  };
  while (i < buf.length) {
    const key = Number(readVarint()), no = key >> 3, wt = key & 7;
    let v: Buffer | bigint;
    if (wt === 0) v = readVarint();
    else if (wt === 2) { const n = Number(readVarint()); if (i + n > buf.length) throw new Error('truncated field'); v = buf.subarray(i, i + n); i += n; }
    else if (wt === 1) { v = buf.subarray(i, i + 8); i += 8; }
    else if (wt === 5) { v = buf.subarray(i, i + 4); i += 4; }
    else throw new Error(`unsupported wire type ${wt}`);
    if (!m.has(no)) m.set(no, []);
    m.get(no)!.push(v);
  }
  return m;
}
const bytes = (m: Msg, no: number) => { const v = m.get(no)?.[0]; return Buffer.isBuffer(v) ? v : undefined; };
const msg = (m: Msg, no: number) => { const b = bytes(m, no); return b ? unpb(b) : undefined; };
const int = (m: Msg | undefined, no: number) => { const v = m?.get(no)?.[0]; return typeof v === 'bigint' ? BigInt.asIntN(64, v) : undefined; };
const all = (m: Msg, no: number) => (m.get(no) ?? []).filter(Buffer.isBuffer).map(unpb);

// ---------- protocol constants ----------
const FRAME = { CONNECTION_REQUEST: 1n, CONNECTION_RESPONSE: 2n, PAYLOAD_TRANSFER: 3n, KEEP_ALIVE: 5n, DISCONNECTION: 6n };
const SHARING = { INTRODUCTION: 1n, RESPONSE: 2n, PAIRED_KEY_ENCRYPTION: 3n, PAIRED_KEY_RESULT: 4n, CANCEL: 6n };
const UKEY = { CLIENT_INIT: 2n, SERVER_INIT: 3n, CLIENT_FINISH: 4n };
const P256_SHA512 = 100n;
const D2D_SALT = Buffer.from('82AA55A0D397F88346CA1CEE8D3909B95F13FA7DEB1D4AB38376B8256DA85510', 'hex');
const SM_SALT = crypto.createHash('sha256').update('SecureMessage').digest();
const MAX_FRAME = 5 * 1024 * 1024;

const hkdf = (ikm: Buffer, salt: Buffer | string, info: Buffer | string, n = 32) =>
  Buffer.from(crypto.hkdfSync('sha256', ikm, typeof salt === 'string' ? Buffer.from(salt) : salt, typeof info === 'string' ? Buffer.from(info) : info, n));

/** 4-digit PIN both devices show, from the UKEY2 auth string. */
export function pinFromAuth(auth: Buffer): string {
  let hash = 0, mult = 1;
  for (const b of auth) { hash = (hash + ((b << 24) >> 24) * mult) % 9973; mult = (mult * 31) % 9973; }
  return String(Math.abs(hash)).padStart(4, '0');
}

/** Keys from the ECDH secret and the two raw handshake messages. Server receives with client keys. */
export function deriveKeys(sharedX: Buffer, clientInit: Buffer, serverInit: Buffer) {
  const dhs = crypto.createHash('sha256').update(sharedX).digest();
  const info = Buffer.concat([clientInit, serverInit]);
  const auth = hkdf(dhs, 'UKEY2 v1 auth', info);
  const next = hkdf(dhs, 'UKEY2 v1 next', info);
  const client = hkdf(next, D2D_SALT, 'client'), server = hkdf(next, D2D_SALT, 'server');
  return {
    pin: pinFromAuth(auth),
    client: { enc: hkdf(client, SM_SALT, 'ENC:2'), mac: hkdf(client, SM_SALT, 'SIG:1') },
    server: { enc: hkdf(server, SM_SALT, 'ENC:2'), mac: hkdf(server, SM_SALT, 'SIG:1') },
  };
}

/** Big-endian two's-complement bytes, as Java's BigInteger writes them (leading 0x00 when the top bit is set). */
const signedBytes = (b: Buffer) => (b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const fixed32 = (b: Buffer) => (b.length > 32 ? b.subarray(b.length - 32) : Buffer.concat([Buffer.alloc(32 - b.length), b]));

// ---------- secure channel (AES-256-CBC + HMAC-SHA256, sequence-numbered) ----------
export class Channel {
  sendSeq = 0; recvSeq = 0;
  send: { enc: Buffer; mac: Buffer }; recv: { enc: Buffer; mac: Buffer };
  constructor(send: { enc: Buffer; mac: Buffer }, recv: { enc: Buffer; mac: Buffer }) { this.send = send; this.recv = recv; }

  seal(offlineFrame: Buffer): Buffer {
    const d2d = pb([1, offlineFrame], [2, ++this.sendSeq]);
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-cbc', this.send.enc, iv);
    const body = Buffer.concat([c.update(d2d), c.final()]);
    const header = pb([1, 1], [2, 2], [5, iv], [6, pb([1, 13], [2, 1])]);
    const hb = pb([1, header], [2, body]);
    return pb([1, hb], [2, crypto.createHmac('sha256', this.send.mac).update(hb).digest()]);
  }

  open(secureMessage: Buffer): Buffer {
    const sm = unpb(secureMessage);
    const hb = bytes(sm, 1), sig = bytes(sm, 2);
    if (!hb || !sig) throw new Error('bad secure message');
    const want = crypto.createHmac('sha256', this.recv.mac).update(hb).digest();
    if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) throw new Error('bad signature');
    const hbm = unpb(hb), header = msg(hbm, 1), body = bytes(hbm, 2);
    const iv = header && bytes(header, 5);
    if (!iv || !body) throw new Error('bad header');
    const d = crypto.createDecipheriv('aes-256-cbc', this.recv.enc, iv);
    const d2d = unpb(Buffer.concat([d.update(body), d.final()]));
    if (Number(int(d2d, 2)) !== ++this.recvSeq) throw new Error('bad sequence number');
    return bytes(d2d, 1) ?? Buffer.alloc(0);
  }
}

/** Frames carrying a sharing message: one data chunk, then an empty last chunk. */
export function bytesPayloadFrames(data: Buffer, id = crypto.randomBytes(8).readBigInt64BE()): Buffer[] {
  const header = pb([1, id], [2, 1], [3, data.length], [4, false]);
  const frame = (chunk: Buffer) => pb([1, 1], [2, pb([1, FRAME.PAYLOAD_TRANSFER], [4, pb([1, 1], [2, header], [3, chunk])])]);
  return [frame(pb([1, 0], [2, 0], [3, data])), frame(pb([1, 1], [2, data.length]))];
}

// ---------- incoming transfers, as the app sees them ----------
export type IncomingFile = { name: string; size: number; received: number; path?: string };
export type Transfer = {
  id: string; from: string; pin: string; files: IncomingFile[]; text?: string;
  state: 'waiting' | 'receiving' | 'done' | 'declined' | 'failed'; error?: string; started: number;
  accept(): void; decline(): void;
};

const uniquePath = (dir: string, name: string) => {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
};
const safeName = (n: string) => path.basename(n || 'file').replace(/^\.+/, '').slice(0, 200) || 'file';

function handleConnection(sock: net.Socket, dest: string, onUpdate: (t: Transfer) => void) {
  let state: 'request' | 'clientInit' | 'clientFinish' | 'response' | 'pairedKey' | 'pairedResult' | 'intro' | 'consent' | 'files' | 'closed' = 'request';
  let buf = Buffer.alloc(0);
  let ecdh: crypto.ECDH, commitment: Buffer | undefined, clientInitRaw: Buffer, serverInitRaw: Buffer;
  let chan: Channel | undefined, pin = '';
  let from = 'Android phone';
  const byteBuffers = new Map<bigint, Buffer[]>();
  const files = new Map<bigint, IncomingFile & { fd?: number }>();
  let textPayload: { id: bigint; isUrl: boolean } | undefined;
  let transfer: Transfer | undefined;

  const sendRaw = (b: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(b.length); sock.write(Buffer.concat([len, b])); };
  const sendSecure = (offlineFrame: Buffer) => sendRaw(chan!.seal(offlineFrame));
  const sendSharing = (frame: Buffer) => bytesPayloadFrames(pb([1, 1], [2, frame])).forEach(sendSecure);
  const disconnect = () => {
    if (state === 'closed') return;
    try { const f = pb([1, 1], [2, pb([1, FRAME.DISCONNECTION], [7, Buffer.alloc(0)])]); chan ? sendSecure(f) : sendRaw(f); } catch {}
    sock.end();
  };
  const finish = (s: Transfer['state'], error?: string) => {
    if (transfer && transfer.state !== 'done' && transfer.state !== 'declined') { transfer.state = s; transfer.error = error; onUpdate(transfer); }
  };
  const cleanupPartial = () => {
    for (const f of files.values()) {
      if (f.fd !== undefined) { fs.closeSync(f.fd); f.fd = undefined; if (f.path && f.received < f.size) fs.rmSync(f.path, { force: true }); }
    }
  };

  function onFrame(frame: Buffer) {
    switch (state) {
      case 'request': {
        const v1 = msg(unpb(frame), 2), req = v1 && msg(v1, 2);
        const info = req && bytes(req, 6);
        if (int(v1, 1) !== FRAME.CONNECTION_REQUEST || !info || info.length < 18) throw new Error('expected connection request');
        from = info.subarray(18, 18 + info[17]).toString('utf8') || from;
        state = 'clientInit';
        return;
      }
      case 'clientInit': {
        const m = unpb(frame);
        if (int(m, 1) !== UKEY.CLIENT_INIT) throw new Error('expected UKEY2 client init');
        const ci = unpb(bytes(m, 2)!);
        if (int(ci, 1) !== 1n || bytes(ci, 2)?.length !== 32) throw new Error('bad UKEY2 client init');
        commitment = all(ci, 3).find((c) => int(c, 1) === P256_SHA512)?.get(2)?.[0] as Buffer | undefined;
        if (!commitment || bytes(ci, 4)?.toString() !== 'AES_256_CBC-HMAC_SHA256') throw new Error('unsupported cipher');
        clientInitRaw = frame;
        ecdh = crypto.createECDH('prime256v1');
        const pub = ecdh.generateKeys(); // 0x04 | X | Y
        const key = pb([1, 1], [2, pb([1, signedBytes(pub.subarray(1, 33))], [2, signedBytes(pub.subarray(33, 65))])]);
        serverInitRaw = pb([1, UKEY.SERVER_INIT], [2, pb([1, 1], [2, crypto.randomBytes(32)], [3, P256_SHA512], [4, key])]);
        sendRaw(serverInitRaw);
        state = 'clientFinish';
        return;
      }
      case 'clientFinish': {
        const m = unpb(frame);
        if (int(m, 1) !== UKEY.CLIENT_FINISH) throw new Error('expected UKEY2 client finish');
        if (!crypto.createHash('sha512').update(frame).digest().equals(commitment!)) throw new Error('UKEY2 commitment mismatch');
        const gpk = unpb(bytes(unpb(bytes(m, 2)!), 1)!), ec = msg(gpk, 2);
        if (!ec) throw new Error('missing client key');
        const peer = Buffer.concat([Buffer.from([4]), fixed32(bytes(ec, 1)!), fixed32(bytes(ec, 2)!)]);
        const keys = deriveKeys(ecdh.computeSecret(peer), clientInitRaw, serverInitRaw);
        chan = new Channel(keys.server, keys.client);
        pin = keys.pin;
        state = 'response';
        return;
      }
      case 'response': {
        const v1 = msg(unpb(frame), 2);
        if (int(v1, 1) !== FRAME.CONNECTION_RESPONSE) return;
        sendRaw(pb([1, 1], [2, pb([1, FRAME.CONNECTION_RESPONSE], [3, pb([1, 0], [3, 1], [4, pb([1, 4])])])])); // accept, OS: Apple
        sendSharing(pb([1, SHARING.PAIRED_KEY_ENCRYPTION], [4, pb([1, crypto.randomBytes(72)], [2, crypto.randomBytes(6)])]));
        state = 'pairedKey';
        return;
      }
      default:
        onSecureFrame(chan!.open(frame));
    }
  }

  function onSecureFrame(offline: Buffer) {
    const v1 = msg(unpb(offline), 2);
    const type = int(v1, 1);
    if (type === FRAME.KEEP_ALIVE) return sendSecure(pb([1, 1], [2, pb([1, FRAME.KEEP_ALIVE], [6, pb([1, true])])]));
    if (type === FRAME.DISCONNECTION) return sock.end();
    if (type !== FRAME.PAYLOAD_TRANSFER) return; // e.g. bandwidth-upgrade offers: we stay on Wi-Fi LAN
    const pt = msg(v1!, 4)!, header = msg(pt, 2)!, chunk = msg(pt, 3)!;
    const id = int(header, 1)!, kind = int(header, 2), flags = Number(int(chunk, 1) ?? 0n), offset = Number(int(chunk, 2) ?? 0n);
    const body = bytes(chunk, 3) ?? Buffer.alloc(0);

    if (kind === 2n) { // FILE
      const f = files.get(id);
      if (!f || f.fd === undefined) throw new Error('unexpected file data');
      if (offset !== f.received || f.received + body.length > f.size) throw new Error('bad file chunk');
      if (body.length) { fs.writeSync(f.fd, body); f.received += body.length; onUpdate(transfer!); }
      if (flags & 1) {
        fs.closeSync(f.fd); f.fd = undefined;
        if ([...files.values()].every((x) => x.fd === undefined && x.received === x.size)) { finish('done'); disconnect(); }
      }
      return;
    }
    if (kind !== 1n) return; // BYTES; streams unsupported
    const total = Number(int(header, 3) ?? 0n);
    if (total > MAX_FRAME) throw new Error('payload too large');
    const parts = byteBuffers.get(id) ?? [];
    byteBuffers.set(id, parts);
    if (offset !== parts.reduce((n, p) => n + p.length, 0)) throw new Error('bad chunk offset');
    if (body.length) parts.push(Buffer.from(body));
    if (!(flags & 1)) return;
    byteBuffers.delete(id);
    const payload = Buffer.concat(parts);
    if (textPayload && id === textPayload.id) {
      const text = payload.toString('utf8');
      if (textPayload.isUrl && /^https?:\/\//i.test(text)) spawn('open', [text]);
      else fs.writeFileSync(uniquePath(dest, `Text ${new Date().toISOString().slice(0, 19).replace(/:/g, '.')}.txt`), text);
      transfer!.text = text; finish('done'); disconnect();
      return;
    }
    onSharingFrame(payload);
  }

  function onSharingFrame(payload: Buffer) {
    const v1 = msg(unpb(payload), 2);
    const type = int(v1, 1);
    if (type === SHARING.CANCEL) { finish('failed', 'The phone cancelled the transfer.'); return disconnect(); }
    if (state === 'pairedKey' && type === SHARING.PAIRED_KEY_ENCRYPTION) {
      sendSharing(pb([1, SHARING.PAIRED_KEY_RESULT], [5, pb([1, 3])])); // UNABLE: we don't do contact-based pairing
      state = 'pairedResult';
    } else if (state === 'pairedResult' && type === SHARING.PAIRED_KEY_RESULT) {
      state = 'intro';
    } else if (state === 'intro' && type === SHARING.INTRODUCTION) {
      const intro = msg(v1!, 2)!;
      const fileMeta = all(intro, 1), textMeta = all(intro, 2);
      for (const f of fileMeta) files.set(int(f, 3)!, { name: safeName(bytes(f, 1)?.toString('utf8') ?? 'file'), size: Number(int(f, 4) ?? 0n), received: 0 });
      if (!fileMeta.length && textMeta.length === 1) {
        const t = textMeta[0];
        textPayload = { id: int(t, 4)!, isUrl: int(t, 3) === 2n };
      } else if (!fileMeta.length) {
        sendSharing(pb([1, SHARING.RESPONSE], [3, pb([1, 4])])); // unsupported attachment type
        return disconnect();
      }
      state = 'consent';
      transfer = {
        id: crypto.randomUUID(), from, pin, started: Date.now(), state: 'waiting',
        files: [...files.values()],
        accept: () => {
          if (state !== 'consent') return;
          fs.mkdirSync(dest, { recursive: true });
          for (const f of files.values()) { f.path = uniquePath(dest, f.name); f.fd = fs.openSync(f.path, 'wx'); }
          state = 'files';
          transfer!.state = 'receiving'; onUpdate(transfer!);
          sendSharing(pb([1, SHARING.RESPONSE], [3, pb([1, 1])]));
        },
        decline: () => {
          if (state !== 'consent') return;
          transfer!.state = 'declined'; onUpdate(transfer!);
          sendSharing(pb([1, SHARING.RESPONSE], [3, pb([1, 2])]));
          disconnect();
        },
      };
      onUpdate(transfer);
    }
  }

  sock.setNoDelay(true);
  // Collect network chunks and join them once per complete frame, not on every chunk.
  const pending: Buffer[] = [];
  let have = 0, need = 4;
  sock.on('data', (chunk) => {
    pending.push(chunk); have += chunk.length;
    try {
      while (have >= need) {
        buf = pending.length === 1 ? pending[0] : Buffer.concat(pending, have);
        pending.length = 0;
        while (buf.length >= 4) {
          const n = buf.readUInt32BE(0);
          if (n > MAX_FRAME) throw new Error('frame too large');
          if (buf.length < 4 + n) break;
          const frame = buf.subarray(4, 4 + n);
          buf = buf.subarray(4 + n);
          onFrame(frame);
        }
        have = buf.length;
        need = buf.length >= 4 ? 4 + buf.readUInt32BE(0) : 4;
        if (have) pending.push(buf);
      }
    } catch (err) {
      finish('failed', (err as Error).message);
      sock.destroy();
    }
  });
  sock.on('close', () => {
    cleanupPartial();
    if (transfer?.state === 'waiting' || transfer?.state === 'receiving') finish('failed', 'The phone disconnected before the transfer finished.');
    state = 'closed';
  });
  sock.on('error', () => {});
}

// ---------- start: TCP listener + mDNS announcement ----------
/** The name phones see in their Share sheet: the Mac's own name from System Settings. */
export function macName() {
  try { return execFileSync('scutil', ['--get', 'ComputerName']).toString().trim() || 'Mac'; } catch { return 'Mac'; }
}

export function startReceiver(opts: { dest: string; onUpdate: (t: Transfer) => void }) {
  const server = net.createServer((sock) => handleConnection(sock, opts.dest, opts.onUpdate));
  server.listen(0, '0.0.0.0', () => {
    const port = (server.address() as net.AddressInfo).port;
    const alnum = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const endpointId = Buffer.from([...crypto.randomBytes(4)].map((b) => alnum.charCodeAt(b % alnum.length)));
    const serviceName = Buffer.concat([Buffer.from([0x23]), endpointId, Buffer.from([0xfc, 0x9f, 0x5e, 0, 0])]).toString('base64url');
    const name = macName();
    const nameBytes = Buffer.from(name, 'utf8').subarray(0, 255);
    const endpointInfo = Buffer.concat([Buffer.from([3 << 1]), crypto.randomBytes(16), Buffer.from([nameBytes.length]), nameBytes]); // 3 = laptop
    const mdns = spawn('dns-sd', ['-R', serviceName, '_FC9F5ED42C8A._tcp', 'local', String(port), `n=${endpointInfo.toString('base64url')}`], { stdio: 'ignore' });
    process.on('exit', () => mdns.kill());
    console.log(`Receiving from Android Share sheet as "${name}" on port ${port}`);
  });
  return server;
}

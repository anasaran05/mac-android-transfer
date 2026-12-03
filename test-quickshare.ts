// End-to-end check of the Share-sheet receiver: a fake phone runs the client side of the protocol. Run: node test-quickshare.ts
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startReceiver, pb, unpb, deriveKeys, Channel, bytesPayloadFrames, pinFromAuth, type Transfer, type Msg } from './quickshare.ts';

const get = (m: Msg | undefined, no: number) => m?.get(no)?.[0];
const sub = (m: Msg | undefined, no: number) => unpb(get(m, no) as Buffer);

// The real receiver (it also announces itself on the network while the test runs).
const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-test-'));
const updates: Transfer[] = [];
const recv = startReceiver({ dest, onUpdate: (t) => { updates.push(t); if (t.state === 'waiting') t.accept(); } });
await new Promise((r) => recv.on('listening', r));
const port = (recv.address() as net.AddressInfo).port;

const sock = net.connect(port, '127.0.0.1');
await new Promise((r) => sock.on('connect', r));
let buf = Buffer.alloc(0);
const waiters: ((b: Buffer) => void)[] = [];
const frames: Buffer[] = [];
sock.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
    const f = buf.subarray(4, 4 + buf.readUInt32BE(0)); buf = buf.subarray(4 + f.length);
    const w = waiters.shift(); w ? w(f) : frames.push(f);
  }
});
const next = () => new Promise<Buffer>((r) => { const f = frames.shift(); f ? r(f) : waiters.push(r); });
const send = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); sock.write(Buffer.concat([l, b])); };

// 1. Connection request with endpoint info: type byte, 16 random bytes, name length, name.
const name = Buffer.from('Test Phone');
const info = Buffer.concat([Buffer.from([1 << 1]), crypto.randomBytes(16), Buffer.from([name.length]), name]);
send(pb([1, 1], [2, pb([1, 1], [2, pb([1, 'ABCD'], [6, info])])]));

// 2. UKEY2: client finish is committed to in client init.
const ecdh = crypto.createECDH('prime256v1');
const pub = ecdh.generateKeys();
const clientKey = pb([1, 1], [2, pb([1, Buffer.concat([Buffer.from([0]), pub.subarray(1, 33)])], [2, pub.subarray(33, 65)])]);
const clientFinish = pb([1, 4], [2, pb([1, clientKey])]);
const commitment = crypto.createHash('sha512').update(clientFinish).digest();
const clientInit = pb([1, 2], [2, pb([1, 1], [2, crypto.randomBytes(32)], [3, pb([1, 100], [2, commitment])], [4, 'AES_256_CBC-HMAC_SHA256'])]);
send(clientInit);
const serverInit = await next();
const si = sub(unpb(serverInit), 2);
assert.equal(get(si, 3), 100n);
const ec = sub(sub(si, 4), 2);
const fix = (b: Buffer) => b.subarray(b.length - 32);
const serverPub = Buffer.concat([Buffer.from([4]), fix(get(ec, 1) as Buffer), fix(get(ec, 2) as Buffer)]);
send(clientFinish);
const keys = deriveKeys(ecdh.computeSecret(serverPub), clientInit, serverInit);
const chan = new Channel(keys.client, keys.server);

// 3. Plain connection responses, then everything is encrypted.
send(pb([1, 1], [2, pb([1, 2], [3, pb([3, 1])])]));
const resp = sub(unpb(await next()), 2);
assert.equal(get(resp, 1), 2n);
assert.equal(get(sub(resp, 3), 3), 1n); // accept

const sharingIn = async () => {
  for (;;) {
    const v1 = sub(unpb(chan.open(await next())), 2);
    const chunk = sub(sub(v1, 4), 3);
    if ((Number(get(chunk, 1) ?? 0n) & 1) === 0) return sub(unpb(get(chunk, 3) as Buffer), 2);
  }
};
const sharingOut = (frame: Buffer) => bytesPayloadFrames(pb([1, 1], [2, frame])).forEach((f) => send(chan.seal(f)));

assert.equal(get(await sharingIn(), 1), 3n); // paired key encryption
sharingOut(pb([1, 3], [4, pb([1, crypto.randomBytes(72)], [2, crypto.randomBytes(6)])]));
assert.equal(get(await sharingIn(), 1), 4n); // paired key result
sharingOut(pb([1, 4], [5, pb([1, 3])]));

// 4. Introduce one file; the test's onUpdate accepts it.
const data = crypto.randomBytes(3 * 1024 * 1024 + 123);
const payloadId = -1234567890123n; // negative int64 ids must round-trip
sharingOut(pb([1, 1], [2, pb([1, pb([1, '../evil name.bin'], [3, payloadId], [4, data.length], [5, 'application/octet-stream'])])]));
const response = await sharingIn();
assert.equal(get(response, 1), 2n);
assert.equal(get(sub(response, 3), 1), 1n); // accepted

// 5. Send the file in 512 KB chunks, then the empty last chunk.
const header = pb([1, payloadId], [2, 2], [3, data.length]);
for (let off = 0; off < data.length; off += 512 * 1024) {
  const body = data.subarray(off, off + 512 * 1024);
  send(chan.seal(pb([1, 1], [2, pb([1, 3], [4, pb([1, 1], [2, header], [3, pb([1, 0], [2, off], [3, body])])])])));
}
send(chan.seal(pb([1, 1], [2, pb([1, 3], [4, pb([1, 1], [2, header], [3, pb([1, 1], [2, data.length])])])])));
await new Promise<void>((r) => sock.on('close', () => r()));

const done = updates.at(-1)!;
assert.equal(done.state, 'done', done.error);
assert.equal(done.from, 'Test Phone');
assert.equal(done.pin, keys.pin);
assert.equal(done.files[0].name, 'evil name.bin'); // path parts stripped
assert.ok(fs.readFileSync(path.join(dest, 'evil name.bin')).equals(data));
assert.equal(pinFromAuth(Buffer.alloc(32, 0xff)), pinFromAuth(Buffer.alloc(32, 0xff)));
recv.close();
fs.rmSync(dest, { recursive: true });
console.log('quickshare ok, PIN', keys.pin);
process.exit(0);

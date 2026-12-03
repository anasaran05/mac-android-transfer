// Self-check for the parts that touch the phone's shell and file names. Run: node test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, phonePath, parseStat, freeName, unfragment } from './server.ts';

assert.equal(q("it's.jpg"), `'it'\\''s.jpg'`);
assert.equal(phonePath('/sdcard/DCIM/../Download/'), '/sdcard/Download');
assert.equal(phonePath(null), '/sdcard');
assert.throws(() => phonePath('/sdcard/../data'));
assert.throws(() => phonePath('/system'));

const rows = parseStat('directory|4096|1700000000|Camera\nregular file|2048|1700000100|a|b.jpg\nregular file|1|1|.nomedia\n');
assert.deepEqual(rows, [
  { name: 'Camera', dir: true, size: 4096, mtime: 1700000000 },
  { name: 'a|b.jpg', dir: false, size: 2048, mtime: 1700000100 },
]);
assert.deepEqual(parseStat(''), []);

const taken = new Set(['a.jpg', 'a (1).jpg']);
assert.equal(await freeName('a.jpg', (n) => taken.has(n)), 'a (2).jpg');
assert.equal(await freeName('b.mp4', (n) => taken.has(n)), 'b.mp4');
// A fragmented MP4 (duration 0 in its header) comes back as a normal MP4; a normal one is left alone.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-test-'));
const frag = path.join(dir, 'frag.mp4'), plain = path.join(dir, 'plain.mp4');
const src = ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10'];
execFileSync('ffmpeg', [...src, '-movflags', 'frag_keyframe+empty_moov', frag]);
execFileSync('ffmpeg', [...src, plain]);
const fixed = await unfragment(frag, 'clip.mp4');
assert.notEqual(fixed, frag);
assert.ok(!fs.readFileSync(fixed).includes('mvex'));
assert.equal(await unfragment(plain, 'clip.mp4'), plain);
assert.equal(await unfragment(frag, 'notes.txt'), frag);
fs.rmSync(dir, { recursive: true });
console.log('ok');

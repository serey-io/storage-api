#!/usr/bin/env node
/*
| Regressions for the November 2026 audit: node test/hardening-test.js.
| Each block reproduces a finding against the real modules and checks it stays fixed.
*/
process.env.STORAGE_TEST = '1';
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serey-hardening-'));
const dirs = {
  TUS_DIR: 'tus',
  JOBS_DIR: 'jobs',
  VIDEOS_DIR: 'videos',
  THUMBS_DIR: 'thumbnails',
  AUDIO_DIR: 'audio',
  IMAGES_DIR: 'images',
  PRIVATE_VIDEOS_DIR: 'private/videos',
  PRIVATE_AUDIO_DIR: 'private/audio',
  PRIVATE_IMAGES_DIR: 'private/images',
  PENDING_VIDEOS_DIR: 'pending/videos',
  PENDING_AUDIO_DIR: 'pending/audio',
  PENDING_IMAGES_DIR: 'pending/images',
  PENDING_THUMBS_DIR: 'pending/thumbnails',
};
Object.entries(dirs).forEach(([key, rel]) => {
  const p = path.join(root, rel);
  fs.mkdirSync(p, { recursive: true });
  process.env[key] = p;
});

process.env.UPLOAD_API_KEY = 'hardening-test';
process.env.PUBLIC_BASE_URL = 'http://localhost:8080';
process.env.S5_ENABLED = 'false';
process.env.SIA_ENABLED = 'false';
process.env.SCAN_ENABLED = 'true';
process.env.SCAN_UPLOADS = 'true';
process.env.SCAN_PROVIDERS = 'phash,http';
process.env.SCAN_HTTP_URL = 'http://127.0.0.1:1/classify';
process.env.SCAN_REJECT_SCORE = '0.6';
process.env.SCAN_REJECT_SCORE_IMMUTABLE = '0.5';
process.env.SCAN_BLOCKLIST_PATH = path.join(root, 'blocklist.txt');
process.env.SCAN_CACHE_PATH = path.join(root, 'scan-cache.json');

const sharp = require('sharp');
const config = require('../src/config');
const image = require('../src/services/image');
const ffmpeg = require('../src/services/ffmpeg');
const scan = require('../src/services/scan');
const jobs = require('../src/services/jobs');
const processor = require('../src/services/processor');

let passed = 0;
let failed = 0;
function ok(name, cond) {
  if (cond) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}`);
  }
}

const rejects = async (fn) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

async function pixels(dest, seed, format, options = {}) {
  const w = 64;
  const px = Buffer.alloc(w * w * 3);
  for (let i = 0; i < w * w; i += 1) {
    px[i * 3] = (i * seed) % 251;
    px[i * 3 + 1] = (i * seed * 7 + 40) % 253;
    px[i * 3 + 2] = (i * seed * 13 + 90) % 249;
  }
  await sharp(px, { raw: { width: w, height: w, channels: 3 } })[format](options).toFile(dest);
}

// Answers the http classifier with whatever `answer()` returns.
let answer = async () => 0.1;
let classifierCalls = 0;
global.fetch = async () => {
  classifierCalls += 1;
  const score = await answer();
  return { ok: true, json: async () => ({ score }) };
};

async function imageFormats() {
  console.log('H-1: the decoded format must be one the allowlist names');
  const tus = config.TUS_DIR;

  const victim = path.join(tus, '01J0000000000000000000VICT');
  await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ff0000' } })
    .png().toFile(victim);
  const svg = path.join(tus, '01J00000000000000000000SVG');
  await fsp.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
    + 'width="40" height="40"><image xlink:href="01J0000000000000000000VICT" width="40" height="40"/></svg>');
  ok('SVG bytes declared as an image are refused', await rejects(() => image.probe(svg)));

  for (const [format, ext, options] of [
    ['jpeg', 'jpg'], ['png', 'png'], ['webp', 'webp'], ['gif', 'gif'], ['tiff', 'tif'],
    ['avif', 'avif', { effort: 0 }],
  ]) {
    const file = path.join(root, `real.${ext}`);
    // eslint-disable-next-line no-await-in-loop
    await pixels(file, 3, format, options);
    // eslint-disable-next-line no-await-in-loop
    const meta = await image.probe(file).catch(() => null);
    ok(`a real ${format} still passes`, Boolean(meta));
  }
}

async function demuxers() {
  console.log('M-2: ffmpeg must not pick an arbitrary demuxer from the bytes');
  const tus = config.TUS_DIR;
  const victim = path.join(tus, '01J00000000000000000VIDEO1');
  execFileSync(config.FFMPEG_PATH, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10',
    '-t', '1', '-c:v', 'libx264', '-f', 'mp4', victim]);
  const concat = path.join(tus, '01J00000000000000000CONCAT');
  await fsp.writeFile(concat, "ffconcat version 1.0\nfile '01J00000000000000000VIDEO1'\nduration 1.0\n");

  ok('an ffconcat playlist naming another upload is refused', await rejects(() => ffmpeg.probe(concat)));
  const probe = await ffmpeg.probe(victim).catch(() => null);
  ok('a real mp4 still probes', Boolean(probe && probe.format));
}

async function verdictCache() {
  console.log('M-1 / M-3: a cached verdict needs the same bytes and the same threshold');
  const a = path.join(root, 'cache-a.png');
  const b = path.join(root, 'cache-b.png');
  await pixels(a, 11, 'png', { compressionLevel: 9 });
  await pixels(b, 11, 'png', { compressionLevel: 0 });
  const [ha, hb] = await Promise.all([scan.perceptualHash(a), scan.perceptualHash(b)]);
  ok('precondition: two different files share one phash', ha === hb);

  answer = async () => 0.1;
  const first = await scan.scanFile({ filePath: a, mediaType: 'image', immutable: true });
  ok('the first file is cleared', first.verdict === 'clean');

  answer = async () => 0.99;
  classifierCalls = 0;
  const second = await scan.scanFile({ filePath: b, mediaType: 'image', immutable: true });
  ok('a different file with the same phash is classified, not served from the cache', classifierCalls === 1);
  ok('and is refused on its own score', second.verdict === 'reject');

  const c = path.join(root, 'cache-c.png');
  await pixels(c, 29, 'png');
  answer = async () => 0.55;
  const loose = await scan.scanFile({ filePath: c, mediaType: 'image', immutable: false });
  ok('0.55 clears the private threshold', loose.verdict === 'clean');
  classifierCalls = 0;
  const strict = await scan.scanFile({ filePath: c, mediaType: 'image', immutable: true });
  ok('the same file headed for S5 is judged again', classifierCalls === 1);
  ok('and refused under the stricter threshold', strict.verdict === 'reject');

  classifierCalls = 0;
  await scan.scanFile({ filePath: c, mediaType: 'image', immutable: true });
  ok('a true retry is still served from the cache', classifierCalls === 0);
}

async function premiumFlipRace() {
  console.log('H-2: a premium flip while the scan runs must not publish publicly');
  const app = require('../src/app');
  const srv = await new Promise((r) => {
    const l = app.listen(0, () => r(l));
  });
  const { port } = srv.address();
  const flip = (file) => new Promise((resolve) => {
    const payload = JSON.stringify({ visibility: 'private' });
    const req = http.request({
      port,
      path: `/media/images/${file}/visibility`,
      method: 'POST',
      headers: {
        'x-upload-key': 'hardening-test',
        'content-type': 'application/json',
        'content-length': payload.length,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.end(payload);
  });

  const id = '01J0000000000000000000RACE';
  const file = `${id}.webp`;
  await pixels(path.join(config.PENDING_IMAGES_DIR, file), 41, 'webp');
  await jobs.create(id, {
    state: 'scanning', media_type: 'image', visibility: 'public', pending_file: file,
  });

  let release;
  let scanning;
  const scanStarted = new Promise((r) => { scanning = r; });
  answer = () => {
    scanning();
    return new Promise((r) => { release = () => r(0.1); });
  };

  const finalizing = processor.finalize(id);
  await scanStarted;
  ok('a flip during the scan is accepted', (await flip(file)) === 200);
  release();
  await finalizing;

  const job = await jobs.get(id);
  ok('the job is published as premium', job.state === 'ready' && job.visibility === 'private');
  ok('the file is in the private dir', fs.existsSync(path.join(config.PRIVATE_IMAGES_DIR, file)));
  ok('and not in the public dir', !fs.existsSync(path.join(config.IMAGES_DIR, file)));

  const busy = '01J0000000000000000000BSYY';
  await pixels(path.join(config.IMAGES_DIR, `${busy}.webp`), 43, 'webp');
  await jobs.create(busy, {
    state: 'scanning', media_type: 'image', visibility: 'public', scan_verdict: 'clean',
  });
  ok('a flip after the scan cleared it, while it publishes, is refused', (await flip(`${busy}.webp`)) === 409);

  srv.close();
}

async function animatedFrames() {
  console.log('M: an animated image is judged on more than its first frame');
  const id = '01J00000000000000000ANMATE';
  const file = `${id}.webp`;
  const w = 64;
  const frame = (seed) => Buffer.from(Array.from({ length: w * w * 3 }, (_, i) => (i * seed) % 251));
  await sharp(Buffer.concat([frame(3), frame(7), frame(11)]), { raw: { width: w, height: w * 3, channels: 3, pageHeight: w } })
    .webp({ loop: 0 }).toFile(path.join(config.PENDING_IMAGES_DIR, file));
  await jobs.create(id, { state: 'scanning', media_type: 'image', visibility: 'public', pending_file: file });

  let calls = 0;
  answer = async () => {
    calls += 1;
    return calls === 1 ? 0.1 : 0.99;
  };
  await processor.finalize(id);
  ok('a later explicit frame rejects the upload', (await jobs.get(id)).state === 'rejected');
  ok('more than one frame was classified', calls > 1);
}

(async () => {
  await imageFormats();
  await animatedFrames();
  await demuxers();
  await verdictCache();
  await premiumFlipRace();
  console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}`);
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

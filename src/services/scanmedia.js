const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const ffmpeg = require('./ffmpeg');
const image = require('./image');
const scan = require('./scan');
const logger = require('./logger');

const rank = { clean: 0, reject: 1 };

// An animated image publishes every frame, so a clean first frame must not clear the rest.
async function withImageFrames(job, file, primary, { immutable, framesDir }) {
  if (primary.verdict === scan.VERDICT.REJECT) return primary;
  const pages = await image.pageCount(file).catch(() => 1);
  if (pages < 2) return primary;

  const picks = [...new Set([1, 2, 3, 4].map((i) => Math.floor(((pages - 1) * i) / 4)))].filter((n) => n > 0);
  let worst = primary;
  for (const page of picks) {
    const framePath = path.join(framesDir, `.${job.id}.p${page}.png`);
    try {
      // eslint-disable-next-line no-await-in-loop
      await image.extractPage(file, page, framePath);
      // eslint-disable-next-line no-await-in-loop
      const r = await scan.scanFile({ filePath: framePath, mediaType: 'image', immutable });
      if (r.verdict === scan.VERDICT.REJECT || (r.score ?? -1) > (worst.score ?? -1)) worst = r;
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await fsp.rm(framePath, { force: true });
    }
    if (worst.verdict === scan.VERDICT.REJECT) break;
  }
  // Keep the first frame's fingerprint: that is what a takedown blocklists.
  return { ...worst, phash: primary.phash };
}

// Scans a few more frames, keeps the worst verdict -- catches a clean intro
// over bad content; costs one call/frame, so SCAN_VIDEO_FRAMES defaults to 1.
async function withSampledFrames(job, file, primary, { immutable, framesDir }) {
  const extra = Math.max(0, config.SCAN_VIDEO_FRAMES - 1);
  const duration = job.duration_sec || 0;
  if (!extra || !duration) return primary;

  let worst = primary;
  for (let i = 1; i <= extra; i += 1) {
    const at = (duration * i) / (extra + 1);
    const framePath = path.join(framesDir, `.${job.id}.f${i}.jpg`);
    try {
      // eslint-disable-next-line no-await-in-loop
      await ffmpeg.makeThumbnail(file, framePath, at);
      // eslint-disable-next-line no-await-in-loop
      const r = await scan.scanFile({ filePath: framePath, mediaType: 'video', immutable });
      if (rank[r.verdict] > rank[worst.verdict]) worst = r;
    } catch (err) {
      // Undecodable frame isn't a verdict; the primary thumbnail already gave us one.
      logger.warn({ id: job.id, at, err: err.message }, 'frame scan skipped');
    } finally {
      // eslint-disable-next-line no-await-in-loop
      await fsp.rm(framePath, { force: true });
    }
    if (worst.verdict === scan.VERDICT.REJECT) break;
  }

  // Keep the thumbnail's fingerprint: that is the frame a takedown blocklists.
  return { ...worst, phash: primary.phash };
}

// `thumb` is the frame a video is judged by; an image is judged by `file` itself.
async function scanMedia(job, { file, thumb, immutable, framesDir }) {
  const isVideo = job.media_type === 'video';
  const primary = await scan.scanFile({ filePath: isVideo ? thumb : file, mediaType: job.media_type, immutable });
  const opts = { immutable, framesDir };
  return isVideo
    ? withSampledFrames(job, file, primary, opts)
    : withImageFrames(job, file, primary, opts);
}

module.exports = { scanMedia };

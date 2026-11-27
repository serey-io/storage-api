const { execFile } = require('child_process');
const config = require('../config');

function run(bin, args, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(new Error(`${bin} failed: ${stderr || err.message}`), { stderr }));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

// Uploads are stored without an extension, so ffmpeg guesses the demuxer from
// the bytes: a three-line ffconcat file would read another user's upload from
// the same directory. Only the containers the upload allowlist accepts, local files only.
const INPUT_GUARD = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,ogg,flac,aac',
];

// Returns parsed ffprobe JSON ({ format, streams }) or throws if not a media file.
async function probe(filePath) {
  const { stdout } = await run(config.FFPROBE_PATH, [
    ...INPUT_GUARD,
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], 60 * 1000);
  return JSON.parse(stdout);
}

// Global, stream and chapter metadata: a phone video carries its GPS position
// (location, com.apple.quicktime.location.ISO6709), device and capture time
// there, and ffmpeg copies all of it by default.
const STRIP_METADATA = ['-map_metadata', '-1', '-map_chapters', '-1'];

const stripArgs = (opts) => (opts && opts.stripMetadata ? STRIP_METADATA : []);

// Stream-copy remux into MP4 with the moov atom up front (instant playback start).
// Only valid for codecs browsers already decode natively (h264) — no re-encode.
async function remuxToMp4(srcPath, destPath, opts) {
  await run(config.FFMPEG_PATH, [
    '-y',
    ...INPUT_GUARD,
    '-i', srcPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    ...stripArgs(opts),
    '-c', 'copy',
    '-movflags', '+faststart',
    '-f', 'mp4',
    destPath,
  ]);
}

// Re-encode to H.264/AAC. Used for codecs ffmpeg can decode but browsers can't
// play (HEVC — the default on iPhones since iOS 11), so the published file
// works everywhere instead of silently failing outside Safari. CPU-bound;
// gets a longer timeout than the other ffmpeg calls.
async function transcodeToH264(srcPath, destPath, opts) {
  await run(config.FFMPEG_PATH, [
    '-y',
    ...INPUT_GUARD,
    '-i', srcPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    ...stripArgs(opts),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    '-f', 'mp4',
    destPath,
  ], (opts && opts.timeoutMs) || 30 * 60 * 1000);
}

// Re-encode any input audio to AAC in an M4A container for universal browser
// support and consistent behavior, same rationale as HEVC->H.264 for video.
async function transcodeToAac(srcPath, destPath, opts) {
  await run(config.FFMPEG_PATH, [
    '-y',
    ...INPUT_GUARD,
    '-i', srcPath,
    '-map', '0:a:0',
    ...stripArgs(opts),
    '-vn',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    '-f', 'mp4',
    destPath,
  ], (opts && opts.timeoutMs) || 30 * 60 * 1000);
}

// WebM already plays everywhere, so this only keeps the first video and audio
// stream (dropping .mkv attachments), and the tags too unless they may travel.
// `container: 'matroska'` for a VP9/AV1 .mkv whose audio the webm muxer refuses (AAC, MP3).
async function remuxWebm(srcPath, destPath, opts) {
  await run(config.FFMPEG_PATH, [
    '-y',
    ...INPUT_GUARD,
    '-i', srcPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    ...stripArgs(opts),
    '-c', 'copy',
    '-f', (opts && opts.container) || 'webm',
    destPath,
  ]);
}

async function makeThumbnail(srcPath, destPath, atSeconds) {
  await run(config.FFMPEG_PATH, [
    '-y',
    '-ss', String(atSeconds),
    ...INPUT_GUARD,
    '-i', srcPath,
    '-frames:v', '1',
    '-vf', 'scale=640:-2',
    '-q:v', '3',
    destPath,
  ], 60 * 1000);
}

module.exports = {
  probe, remuxToMp4, transcodeToH264, transcodeToAac, remuxWebm, makeThumbnail,
};

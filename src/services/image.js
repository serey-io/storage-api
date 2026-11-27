const fsp = require('fs/promises');
const sharp = require('sharp');
const config = require('../config');

// Every file is seen once, so libvips' cache would only pin memory.
sharp.cache(false);
// One image job at a time already; don't let a resize starve a concurrent ffmpeg transcode.
sharp.concurrency(1);

const ANIMATED_FORMATS = ['gif', 'webp'];

const baseOptions = () => ({
  // A few-KB PNG can decompress to gigapixels; refuse before allocating.
  limitInputPixels: config.MAX_IMAGE_PIXELS,
  // 'warning' (sharp's default) rejects slightly-malformed but viewable JPEGs
  // that real phone cameras produce; only hard errors fail here.
  failOn: 'error',
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The declared type is only a claim and sharp picks its decoder from the bytes:
// SVG sent as "photo.png" would reach librsvg, which can pull other files from
// the upload directory into the result. Only these formats get in.
function sniff(head) {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  const ascii = head.toString('latin1');
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'webp';
  if (ascii.startsWith('II*\0') || ascii.startsWith('MM\0*')) return 'tiff';
  // HEIC and AVIF are both ISO-BMFF; sharp reports either as 'heif'.
  if (ascii.slice(4, 8) === 'ftyp') return 'heif';
  return null;
}

async function readHead(filePath, length = 16) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function probe(filePath) {
  const sniffed = sniff(await readHead(filePath));
  if (!sniffed) throw new Error('unsupported image format');
  const meta = await sharp(filePath, baseOptions()).metadata();
  if (meta.format !== sniffed || !(meta.width > 0) || !(meta.height > 0)) {
    throw new Error('unreadable image');
  }
  return meta;
}

// Normalises an upload, preserving jpeg/png/webp as-is; everything else (gif,
// tiff, avif, heic) becomes WebP. EXIF (and GPS) is stripped on write, sharp's
// default. .rotate() must precede .resize() or the long-edge cap is applied to
// pre-rotation dimensions.
const KEEP_FORMAT = { jpeg: '.jpg', png: '.png', webp: '.webp' };

function extensionFor(meta) {
  return KEEP_FORMAT[meta.format] || '.webp';
}

async function normalise(srcPath, destPath, meta) {
  const animated = ANIMATED_FORMATS.includes(meta.format) && meta.pages > 1;

  let pipeline = sharp(srcPath, { ...baseOptions(), animated });

  // Rotating a frame strip would corrupt animated layout, so only stills rotate.
  if (!animated) pipeline = pipeline.rotate();

  pipeline = pipeline.resize({
    width: config.MAX_IMAGE_DIMENSION,
    height: config.MAX_IMAGE_DIMENSION,
    fit: 'inside',
    withoutEnlargement: true,
  });

  const ext = extensionFor(meta);
  if (ext === '.jpg') {
    // JPEG has no alpha; a transparent source would otherwise go black.
    pipeline = pipeline.flatten({ background: '#ffffff' })
      .jpeg({ quality: config.IMAGE_QUALITY, mozjpeg: true });
  } else if (ext === '.png') {
    pipeline = pipeline.png({ compressionLevel: 9 });
  } else {
    pipeline = pipeline.webp({ quality: config.IMAGE_QUALITY, effort: 4 });
  }

  await pipeline.toFile(destPath);
  return ext;
}

// One frame of an animated image as a still, for the scan.
async function extractPage(srcPath, page, destPath) {
  await sharp(srcPath, { ...baseOptions(), page }).png().toFile(destPath);
}

async function pageCount(filePath) {
  const { pages } = await sharp(filePath, baseOptions()).metadata();
  return pages || 1;
}

// Dimensions actually published, which differ from the input when the cap or an EXIF rotation applied.
async function publishedSize(filePath) {
  const { width, height } = await sharp(filePath, baseOptions()).metadata();
  return { width, height };
}

module.exports = {
  probe, normalise, extensionFor, publishedSize, extractPage, pageCount,
};

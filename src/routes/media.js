const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const rateLimit = require('express-rate-limit');

const config = require('../config');
const jobs = require('../services/jobs');
const logger = require('../services/logger');
const { requireUploadKey, requireArweaveKey, isAuthorized } = require('../middleware/auth');
const { verify } = require('../utils/signed_url');
const sia = require('../services/sia');
const mirror = require('../services/mirror');
const cdnCache = require('../services/cdn');
const queue = require('../services/queue');
const forever = require('../services/forever');
const arweave = require('../services/arweave');
const { exists } = require('../utils/fs');
const { NO_MTIME } = require('../utils/static_headers');

const router = express.Router();

// Thumbnails stay public (locked cards still show a poster); images don't -- the image *is* the post.
const KINDS = {
  videos: { public: config.VIDEOS_DIR, private: config.PRIVATE_VIDEOS_DIR },
  audio: { public: config.AUDIO_DIR, private: config.PRIVATE_AUDIO_DIR },
  images: { public: config.IMAGES_DIR, private: config.PRIVATE_IMAGES_DIR },
};

// Anchored; extension holds no dot or slash, so a filename can't walk out of its directory.
const FILE_RE = /^([0-9A-HJKMNP-TV-Z]{26})(\.[A-Za-z0-9]{1,5})$/;

const parseFile = (kind, file) => {
  const dirs = KINDS[kind];
  if (!dirs) return null;
  const m = FILE_RE.exec(file || '');
  if (!m) return null;
  return { dirs, id: m[1], ext: m[2], file };
};

// States in which no file has been published yet, so a visibility change is
// recorded on the job for finalize to honour rather than performed on disk.
// 'review' is legacy: nothing produces it now, but a job written before the
// single-threshold gate can still be in it until the boot sweep re-decides.
const PRE_PUBLICATION = ['uploading', 'queued', 'processing', 'scanning', 'review'];

// Once the scan has cleared a file, finalize is publishing it with the
// visibility it read, so a premium flip then would race it.
const PUBLISHING = {
  error: 'publishing_in_progress',
  message: 'This file is being published. Try again in a moment.',
};

const prePublicationJob = async (id) => {
  try {
    const job = await jobs.get(id);
    return job && PRE_PUBLICATION.includes(job.state) ? job : null;
  } catch {
    return null;
  }
};

// Master key only. Renames the file between public and private dirs on the
// same volume, so no URL is valid for both states at once. Idempotent.
router.post('/:kind/:file/visibility', requireUploadKey, async (req, res) => {
  const target = String(req.body?.visibility || '').toLowerCase();
  if (!['public', 'private'].includes(target)) {
    return res
      .status(400)
      .json({ error: 'visibility must be "public" or "private"' });
  }

  const parsed = parseFile(req.params.kind, req.params.file);
  if (!parsed) {
    return res.status(400).json({ error: 'Invalid media reference' });
  }

  const { dirs, id, file } = parsed;
  const from = path.join(target === 'private' ? dirs.public : dirs.private, file);
  const to = path.join(target === 'private' ? dirs.private : dirs.public, file);

  // Public -> premium is refused on S5: a CID already handed out is fetchable
  // forever, so the flip would leave bytes open behind a paywall that believes it works.
  if (target === 'private') {
    let job = null;
    let unreadable = false;
    try {
      job = await jobs.get(id);
    } catch {
      // Can't prove the file never reached S5, so refuse rather than move it
      // and hope. A record that's simply absent (legacy file) is allowed.
      unreadable = true;
    }
    if (unreadable || (job && (job.storage_backend === 's5' || job.s5_cid))) {
      logger.warn({ id, kind: req.params.kind }, 'refused premium flip for s5-published media');
      return res.status(409).json({
        error: 'immutable_public_media',
        message:
          'This file was published to public storage and cannot be made premium. '
          + 'Re-upload it as premium to paywall it.',
      });
    }
    // A /promote push in flight would land a CID on bytes the flip just paywalled.
    if (job && [job[mirror.SLOTS.main.state], job[mirror.SLOTS.thumb.state]].includes('pending')) {
      return res.status(409).json(PUBLISHING);
    }
  }

  try {
    if (target === 'private') {
      const pending = await prePublicationJob(id);
      if (pending && pending.scan_verdict) return res.status(409).json(PUBLISHING);
    }

    const alreadyLocal = await exists(to);

    if (!alreadyLocal && !(await exists(from))) {
      // May not be published yet -- still at the scan gate. Record the intent
      // for finalize. 404ing here was a paywall hole: the job kept visibility
      // 'public', finalize published to S5, and the flip could never retry once the 409 guard fired.
      const recorded = await jobs.updateWhen(id, (job) => (
        job && PRE_PUBLICATION.includes(job.state) && !(target === 'private' && job.scan_verdict)
          ? { visibility: target }
          : null
      ));
      if (recorded) {
        logger.info({ id, kind: req.params.kind, target }, 'visibility recorded pre-publication');
        return res.json({
          id,
          visibility: target,
          url: await buildUrlFor(id, req.params.kind, target, file),
          published: false,
        });
      }
      if (target === 'private' && (await prePublicationJob(id))) {
        return res.status(409).json(PUBLISHING);
      }
      return res.status(404).json({ error: 'Media not found' });
    }

    if (!alreadyLocal) {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
    }

    // Runs even when the local file was already in place, so a retry from a
    // prior s3d failure can still finish.
    const siaPatch = await reconcileSia({
      id,
      kind: req.params.kind,
      file,
      target,
    });

    // The job record is metadata, not the source of truth for delivery.
    let updated = null;
    try {
      updated = await jobs.update(id, { visibility: target, ...siaPatch });
    } catch {}

    // Public files are cached for a year; without this the edge keeps serving
    // a now-premium file for free.
    if (target === 'private') {
      await cdnCache.purge([
        `${config.PUBLIC_BASE_URL}/${req.params.kind}/${file}`,
        mirror.publicUrl('s5', req.params.kind, file),
        updated && updated.url,
      ]);
    }

    logger.info(
      { id, kind: req.params.kind, target, already_local: alreadyLocal },
      'media visibility changed',
    );
    return res.json({
      id,
      visibility: target,
      url: await buildUrlFor(id, req.params.kind, target, file),
    });
  } catch (err) {
    logger.error({ err, id }, 'media visibility change failed');
    return res.status(500).json({ error: 'Could not change visibility' });
  }
});

// Never throws: the local rename enforces the paywall, so an s3d hiccup is
// recorded as 'failed' and the caller can retry the endpoint.
async function reconcileSia({ id, kind, file, target }) {
  if (!sia.enabled()) return {};

  let job = null;
  try {
    job = await jobs.get(id);
  } catch {
    // Unreadable; treat as never published.
  }
  if (!job || job.storage_backend !== 's3d' || !job.sia_key) return {};

  const toKey = sia.buildKey({ kind, file, visibility: target });
  if (job.sia_key === toKey && job.mirror_state === 'published') return {};

  try {
    await sia.moveObject({ fromKey: job.sia_key, toKey });
    return { sia_key: toKey, mirror_state: 'published', mirror_error: null };
  } catch (err) {
    logger.warn(
      { id, fromKey: job.sia_key, toKey, err: err.message },
      's3d visibility move failed, object left on old prefix',
    );
    return { mirror_state: 'failed', mirror_error: err.message };
  }
}

async function buildUrlFor(id, kind, visibility, file) {
  if (visibility === 'private') {
    return `${config.PUBLIC_BASE_URL}/media/${kind}/${file}`;
  }
  try {
    const job = await jobs.get(id);
    if (job) {
      // Only if actually published, so flipping back to public can't silently move onto local delivery.
      if (job.mirror_state === 'published') {
        const url = mirror.publicUrl(job.storage_backend, kind, file);
        if (url) return url;
      }
      // Awaiting /promote, or a push that failed and will be retried. The
      // upload already handed out the /cdn URL, which serves from local disk
      // until the CID lands, so this has to say the same thing: the main API
      // rewrites the post with whatever comes back here, and it asks before
      // it promotes. Answering with the local path here is how every video
      // published from the web lost its /cdn URL.
      if (mirror.targetsS5({ mediaType: job.media_type, visibility: 'public' })) {
        return mirror.publicUrl('s5', kind, file);
      }
    }
  } catch {
    // Fall through to the local URL, which always works.
  }
  return `${config.PUBLIC_BASE_URL}/${kind}/${file}`;
}

// Publishes a job the scan already cleared to S5, for callers running with
// S5_PROMOTE_ON_PUBLISH. Idempotent, and the URL is unchanged by design.
router.post('/:kind/:file/promote', requireUploadKey, async (req, res) => {
  const parsed = parseFile(req.params.kind, req.params.file);
  if (!parsed) return res.status(400).json({ error: 'Invalid media reference' });

  const { id, file } = parsed;

  let job;
  try {
    job = await jobs.get(id);
  } catch {
    return res.status(409).json({ error: 'job_unreadable' });
  }
  if (!job) return res.status(404).json({ error: 'Media not found' });

  // Promotion is publication; anything still at the gate has not cleared a scan.
  if (job.state !== 'ready') {
    return res.status(409).json({ error: 'not_published', state: job.state });
  }
  // A CID cannot be withdrawn, so paywalled bytes must never get one.
  if (job.visibility === 'private') {
    return res.status(409).json({ error: 'premium_media_is_never_promoted' });
  }

  if (job.s5_cid) {
    return res.json({ id, promoted: true, already: true, url: job.url });
  }

  const mediaType = job.media_type;
  // From the job, never the URL: a mismatched kind still locates the file (the
  // dir comes from media_type) and would then mint a CID under the wrong path.
  const kind = mirror.kindFor(mediaType);
  if (kind !== req.params.kind) {
    return res.status(400).json({ error: 'kind_does_not_match_media', expected: kind });
  }

  if (!mirror.targetsS5({ mediaType, visibility: 'public' })) {
    return res.json({ id, promoted: false, reason: 's5_not_enabled_for_type', url: job.url });
  }

  const filePath = mirror.localPathFor(job, file);
  if (!filePath || !(await exists(filePath))) {
    return res.status(409).json({ error: 'local_file_missing' });
  }

  /*
  | Accepted, not done. The push uploads the whole file to the backend, which
  | for a video is minutes -- holding the request open would stall the caller's
  | publish and time it out long before the upload finished, then report a
  | failure for something that went on to succeed.
  |
  | 'pending' is what makes that safe: the boot sweep re-runs any slot left in
  | it, so a restart mid-upload does not lose the promotion.
  */
  const marks = { [mirror.SLOTS.main.state]: 'pending' };
  const thumbFile = `${id}.jpg`;
  const hasThumb = mediaType === 'video' && await exists(path.join(config.THUMBS_DIR, thumbFile));
  if (hasThumb) marks[mirror.SLOTS.thumb.state] = 'pending';

  try {
    await jobs.update(id, marks);
  } catch (err) {
    logger.error({ id, kind, err: err.message }, 'could not mark job for promotion');
    return res.status(500).json({ error: 'could_not_queue_promotion' });
  }

  queue.push(
    () => mirror.retry(id, { force: true, states: ['pending'] }),
    queue.PUBLISH_LANE,
  );

  logger.info({ id, kind, thumb: hasThumb }, 'promotion queued');
  return res.status(202).json({ id, promoted: true, queued: true, url: job.url });
});

/*
| Forever mode. Both routes take the arweave key, not the upload key, and both
| answer through forever.refusal so the estimate can never say yes to a file
| the POST then turns down.
|
| Who may go forever is the main API's decision -- membership, a fee, a quota,
| whatever it wants. This service knows no users; the separate key is what
| keeps that decision from being bypassed by anyone holding the upload key.
*/
const foreverLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: config.ARWEAVE_PER_HOUR,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many permanent-storage requests, try again later' },
});

async function foreverJob(req, res) {
  const parsed = parseFile(req.params.kind, req.params.file);
  if (!parsed) {
    res.status(400).json({ error: 'Invalid media reference' });
    return null;
  }
  let job;
  try {
    job = await jobs.get(parsed.id);
  } catch {
    res.status(409).json({ error: 'job_unreadable' });
    return null;
  }
  const refused = await forever.refusal(job, { kind: req.params.kind });
  if (refused) {
    const { status, ...body } = refused;
    res.status(status).json(body);
    return null;
  }
  return { ...parsed, job };
}

// What Forever would cost for this file, for the confirm dialog. Never
// queues anything.
// Its own budget: the confirm dialog calls this before every POST, and the
// only caller is the main API from one IP, so sharing one would halve the
// platform's Forever throughput.
const estimateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: config.ARWEAVE_PER_HOUR,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many permanent-storage requests, try again later' },
});

/*
| The CIDs of up to CID_LOOKUP_MAX public media ids, for the main API's
| explorer proof. Upload key only, and off until S5_CID_LOOKUP_ENABLED: a CID
| shown to a reader is a fetch address that cannot be recalled.
|
| Read from the live job on every call, with no cache, so a deleted or premium
| file is simply absent -- the same answer as an id that never existed.
*/
const CID_LOOKUP_MAX = 50;

// Only wrong guesses are throttled; the main API's own calls never are.
const cidKeyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  skip: (req) => isAuthorized(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});

router.get('/cids', cidKeyLimiter, requireUploadKey, async (req, res) => {
  if (!config.S5_CID_LOOKUP_ENABLED) {
    return res.status(503).json({ error: 'cid_lookup_disabled' });
  }
  const ids = [...new Set(String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean))];
  if (!ids.length || ids.length > CID_LOOKUP_MAX || ids.some((id) => !jobs.ULID_REGEX.test(id))) {
    return res.status(400).json({ error: `ids must be 1 to ${CID_LOOKUP_MAX} comma-separated media ids` });
  }

  const rows = await Promise.all(ids.map(async (id) => {
    try {
      const job = await jobs.get(id);
      if (!job || job.state !== 'ready' || job.visibility === 'private') return null;
      if (!job.s5_cid && !job.s5_thumb_cid) return null;
      return [id, {
        kind: mirror.kindFor(job.media_type),
        s5_cid: job.s5_cid || null,
        s5_thumb_cid: job.s5_thumb_cid || null,
      }];
    } catch (err) {
      // One unreadable record must not hide the rest of the batch.
      logger.error({ id, err: err.message }, 'cid lookup: job unreadable');
      return null;
    }
  }));
  return res.json({ cids: Object.fromEntries(rows.filter(Boolean)) });
});

// The going price per GiB, for turning a dollar grant into bytes. Same
// key and budget as the estimate.
router.get('/arweave/rate', estimateLimiter, requireArweaveKey, async (req, res) => {
  if (!arweave.enabled()) return res.status(503).json({ error: 'arweave_not_configured' });
  try {
    return res.json(await arweave.rate());
  } catch (err) {
    logger.error({ err: err.message }, 'arweave rate failed');
    return res.status(502).json({ error: 'arweave_rate_failed' });
  }
});

router.get('/:kind/:file/arweave/estimate', estimateLimiter, requireArweaveKey, async (req, res) => {
  if (!arweave.enabled()) return res.status(503).json({ error: 'arweave_not_configured' });
  const found = await foreverJob(req, res);
  if (!found) return undefined;
  const { id, job } = found;
  if (job.arweave_id) {
    return res.json({ id, already: true, ...forever.publicFields(job) });
  }
  try {
    const quote = await arweave.estimate(await forever.bytesOf(job));
    return res.json({ id, already: false, ...quote });
  } catch (err) {
    logger.error({ id, err: err.message }, 'arweave estimate failed');
    return res.status(502).json({ error: 'arweave_estimate_failed' });
  }
});

// Would the scan gate let this file go forever? Asked by the main API before
// it publishes, so a refused file stops the post instead of failing silently
// after it is live. Same key and budget as the estimate.
router.post('/:kind/:file/arweave/check', estimateLimiter, requireArweaveKey, async (req, res) => {
  if (!arweave.enabled()) return res.status(503).json({ error: 'arweave_not_configured' });
  const found = await foreverJob(req, res);
  if (!found) return undefined;
  const { id, job } = found;
  if (job.arweave_id) return res.json({ id, verdict: 'clean', already: true });
  try {
    return res.json({ id, ...(await forever.check(job)) });
  } catch (err) {
    logger.error({ id, err: err.message }, 'forever check failed');
    return res.status(503).json({ error: 'scan_unavailable' });
  }
});

/*
| Accepted, not done, like /promote: the upload takes minutes for a video and
| the caller polls /status for arweave_state. Idempotent -- a job that already
| has an id answers 200 with it, and one already queued is not queued twice.
|
| The S5 push runs first if it has not happened (a deferred editor upload):
| the CID goes into the data item's tags, so Arweave cannot come first.
*/
router.post('/:kind/:file/arweave', foreverLimiter, requireArweaveKey, async (req, res) => {
  if (!arweave.enabled()) return res.status(503).json({ error: 'arweave_not_configured' });
  const found = await foreverJob(req, res);
  if (!found) return undefined;
  const { id, job } = found;

  if (job.arweave_id) {
    return res.json({ id, queued: false, already: true, ...forever.publicFields(job) });
  }
  // In flight: nothing to add. 'pending' is re-queued rather than trusted --
  // the boot sweep caps how many it picks up, and a task can be lost with the
  // process; a duplicate run is harmless, since archive() stops at an id.
  if (job.arweave_state === 'uploading') {
    return res.status(202).json({ id, queued: true, already: true, ...forever.publicFields(job) });
  }

  try {
    await forever.enqueue(id);
  } catch (err) {
    logger.error({ id, err: err.message }, 'could not queue arweave upload');
    return res.status(500).json({ error: 'could_not_queue_arweave' });
  }
  logger.info({ id, kind: req.params.kind }, 'arweave upload queued');
  return res.status(202).json({ id, queued: true, arweave_state: 'pending', url: job.url });
});

// No membership logic by design: the main API decides who is entitled and proves
// it with a signature; we only check the signature is ours and still fresh.
router.get('/:kind/:file', async (req, res) => {
  const parsed = parseFile(req.params.kind, req.params.file);
  if (!parsed) {
    return res.status(400).json({ error: 'Invalid media reference' });
  }

  const { dirs, file } = parsed;
  const object_path = `${req.params.kind}/${file}`;

  const result = verify({
    object_path,
    exp: req.query.exp,
    sig: req.query.sig,
  });

  if (!result.ok) {
    // Same status for forged/expired/missing/nonexistent: probing must not
    // reveal which premium ids are real.
    logger.warn({ object_path, reason: result.reason }, 'signed media rejected');
    return res.status(403).json({ error: 'Forbidden' });
  }

  const filePath = path.join(dirs.private, file);
  if (!(await exists(filePath))) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // The URL is per viewer; the protection collapses if a proxy caches it.
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (config.USE_X_ACCEL) {
    // nginx streams it from disk (range requests, sendfile) after we authorize.
    res.setHeader(
      'X-Accel-Redirect',
      `${config.X_ACCEL_PREFIX}/${req.params.kind}/${file}`,
    );
    return res.end();
  }

  // Dev fallback. sendFile handles Range itself, which matters for seeking.
  return res.sendFile(filePath, {
    ...NO_MTIME,
    headers: { 'Cache-Control': 'private, no-store' },
  });
});

module.exports = router;

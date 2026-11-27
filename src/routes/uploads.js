const express = require('express');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const jobs = require('../services/jobs');
const mirror = require('../services/mirror');
const cdnCache = require('../services/cdn');
const s5 = require('../services/s5');
const scan = require('../services/scan');
const forever = require('../services/forever');
const { requireUploadKey, isAuthorized, matchesUploadToken } = require('../middleware/auth');

// Builds the status/delete router for one media type (video, audio, image).
// Every URL the edge may hold this job's bytes under: its own, the local and
// /cdn forms of the file, the poster, and the S5 blobs that peers fetch.
function cachedUrls(kind, id, job) {
  const file = String(job.url || '').split('?')[0].split('/').pop();
  const urls = [job.url, job.thumbnail_url, `${config.PUBLIC_BASE_URL}/thumbnails/${id}.jpg`];
  if (/^[0-9A-HJKMNP-TV-Z]{26}\.[A-Za-z0-9]{1,5}$/.test(file)) {
    urls.push(`${config.PUBLIC_BASE_URL}/${kind}/${file}`, mirror.publicUrl('s5', kind, file));
  }
  for (const cid of [job.s5_cid, job.s5_thumb_cid]) {
    const key = s5.blobKeyFor(cid);
    if (key) urls.push(`${config.PUBLIC_BASE_URL}/blob/${key}`, `${config.PUBLIC_BASE_URL}/blob/${key}.obao`);
  }
  return urls;
}

// `fields` are the job columns that type reports; `files` lists every path
// the bytes could occupy -- public, premium, and still at the scan gate.
const MEDIA_TYPES = { images: 'image', videos: 'video', audio: 'audio' };

const KINDS = {
  images: {
    noun: 'image',
    fields: ['width', 'height'],
    files: (id) => ['.webp', '.jpg', '.png'].flatMap((ext) => [
      path.join(config.IMAGES_DIR, `${id}${ext}`),
      path.join(config.PRIVATE_IMAGES_DIR, `${id}${ext}`),
      path.join(config.PENDING_IMAGES_DIR, `${id}${ext}`),
    ]),
  },
  videos: {
    noun: 'video',
    fields: ['thumbnail_url', 'duration_sec', 'width', 'height'],
    files: (id) => [
      ...['.mp4', '.webm'].flatMap((ext) => [
        path.join(config.VIDEOS_DIR, `${id}${ext}`),
        path.join(config.PRIVATE_VIDEOS_DIR, `${id}${ext}`),
        path.join(config.PENDING_VIDEOS_DIR, `${id}${ext}`),
      ]),
      path.join(config.THUMBS_DIR, `${id}.jpg`),
      path.join(config.PENDING_THUMBS_DIR, `${id}.jpg`),
    ],
  },
  audio: {
    noun: 'audio file',
    fields: ['duration_sec'],
    files: (id) => [
      path.join(config.AUDIO_DIR, `${id}.m4a`),
      path.join(config.PRIVATE_AUDIO_DIR, `${id}.m4a`),
      path.join(config.PENDING_AUDIO_DIR, `${id}.m4a`),
    ],
  },
};

const pick = (job, keys) => Object.fromEntries(keys.map((k) => [k, job[k]]));

function makeRouter(kind) {
  const { noun, fields, files } = KINDS[kind];
  const router = express.Router();

  const validateId = (req, res, next) => (jobs.ULID_REGEX.test(req.params.id)
    ? next()
    : res.status(400).json({ error: `Invalid ${noun} id` }));

  // Master key or the job's own scoped token. 401 whether or not the id
  // exists, so real ids can't be probed.
  router.get('/:id/status', validateId, async (req, res, next) => {
    try {
      const job = await jobs.get(req.params.id);
      if (!isAuthorized(req) && !(job && matchesUploadToken(req, job.upload_token))) {
        return res.status(401).json({ error: 'Invalid or missing upload key' });
      }
      if (!job) return res.status(404).json({ error: 'Not found' });
      return res.json({
        ...pick(job, ['id', 'state', 'url', ...fields, 'error', 'filename', 'community_id']),
        // The stored size, not the upload: everything is re-encoded on the
        // way in (the upload size until then). What the main API charges a
        // community's quota for.
        bytes: await forever.bytesOf(job),
        s5_cid: mirror.publicCid(job),
        scan_reasons: scan.publicReasons(job),
        scan_message: scan.publicMessage(job),
        ...forever.publicFields(job),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/:id', requireUploadKey, validateId, async (req, res, next) => {
    try {
      const { id } = req.params;
      const job = await jobs.get(id);
      if (!job) return res.status(404).json({ error: 'Not found' });
      // A document deleted here would lose its record and its backend copy but
      // keep its bytes: this router cannot reach DOCUMENTS_DIR, and nothing
      // would point at them afterwards. /documents/:id is the only way.
      if (job.media_type && job.media_type !== MEDIA_TYPES[kind]) {
        return res.status(404).json({ error: 'Not found' });
      }
      // Ids are public: a user-driven delete carries the verified requester
      // in x-delete-owner. Master-key calls without it are unrestricted.
      const requester = req.headers['x-delete-owner'];
      if (requester && job.owner && requester !== job.owner) {
        return res.status(403).json({ error: `Not the owner of this ${noun}` });
      }
      // A Turbo upload cannot be called back once sent. Deleting now would
      // report "gone" and then the permanent copy would land anyway; wait for
      // it to finish and the report will say so. 'pending' is fine: the queued
      // task finds no job and stops.
      if (job.arweave_state === 'uploading') {
        return res.status(409).json({ error: 'arweave_upload_in_progress', message: 'A permanent copy is being written; retry once arweave_state settles' });
      }
      await Promise.all([
        ...files(id).map((p) => fsp.rm(p, { force: true })),
        fsp.rm(path.join(config.TUS_DIR, id), { force: true }),
        fsp.rm(path.join(config.TUS_DIR, `${id}.json`), { force: true }),
      ]);

      // Returned, not swallowed: caller needs to know whether it's really
      // deleted (s3d), merely unpinned (S5), or still on Arweave for good
      // before telling a user it's gone.
      const storage = await mirror.purge(job);

      // After the bytes are gone, so a purge can never beat the deletion and
      // let the edge re-cache what it just dropped.
      const cdn = await cdnCache.purge(cachedUrls(kind, id, job));

      await jobs.remove(id);
      return res.json({ deleted: id, storage, cdn });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = makeRouter;

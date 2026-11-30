const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');

const config = require('../config');
const jobs = require('./jobs');
const queue = require('./queue');
const mirror = require('./mirror');
const s5 = require('./s5');
const arweave = require('./arweave');
const resolve = require('./resolve');
const scan = require('./scan');
const ffmpeg = require('./ffmpeg');
const { scanMedia } = require('./scanmedia');
const logger = require('./logger');
const { exists } = require('../utils/fs');

/*
| Forever mode: a second, permanent copy of a published file on Arweave.
|
| Strictly additive to the normal path. The job keeps its S5 CID and /cdn URL;
| it gains arweave_state / arweave_id, and the main API puts the id on chain.
| Only a job the scan gate already cleared and S5 already holds is eligible,
| and the bytes sent are checked against the S5 CID first, so the S5-CID tag
| on the data item is always true.
|
| States: pending -> uploading -> published | failed. 'failed' is never
| retried on its own: every attempt costs credits, so the caller asks again.
*/

// Slot states a push can be retried from. 'skipped' is a file published
// before S5_TYPES covered its type; 'pending' is a /promote still queued.
const PUSHABLE = ['deferred', 'failed', 'pending', 'skipped'];

function typeAllowed(mediaType) {
  return config.ARWEAVE_TYPES.includes(mediaType);
}

// What would be paid for: the published file, not the upload -- everything is
// re-encoded on the way in. job.size only when the local copy is gone.
async function bytesOf(job) {
  const file = mirror.fileFromJob(job);
  const local = file ? mirror.localPathFor(job, file) : null;
  if (local) {
    try {
      return (await fsp.stat(local)).size;
    } catch {}
  }
  return job.size || 0;
}

// Why a job may not go forever, or null. Shared by the estimate and the POST
// so the two can never disagree.
async function refusal(job, { kind } = {}) {
  if (!job) return { status: 404, error: 'Media not found' };
  if (job.state !== 'ready') return { status: 409, error: 'not_published', state: job.state };
  // The permanence a paywall cannot survive: a data item is public to anyone with the id.
  if (job.visibility === 'private') return { status: 409, error: 'premium_media_is_never_permanent' };
  if (!typeAllowed(job.media_type)) return { status: 409, error: 'arweave_not_enabled_for_type' };
  if (kind && mirror.kindFor(job.media_type) !== kind) {
    return { status: 400, error: 'kind_does_not_match_media', expected: mirror.kindFor(job.media_type) };
  }
  if (!mirror.targetsS5({ mediaType: job.media_type, visibility: 'public' })) {
    return { status: 409, error: 'not_on_s5', message: 'S5 is the player; Arweave is only ever the second copy' };
  }
  // Published elsewhere (s3d, before S5 covered its type) with nothing to
  // retry: the estimate must not quote what the upload cannot do.
  if (!job.s5_cid && !PUSHABLE.includes(job[mirror.SLOTS.main.state])) {
    return { status: 409, error: 'not_on_s5', message: 'this file has no S5 copy and no push to retry' };
  }
  const bytes = await bytesOf(job);
  if (config.ARWEAVE_MAX_BYTES > 0 && bytes > config.ARWEAVE_MAX_BYTES) {
    return { status: 413, error: 'over_permanence_cap', max_bytes: config.ARWEAVE_MAX_BYTES };
  }
  return null;
}

function publicFields(job) {
  if (!job || !job.arweave_state) return {};
  const refused = job.arweave_state === 'failed' && job.arweave_error === 'scan_rejected';
  const asRejected = { state: 'rejected', media_type: job.media_type, scan_labels: job.arweave_scan_labels };
  return {
    arweave_state: job.arweave_state,
    arweave_id: job.arweave_id || null,
    arweave_url: job.arweave_id ? arweave.gatewayUrl(job.arweave_id) : null,
    // The caller tells the author why; a code (arweave_credits_low) or a message.
    arweave_error: job.arweave_state === 'failed' ? job.arweave_error || null : null,
    ...(refused ? { arweave_reasons: scan.publicReasons(asRejected), arweave_message: scan.publicMessage(asRejected) } : {}),
  };
}

// The one copy nobody can take down, so it alone passes the scan gate. Always
// fail closed, whatever SCAN_FAIL_OPEN says: a wrong pass here is permanent.
async function scanForever(job, filePath) {
  if (!scan.enabled() || !['image', 'video'].includes(job.media_type)) return null;
  const framesDir = config.PENDING_THUMBS_DIR;
  await fsp.mkdir(framesDir, { recursive: true });
  const thumb = job.media_type === 'video' ? path.join(framesDir, `.${job.id}.forever.jpg`) : null;
  try {
    if (thumb) await ffmpeg.makeThumbnail(filePath, thumb, Math.min(3, (job.duration_sec || 0) / 2));
    return await scanMedia(job, {
      file: filePath, thumb, immutable: true, framesDir,
    });
  } catch (err) {
    throw Object.assign(new Error(`scan_unavailable: ${err.message}`), { code: 'scan_unavailable' });
  } finally {
    if (thumb) await fsp.rm(thumb, { force: true });
  }
}

// Reuses another job's data item when the bytes are identical: S5 already
// stores them once, and paying Turbo twice for the same file buys nothing.
async function existingIdForCid(cid, excludeId) {
  const other = await jobs.findOther(excludeId, (j) => j.s5_cid === cid && j.arweave_id);
  return other ? other.arweave_id : null;
}

/*
| Makes sure the job is on S5, and waits for it.
|
| The push runs on the publish lane, not here: the main API calls /promote
| and /arweave back to back, so a promote for this very file is usually still
| queued there. Joining that lane lands behind it instead of uploading the
| same video beside it. The state is re-read when the turn comes, since by
| then the promote has normally done the work.
*/
function ensureOnS5(id, job) {
  if (job.s5_cid) return Promise.resolve(job);
  const state = job[mirror.SLOTS.main.state];
  if (!PUSHABLE.includes(state)) {
    return Promise.reject(new Error(`not on S5 and no push to retry (mirror_state ${state || 'unset'})`));
  }
  return new Promise((resolve, reject) => {
    queue.push(async () => {
      try {
        let now = await jobs.get(id);
        if (now && !now.s5_cid && PUSHABLE.includes(now[mirror.SLOTS.main.state])) {
          await mirror.retry(id, { force: true, states: [now[mirror.SLOTS.main.state]] });
          now = await jobs.get(id);
        }
        if (!now || !now.s5_cid) throw new Error('S5 push did not produce a CID');
        resolve(now);
      } catch (err) {
        reject(err);
      }
    }, queue.PUBLISH_LANE);
  });
}

// The local file when it still hashes to the CID, else a verified restore
// from S5 into a temp path the caller removes. S5 is the reference: a local
// copy that drifted (a bad restore, a disk fault) must not be what gets paid
// for, and must not make every retry fail the same way.
async function sourceFor(job, file) {
  const local = mirror.localPathFor(job, file);
  if (!local) throw new Error(`no local path for media type ${job.media_type}`);
  if (await exists(local)) {
    const { cid, size } = await s5.hashFile(local);
    if (cid === job.s5_cid) return { filePath: local, size, temp: false };
    logger.warn({ id: job.id, local: cid, s5: job.s5_cid }, 'forever: local bytes differ from S5, restoring');
  }

  const tmp = path.join(path.dirname(local), `.${file}.arweave`);
  await s5.getToFile({ cid: job.s5_cid, filePath: tmp });
  const { cid, size } = await s5.hashFile(tmp);
  if (cid !== job.s5_cid) throw new Error(`restored bytes differ from S5 (${cid} vs ${job.s5_cid})`);
  return { filePath: tmp, size, temp: true };
}

async function checkCredits(bytes) {
  const need = await arweave.cost(bytes);
  const have = await arweave.balance();
  const floor = BigInt(Math.max(0, Math.floor(config.ARWEAVE_MIN_BALANCE_WINC)));
  if (have < need + floor) {
    logger.error({ need: need.toString(), have: have.toString(), floor: floor.toString() }, 'ARWEAVE CREDITS LOW, forever uploads refused');
    const err = new Error('arweave_credits_low');
    err.code = 'arweave_credits_low';
    throw err;
  }
  return need;
}

async function archive(id) {
  let job = await jobs.get(id);
  if (!job) return;
  if (job.arweave_id) return;

  const file = mirror.fileFromJob(job);
  if (!file) {
    await jobs.patch(id, { arweave_state: 'failed', arweave_error: 'job has no file' });
    return;
  }

  let source = null;
  try {
    job = await ensureOnS5(id, job);
    source = await sourceFor(job, file);

    const verdict = await scanForever(job, source.filePath);
    if (verdict) {
      await jobs.patch(id, {
        scan_phash: verdict.phash || null,
        arweave_scan_score: verdict.score,
        arweave_scan_labels: verdict.labels || [],
        arweave_scan_providers: verdict.providers || [],
      });
      if (verdict.verdict === scan.VERDICT.REJECT) {
        logger.warn({ id, labels: verdict.labels }, 'forever: refused by scan');
        await jobs.patch(id, { arweave_state: 'failed', arweave_error: 'scan_rejected' });
        return;
      }
    }

    const reused = await existingIdForCid(job.s5_cid, id);
    if (reused) {
      await jobs.patch(id, {
        arweave_state: 'published', arweave_id: reused, arweave_error: null, arweave_at: new Date().toISOString(),
      });
      logger.info({ id, cid: job.s5_cid, arweave_id: reused }, 'forever: reused an existing data item');
      return;
    }

    const { size } = source;
    if (config.ARWEAVE_MAX_BYTES > 0 && size > config.ARWEAVE_MAX_BYTES) {
      throw new Error(`over_permanence_cap: ${size} > ${config.ARWEAVE_MAX_BYTES}`);
    }
    await checkCredits(size);

    // From here a restart can no longer tell whether Turbo charged us, so the
    // boot sweep marks 'uploading' as failed instead of retrying it blind.
    // Minutes may have passed since the job was read (the publish lane, the
    // hash): a delete in that window means nothing to pay for.
    if (!(await jobs.patch(id, { arweave_state: 'uploading', arweave_error: null }))) {
      logger.warn({ id }, 'forever: media deleted before upload, nothing sent');
      return;
    }

    const tags = [
      { name: 'App-Name', value: 'Serey' },
      { name: 'S5-CID', value: job.s5_cid },
      { name: 'Serey-Media-Id', value: id },
      ...(job.owner ? [{ name: 'Serey-Author', value: String(job.owner) }] : []),
    ];
    const { id: arweaveId, bytes, winc } = await arweave.putFile({
      filePath: source.filePath,
      contentType: resolve.contentTypeFor(file),
      tags,
    });

    const gateway = await arweave.stat(arweaveId);
    const recorded = await jobs.patch(id, {
      arweave_state: 'published',
      arweave_id: arweaveId,
      arweave_error: null,
      arweave_at: new Date().toISOString(),
      arweave_bytes: bytes,
      arweave_winc: winc,
      arweave_gateway: gateway,
    });
    // Deleted meanwhile: never resurrect the record. The copy exists and was
    // paid for, and the only honest thing left is to say so loudly.
    if (!recorded) {
      logger.error({ id, cid: job.s5_cid, arweave_id: arweaveId }, 'FOREVER COPY LANDED FOR DELETED MEDIA, it is permanent');
      return;
    }
    logger.info({ id, cid: job.s5_cid, arweave_id: arweaveId, bytes, winc, gateway }, 'forever: published to arweave');
  } catch (err) {
    logger.error({ id, err: err.message }, 'forever: arweave publish failed');
    await jobs.patch(id, { arweave_state: 'failed', arweave_error: err.code || err.message });
  } finally {
    if (source && source.temp) await fsp.rm(source.filePath, { force: true });
  }
}

/*
| The verdict the Arweave push would reach, asked before the post is published.
|
| Without it a refused file is only found minutes after the post went live,
| looking like any other post. The push scans again, but the same bytes hit
| the verdict cache (sha256-keyed), so the two cannot disagree for a day.
*/
async function check(job) {
  if (!scan.enabled() || !['image', 'video'].includes(job.media_type)) return { verdict: scan.VERDICT.CLEAN };
  const file = mirror.fileFromJob(job);
  if (!file) throw new Error('job has no file');

  // A deferred editor upload is only on local disk; a published one may be only on S5.
  const local = mirror.localPathFor(job, file);
  let source = local && (await exists(local)) ? { filePath: local, temp: false } : null;
  try {
    if (!source) {
      if (!job.s5_cid) throw new Error('no local copy and no S5 copy');
      source = await sourceFor(job, file);
    }
    const verdict = await scanForever(job, source.filePath);
    if (!verdict || verdict.verdict !== scan.VERDICT.REJECT) return { verdict: scan.VERDICT.CLEAN };
    const asRejected = { state: 'rejected', media_type: job.media_type, scan_labels: verdict.labels };
    logger.warn({ id: job.id, labels: verdict.labels }, 'forever: refused by scan before publish');
    return {
      verdict: scan.VERDICT.REJECT,
      reasons: scan.publicReasons(asRejected),
      message: scan.publicMessage(asRejected),
    };
  } finally {
    if (source && source.temp) await fsp.rm(source.filePath, { force: true });
  }
}

/*
| The text of a Forever blog post.
|
| Documents are the deletable archive of a post's canonical bytes, kept off
| S5 on purpose. Forever is the one case where the author asks for the
| opposite, so this is a separate path from the media one: no S5, no CID, the
| bytes are checked against the sha256 the document was committed with. Small
| (MAX_DOCUMENT_BYTES) and synchronous -- seconds, not minutes -- so the
| caller gets the id in the same request and can put it on chain at once.
|
| The recover-on-boot sweep does not touch documents: nothing is queued here.
*/
// One upload per document at a time: the route is synchronous and a retry
// after a timeout would otherwise pay twice for the same bytes.
const documentFlights = new Map();

function archiveDocument({ job, filePath }) {
  if (job.arweave_id) return Promise.resolve({ id: job.arweave_id, already: true });
  if (documentFlights.has(job.id)) return documentFlights.get(job.id);
  const flight = archiveDocumentOnce({ job, filePath }).finally(() => documentFlights.delete(job.id));
  documentFlights.set(job.id, flight);
  return flight;
}

async function archiveDocumentOnce({ job, filePath }) {
  // Re-read: the caller's copy may predate another flight that just finished.
  const fresh = await jobs.get(job.id);
  if (!fresh) throw Object.assign(new Error('document deleted'), { code: 'not_found', status: 404 });
  if (fresh.arweave_id) return { id: fresh.arweave_id, already: true };

  const body = await fsp.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  if (job.sha256 && sha256 !== job.sha256) {
    throw new Error(`document bytes differ from their commitment (${sha256} vs ${job.sha256})`);
  }

  // Same bytes already there, under any document: one copy is enough.
  const other = await jobs.findOther(job.id, (j) => j.media_type === 'document' && j.sha256 === sha256 && j.arweave_id);
  let result;
  if (other) {
    result = { id: other.arweave_id, bytes: body.length, winc: null };
  } else {
    await checkCredits(body.length);
    result = await arweave.putFile({
      filePath,
      contentType: 'application/json',
      tags: [
        { name: 'App-Name', value: 'Serey' },
        { name: 'Content-SHA256', value: sha256 },
        { name: 'Serey-Document-Id', value: job.id },
        ...(job.owner ? [{ name: 'Serey-Author', value: String(job.owner) }] : []),
      ],
    });
  }

  const gateway = await arweave.stat(result.id);
  const recorded = await jobs.patch(job.id, {
    arweave_state: 'published',
    arweave_id: result.id,
    arweave_error: null,
    arweave_at: new Date().toISOString(),
    arweave_bytes: result.bytes,
    arweave_winc: result.winc,
    arweave_gateway: gateway,
  });
  if (!recorded) {
    logger.error({ id: job.id, sha256, arweave_id: result.id }, 'FOREVER COPY LANDED FOR DELETED DOCUMENT, it is permanent');
    throw Object.assign(new Error('document deleted during upload'), { code: 'not_found', status: 404 });
  }
  logger.info({ id: job.id, sha256, arweave_id: result.id, reused: !!other }, 'forever: document published to arweave');
  return { id: result.id, already: false, reused: !!other };
}

// Accepted, not done: a video takes minutes on Turbo. 'pending' is what the
// boot sweep re-queues.
async function enqueue(id) {
  if (!(await jobs.patch(id, { arweave_state: 'pending', arweave_error: null }))) {
    throw Object.assign(new Error('media deleted'), { code: 'not_found' });
  }
  queue.push(() => archive(id), queue.ARWEAVE_LANE);
}

// Boot only, never on a timer: it treats 'uploading' as interrupted, which is
// only true when nothing is in flight. That mark runs whether or not Arweave
// is still enabled -- a job left 'uploading' refuses every delete, and
// switching the feature off must not make a takedown impossible.
function recoverOnBoot() {
  const held = jobs.listByState(['ready'])
    .filter((job) => ['pending', 'uploading'].includes(job.arweave_state) && !job.arweave_id);
  if (!held.length) return;

  held.forEach((job) => {
    if (job.arweave_state === 'uploading') {
      // Cannot know whether the upload landed; a retry could pay twice.
      jobs.patch(job.id, { arweave_state: 'failed', arweave_error: 'interrupted by restart, ask again' })
        .catch((err) => logger.error({ id: job.id, err: err.message }, 'forever: could not mark interrupted upload'));
      logger.warn({ id: job.id }, 'forever: upload interrupted by restart, left failed');
    }
  });

  if (!arweave.enabled()) return;
  const pending = held.filter((job) => job.arweave_state === 'pending').slice(0, config.ARWEAVE_RECOVER_LIMIT);
  if (!pending.length) return;
  logger.info({ count: pending.length }, 'forever: requeueing pending arweave uploads');
  pending.forEach((job) => queue.push(() => archive(job.id), queue.ARWEAVE_LANE));
}

module.exports = {
  refusal, bytesOf, publicFields, enqueue, archive, archiveDocument, recoverOnBoot, check,
  documentInFlight: (id) => documentFlights.has(id),
};

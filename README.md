# Media Storage API

Resumable upload and storage for video, audio and images. Files arrive over
[tus](https://tus.io) so a dropped connection resumes, get normalised (ffmpeg,
sharp), get scanned, then published.

Public files go to **S5**, a content-addressing layer over
[Sia](https://sia.tech), and optionally get a permanent second copy on
[Arweave](https://arweave.org). Sia splits and encrypts a file across independent
hosts; S5 names it with a **CID**, the file's BLAKE3 hash. The hash is the
address, so anyone can verify the bytes they received. Change one byte and the
address changes, so a file cannot be swapped under a name that stays the same.

Paid files stay on local disk behind HMAC-signed URLs and never get a CID.

## In production

This is the storage service behind [Serey](https://serey.io), a publishing
infrastructure that about fifty platforms run on. Public media uploaded to
any of them is stored on Sia this way (`S5_TYPES` picks which kinds):

```
browser -> storage API -> S5 node -> s3d -> Sia network
```

Anyone can check that a Serey file is on S5 and unchanged at
[cid.serey.io](https://cid.serey.io), whose source is
[serey-cid-explorer](https://github.com/tangheng05/serey-cid-explorer).
[VERIFY.md](VERIFY.md) walks through doing it by hand.

## Architecture

```mermaid
flowchart LR
    client["Browser / platform"] -- "tus /files" --> tus["tus store"]
    tus --> convert["convert:<br/>ffmpeg / sharp"]
    convert --> pending["PENDING dir<br/>never served"]
    pending --> gate["scan gate:<br/>blocklist + classifier"]
    gate -- "reject" --> rejected["rejected,<br/>deleted"]
    gate -- "public, S5_TYPES" --> s5["S5 node"]
    gate -- "private, deferred<br/>or not S5" --> disk[("local disk")]
    disk -- "/promote" --> s5
    gate -. "SIA_MIRROR_TYPES" .-> s3d
    s5 --> s3d["s3d"]
    s3d --> sia[("Sia")]
    viewer["Viewer"] -- "GET /cdn" --> cdn["/cdn resolver"]
    cdn -- "has CID" --> s5
    cdn -- "no CID" --> disk
    cdn -. "S5 down" .-> arweave[("Arweave")]
    viewer -- "/videos, /images" --> disk
    paid["Paid viewer"] -- "signed /media" --> disk
    peers["S5 peers"] -- "GET /blob" --> s3d
    main["Main API"] -- "POST /arweave" --> forever["Forever:<br/>verify CID + scan"]
    forever -- "Turbo" --> arweave
    main -- "/documents" --> docs["documents"]
    docs --> s3d
    docs -- "/:id/arweave" --> arweave
    main -- "/archive" --> export["zip export"]
    export -- "same lookup" --> cdn
    main -- "DELETE" --> purge["delete:<br/>disk, S5 blob, s3d"]
    mod["Moderator"] -- "/moderation/blocklist" --> gate
```

## Pipeline

```
POST /files       create a job, validate the type
PATCH chunks      resumable, written to a tus store
complete          convert -> a PENDING dir nothing serves
                  scan -> publish
```

The gate is at publication, not the storage push: serving the bytes is what
creates exposure, local disk included. Converted output waits in a
`PENDING_*_DIR` no route and no nginx block will serve, and only a clean
verdict moves it.

Public media publishes to S5 under a URL on your own hostname with the job's
ULID in the path; `/cdn` resolves that to a CID server-side, so no CID lands in
a database row and the backend stays swappable. Since a CID cannot be
withdrawn, a public file can never become paid — the visibility route returns
409 once it is on S5. Declare `visibility: 'private'` in `Upload-Metadata` at
create time instead.

An upload sending `defer_publish` in its tus metadata stays on local disk after
the scan and reaches S5 only when `/promote` is called. The URL is the `/cdn`
one from the start, so an editor can embed it in a draft and promoting on
publish rewrites nothing. Use it on surfaces that have a draft step; without
it, an abandoned draft is on S5 permanently and cannot be withdrawn.

Only the uploading surface knows whether a publish step is coming, which is why
this is per-upload rather than a deployment setting. A surface that saves as it
goes must not defer: nothing would ever call `/promote` and its files would
never reach Sia. `S5_PROMOTE_ON_PUBLISH` sets the default for uploads that say
nothing, and should stay off for that reason.

## Documents

Post bodies and other text, held so they can be **deleted**. `POST /documents`
writes the bytes, pushes a copy to s3d under `private/documents/` and returns
their sha256; the caller publishes that hash and keeps the id. `DELETE` removes
both copies and reports what happened to each.

s3d bin-packs small objects before uploading, so a few KB of post body does not
cost a whole 4 MiB sector. It also buffers on local disk first, so a successful
write means s3d accepted the bytes, not that they are on Sia yet.

Documents never reach S5 and are never publicly served. The hash is a
commitment, not an address: it proves the bytes, and once they are gone it
resolves to nothing. That is the whole difference from a CID.

Deleting media removes the blob from the s3d bucket the S5 node stores it in,
so the CID stops resolving. S5 documents no unpin, but the bucket is ours. A
blob another job still references is left alone -- identical uploads are one
stored file, so deleting for one job would take the other's bytes with it.

## Forever

Off unless `ARWEAVE_ENABLED`. A public file that is already on S5 can get a
second copy on **Arweave**, uploaded through Turbo and paid once from a
platform wallet. That copy has no unpin and no delete, not even for us. S5
stays the player and the `/cdn` URL does not change; Arweave is the archive,
and the fallback `/cdn` redirects to when S5 is down.

```
POST /media/:kind/:file/arweave     202, then poll /status for arweave_state
GET  /media/:kind/:file/arweave/estimate   cost in winc (and USD) before asking
```

Both take `x-arweave-key: <ARWEAVE_API_KEY>`, **not** the upload key. This
service knows no users, so who may go forever -- a membership, a fee, a quota
-- is the main API's decision, and a separate key is what stops anyone holding
the upload key from spending credits around it.

The bytes are hashed against the S5 CID before they are paid for, so the
`S5-CID` tag on the data item is always true; a local copy that drifted is
replaced by a verified restore from S5, and a deferred upload is pushed to S5
first. Identical bytes reuse one data item. Paywalled media, anything not
`ready`, and anything over `ARWEAVE_MAX_BYTES` are refused. A failed upload
stays `failed` until asked again: every attempt costs money. An upload
interrupted by a restart is marked failed too, since a blind retry could pay
twice.

A blog's text goes too: `POST /documents/:id/arweave` copies a document's
canonical bytes, checked against the sha256 it was committed with. Same key,
synchronous (a document is small), idempotent, and the one route that sends
text anywhere it cannot be deleted from -- the author asked for exactly that.

`DELETE` still removes every copy we hold and reports `arweave: permanent:<id>`
so the caller can tell the user what did not go. While an upload is in flight
it answers 409 `arweave_upload_in_progress`: a Turbo upload cannot be called
back, and a delete that said "gone" would be wrong minutes later. `s5_cid` is shown for a
forever job whatever `S5_EXPOSE_CID` says: it is already public in the data
item's tags, and the main API needs it for the chain record.

## Auth

`x-upload-key: <UPLOAD_API_KEY>` on every upload, status and delete.

`UPLOAD_API_KEY` is the master key and stays server-side. Creating an upload
also returns `X-Upload-Token`, scoped to that one job: it can send chunks,
cancel the upload while it is unfinished and poll its status, but delete
nothing published, so a browser or an auditor never needs the master key
(`scripts/grant-upload.js` mints one). `/moderation/*` needs its own
`MODERATION_API_KEY`.

## Routes

| Method | Path | |
|---|---|---|
| POST/PATCH/HEAD | `/files[/:id]` | tus 1.0.0; type from the mimetype |
| GET | `/{videos,images,audio}/:id/status` | `state`, `url`, `s5_cid`, plus per-type fields |
| DELETE | `/{videos,images,audio}/:id` | file, thumbnail, backend copy |
| GET | `/media/:kind/:file` | paid delivery, signed URL required |
| POST | `/media/:kind/:file/visibility` | flip public/private; 409 once on S5 |
| POST | `/media/:kind/:file/promote` | queue the S5 push (202); idempotent |
| POST | `/media/:kind/:file/arweave` | queue the Arweave copy (202); arweave key |
| GET | `/media/:kind/:file/arweave/estimate` | what that would cost; arweave key |
| GET | `/media/arweave/rate` | USD and winc per GiB, for dollar grants; arweave key |
| GET | `/media/cids?ids=a,b` | S5 CIDs of public media, max 50; upload key, needs `S5_CID_LOOKUP_ENABLED` |
| POST | `/documents/:id/arweave` | permanent copy of a post's text (200, sync); arweave key |
| GET | `/cdn/:kind/:file` | resolves a ULID to its CID, proxies the bytes |
| POST | `/documents` | archive raw text, returns its sha256 |
| GET | `/documents/:id` | read it back; master key only |
| DELETE | `/documents/:id` | destroy it, on disk and on s3d |
| GET | `/blob/1/:name` | S5 blob store, read-only, for S5 peers |
| POST | `/archive` | build an export of a user's files, returns a ticket; master key |
| GET | `/archive/:ticket` | stream that export as a zip; the ticket is the credential |
| POST | `/moderation/blocklist` | blocklist a hash by `phash` or job id |
| GET | `/moderation/stats` | verdict counts and thresholds |
| GET | `/health` | liveness |

States: `uploading → queued → processing → scanning → ready | rejected |
failed`. `scan_reasons` is populated only on `rejected`. `s5_cid` needs
`S5_EXPOSE_CID=true` (or a forever job) and is permanent once shown.
`arweave_state` is `pending → uploading → published | failed`, with
`arweave_id` and `arweave_url` once published, `arweave_error` on `failed`.

## Limits

2GB per file, 20MB images, 30 uploads per IP per hour.

- **Video** mp4, mov, mkv, webm, avi, m4v, ffprobe-checked.
- **Audio** mp3, wav, m4a, aac, ogg, opus, flac → AAC/M4A.
- **Image** jpeg, png and webp keep their format, the rest become WebP. Long
  edge 2560px, never upscaled. EXIF orientation baked in, the rest including
  GPS dropped. BMP and SVG refused.

Images are re-encoded even when the format survives, so the CID addresses the
published file, not the upload.

## Scanning

Off unless `SCAN_ENABLED`. A perceptual-hash blocklist first, then optionally a
classifier (HTTP endpoint, Google Vision, or Gemini). Video is scanned through
`SCAN_VIDEO_FRAMES` sampled frames — the default of 1 only sees the thumbnail,
so raise it before putting video on S5. Animated images are judged on frames
spread across the animation, not only the first.

Verdicts are cached by the exact bytes and the threshold that applied: the
classifier is not deterministic, so otherwise a refusal could be retried until
it drew a low score. Thresholds are
stricter for S5. A broken scanner fails closed and the file waits in
`scanning`.

`SCAN_UPLOADS=true` scans every upload; off, only the Forever copy is scanned.
`SCAN_FALLBACK_PROVIDERS` (e.g. `grok`) replaces a classifier that errors, such as
a Gemini rate limit, instead of holding the upload; a reject never falls back.

`SCAN_CONCURRENCY` (default 4) is how many scans run at once. That lane waits
on the network, so 1 would queue every uploader behind every other one; the
ffmpeg and sharp lanes stay serial because they are CPU-bound.

**Not a CSAM solution** — that needs hash matching against a known database and
brings its own reporting obligations.

## Running it

```bash
npm install
cp .env.example .env    # set UPLOAD_API_KEY; ffmpeg and ffprobe on PATH
npm start
npm test
npm run lint
```

`MEDIA_SIGNING_SECRET` starts empty and fails closed, so paid delivery is dead
locally until set. `scripts/` holds the operational tools; each prints its own
usage.

## Notes

- [deploy/SETUP.md](deploy/SETUP.md) — VPS runbook.
- [deploy/OPERATIONS.md](deploy/OPERATIONS.md) — health checks, known failures
  and what has to survive a server move. A broken backend looks healthy from
  the front end, so health is read from the job store.
- [deploy/s5/README.md](deploy/s5/README.md) — the S5 node and s3d, the
  `cdnUrls` setting without which every node read fails, and where the S5 spec
  disagrees with a real node. The constants in `src/services/s5.js` follow the
  node, not the docs; `scripts/s5-probe-tus.js` re-derives them.
- [VERIFY.md](VERIFY.md) — how an outsider verifies the storage claims with no
  credentials.

Delivery comes from this server: other nodes can locate a file but not serve
it, since the Sia copies are ciphertext. That is durability, not high
availability.

## License

[MIT](LICENSE) © tangheng05

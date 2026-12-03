# Media Storage API

Upload and storage service for video, audio and images. It runs behind
[Serey](https://serey.io).

- Uploads use [tus](https://tus.io), so they resume after a dropped connection.
- Files are converted with ffmpeg and sharp, scanned, then published.
- Public files go to S5 on [Sia](https://sia.tech) and get a CID (BLAKE3 hash).
- Paid files stay on local disk behind signed URLs and never get a CID.
- Public files can get a permanent copy on [Arweave](https://arweave.org).

You can check any Serey file at [cid.serey.io](https://cid.serey.io)
([source](https://github.com/tangheng05/serey-cid-explorer)), or by hand with
[VERIFY.md](VERIFY.md).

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

## How it works

- **Upload:** files are converted into a pending folder and only served after
  the scan passes.
- **Public files** are served from `/cdn/:kind/:file`. They can't be made
  private later, so set `visibility: 'private'` when uploading.
- **Deferred:** `defer_publish` keeps a file local until `/promote`. Use it
  for drafts.
- **Documents:** post text is stored on disk and in s3d, never on S5.
- **Delete** removes the local file and the S5 blob, so the CID stops working.

## Forever (Arweave)

Off unless `ARWEAVE_ENABLED`. Makes a permanent copy of a public file on
Arweave. It can't be deleted.

- The bytes are checked against the S5 CID and scanned before paying.
- Identical files share one copy.
- Private files and files over `ARWEAVE_MAX_BYTES` are refused.
- Failed uploads are not retried automatically.
- Uses `x-arweave-key`, not the upload key.

## Auth

- `x-upload-key: <UPLOAD_API_KEY>`: master key, server-side only.
- `X-Upload-Token`: returned when an upload is created. It can send chunks,
  cancel, and poll status for that one job. `scripts/grant-upload.js` mints one.
- `x-arweave-key: <ARWEAVE_API_KEY>`: Forever routes.
- `MODERATION_API_KEY`: `/moderation/*`.

## Routes

| Method | Path | |
|---|---|---|
| POST/PATCH/HEAD | `/files[/:id]` | tus upload |
| GET | `/{videos,images,audio}/:id/status` | job state and URLs |
| DELETE | `/{videos,images,audio}/:id` | delete file, thumbnail and backend copy |
| GET | `/cdn/:kind/:file` | public file, proxied from S5 |
| GET | `/media/:kind/:file` | paid file, signed URL |
| POST | `/media/:kind/:file/visibility` | public/private; 409 once on S5 |
| POST | `/media/:kind/:file/promote` | push a deferred file to S5 |
| POST | `/media/:kind/:file/arweave` | queue the Arweave copy |
| GET | `/media/:kind/:file/arweave/estimate` | Arweave cost |
| GET | `/media/arweave/rate` | Arweave price per GiB |
| GET | `/media/cids?ids=a,b` | CIDs for up to 50 files (`S5_CID_LOOKUP_ENABLED`) |
| POST | `/documents` | store text, returns sha256 |
| GET | `/documents/:id` | read text back |
| DELETE | `/documents/:id` | delete text |
| POST | `/documents/:id/arweave` | permanent copy of text |
| GET | `/blob/1/:name` | read-only S5 blob store for S5 peers |
| POST | `/archive` | start a zip export, returns a ticket |
| GET | `/archive/:ticket` | download the zip |
| POST | `/moderation/blocklist` | block a hash or job id |
| GET | `/moderation/stats` | scan stats |
| GET | `/health` | health check |

Job states: `uploading → queued → processing → scanning → ready | rejected | failed`.

Arweave states: `pending → uploading → published | failed`.

`s5_cid` is only returned with `S5_EXPOSE_CID=true` or for Forever files.

## Limits

2 GB per file, 20 MB per image, 30 uploads per IP per hour.

- **Video:** mp4, mov, mkv, webm, avi, m4v.
- **Audio:** mp3, wav, m4a, aac, ogg, opus, flac. Converted to AAC/M4A.
- **Image:** jpeg, png and webp keep their format, others become WebP. Max
  2560px on the long edge. EXIF and GPS removed. BMP and SVG refused.

## Scanning

Off unless `SCAN_ENABLED`. Checks a perceptual-hash blocklist, then a
classifier (HTTP endpoint, Google Vision or Gemini).

- `SCAN_UPLOADS=true` scans every upload. Off, only Forever copies are scanned.
- `SCAN_FALLBACK_PROVIDERS` (e.g. `grok`) is used when the main classifier
  errors.
- `SCAN_VIDEO_FRAMES` sets how many video frames are checked (default 1, the
  thumbnail).
- `SCAN_CONCURRENCY` sets parallel scans (default 4).
- If the scanner is down, files wait in `scanning` and are retried hourly.
- Results are cached per file, so retrying won't change the verdict.

This is not a CSAM solution.

## Running

```bash
npm install
cp .env.example .env    # set UPLOAD_API_KEY; needs ffmpeg and ffprobe
npm start
npm test
npm run lint
```

Set `MEDIA_SIGNING_SECRET` for paid delivery to work. Tools for operations are
in `scripts/`.

## Docs

- [deploy/SETUP.md](deploy/SETUP.md): server setup
- [deploy/OPERATIONS.md](deploy/OPERATIONS.md): health checks and known issues
- [deploy/s5/README.md](deploy/s5/README.md): S5 node and s3d setup
- [VERIFY.md](VERIFY.md): verify files without credentials

## License

[MIT](LICENSE) © tangheng05

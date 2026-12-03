# Independent verification: decentralised media storage

Hand this to anyone — an outside engineer, an AI agent with a shell, an auditor
— and they can verify the operator's public media claims without any
credentials and without trusting the operator's own systems.

The verifier uploads their own file, obtains its identifier themselves, and
then proves the stored bytes match it. Nothing is taken on the operator's word.

> **The master key is never shared.** The verifier is issued a token scoped
> to a single upload. It stops accepting chunks when that upload completes,
> and the most it can remove is its own unfinished upload.

## One handshake, then it is self-service

To get an upload token, email chhaylem@serey.io with your file's name, size
and type. The operator runs one command and returns three values:

```bash
UPLOAD_API_KEY=<master key> node scripts/grant-upload.js <filename> <bytes> <mimetype>
```

It prints `UPLOAD_URL`, `TOKEN` and `STATUS_URL`. Hand those over. Everything
after that the verifier does alone.

The operator must also have `S5_EXPOSE_CID=true` set, or the status endpoint
withholds the CID by design.

---

## What is being claimed

1. The file is stored on the **Sia network**, split and encrypted across many
independent hosts.
2. Its identifier is a **CID** — a BLAKE3 hash of the content — so the bytes can
be proven unaltered by anyone.
3. **Any S5 node can locate it by CID**, not only the operator's.

Step 3 below is the one that actually proves something. The rest is context.

---

## Step 1 — Upload the file and read back its own CID

Send the bytes with a single tus request, using the scoped token:

```bash
FILE=<your file>

curl -s -X PATCH "$UPLOAD_URL" \
  -H "x-upload-key: $TOKEN" \
  -H "tus-resumable: 1.0.0" \
  -H "upload-offset: 0" \
  -H "content-type: application/offset+octet-stream" \
  --data-binary "@$FILE" \
  -o /dev/null -w 'patch: %{http_code}\n'
```

`204` means accepted. Now poll until processing finishes — the file is
converted, scanned, and published:

```bash
for i in $(seq 1 40); do
  curl -s "$STATUS_URL" -H "x-upload-key: $TOKEN" | tee /tmp/status.json; echo
  grep -q '"state":"ready"\|"state":"rejected"\|"state":"failed"' /tmp/status.json && break
  sleep 2
done
```

Record from the final response: `state`, `url`, and **`s5_cid`**.

**Pass condition:** `state` is `ready` and `s5_cid` is a string beginning with
`z`. That CID was produced by the storage system from the published file —
you did not receive it from anyone.

The published file is not byte-for-byte your upload: images are re-encoded
and stripped of location and device tags, and videos are remuxed. So the
checks below compare the CID with the file the service publishes at `url`,
not with your original.

## Step 2 — Resolve that CID on a node the operator does not control

Open **https://cid.one/** and paste the `s5_cid` from Step 1.

Record:

- **Size** in bytes
- **Multihash type** — expect `BLAKE3 256-bits (0x1f)`
- **Hash** — the 64-character hex string
- **Available Storage Locations** — the URL listed
- The line at the very bottom, e.g. `// fetched from https://s5.garden`

**Pass condition:** the bottom line names a node that is *not*
`storage.serey.io`. That means an independent node in the S5 network resolved
the identifier.

---

## Step 3 — Fetch the bytes and verify the hash yourself

This is the proof. Download from the storage location Step 2 reported, then
hash what you received:

```bash
curl -sL "<storage location URL from Step 2>" -o /tmp/blob.bin
ls -l /tmp/blob.bin
```

```bash
curl -sL "<the url field from Step 1>" -o /tmp/published.bin
b3sum /tmp/blob.bin /tmp/published.bin   # both must be identical
```

If `b3sum` is unavailable:

```bash
pip install blake3 -q
python3 -c "
import blake3
for f in ['/tmp/blob.bin', '/tmp/published.bin']:
    print(f, blake3.blake3(open(f,'rb').read()).hexdigest())"
```

**Pass conditions:**

- the file size matches the **Size** from Step 2
- the hash matches the **Hash** from Step 2
- the file served at `url` has the same hash, so visitors get exactly those bytes

A match means the bytes are provably the exact content the CID names. It cannot
be faked: changing one byte changes the hash. No trust in the operator is
required for this step.

---

## Step 4 — Confirm ordinary web delivery

```bash
curl -sI "<the url field from Step 1>"
```

**Pass condition:** `200` with an image `content-type`. JPEG and PNG keep
their format; other images are published as WebP.

This is the path a normal visitor's browser uses. It resolves the ULID to the
CID server-side, so the address stays stable even if the storage backend
changes later.

---

## Step 5 — Report

State plainly, with the values observed:

1. The CID the system produced for your own file.
2. Which node resolved it, and was it independent of the operator?
3. Did the fetched bytes hash to the value the CID claims, and match the file served at `url`?
4. Did normal web delivery return the image?

---

## What this does and does not prove

**Proved:** the content is addressed by its own hash, verifiable by anyone; an
independent node can find it; the bytes are on the Sia network.

**Not proved, and worth being honest about:** the bytes are *delivered* from
the operator's server. Other nodes can locate the file, but they fetch it
through the operator's gateway. This is a consequence of client-side encryption
— the copies on Sia hosts are ciphertext, and only the holder of the recovery
phrase can decrypt them, so no third party can serve the file on the operator's
behalf.

If that server is offline, the CID will not load, even though the bytes remain
safe on Sia. Recovery means standing up another gateway with the same recovery
phrase. That is a durability guarantee, not a high-availability one.

**Also worth stating:** a CID, once shared, is permanent. Anyone holding it can
fetch the file indefinitely and there is no way to revoke it. This is why only
public media is stored this way; paid content is served from local disk behind
expiring signed URLs and never gets a CID.

---

## Moderation, verified separately

Content scanning cannot be tested without an account, so it is a separate
exercise.

### Anyone with an account on the platform

Upload an ordinary photo through the site — it should publish normally. Then
upload one containing weapons or injury and report what happens.

**Expected, and it surprises people:** a legitimate photo of a firearm publishes
**normally**. Weapons are deliberately not a rejection category — a gun in a
photograph is not grounds for removal on a social platform, and counting it
would refuse ordinary pictures. Only sexual content and violence are scored,
against a single threshold. There is no human review queue, so a file at or
above it is refused, and one below it publishes.

### Operators only — the deterministic demonstration

This is the better demonstration because it cannot fail ambiguously.

1. Upload an image. It publishes.
2. Record its fingerprint on the blocklist (staff endpoint, requires the
operator key).
3. Upload the identical image again.

**Expected:** the second upload is refused with `rejected_by_scan`, and no file
is published. This shows that a takedown also prevents the same content from
being re-uploaded — using a local fingerprint comparison, with no AI involved
and no per-upload cost.

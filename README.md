# action-release-checksums

Internal GitHub Action for Themeisle/Codeinwp products. For every release zip
in the artifact directory it generates a **wp.org `plugin-checksums`-compatible**
per-file checksum manifest, written **next to the zip** as `<slug>.json`.

Generation only — the upload happens through the S3 sync step every product
`deploy.yml` already has (`jakejarvis/s3-sync-action` syncing `artifact/` to
`s3://downloads.themeisle.com/products/<folder>/<version|latest>/`). The
version folder therefore ends up with `<slug>.zip` + `<slug>.json`, which
`api.themeisle.com/checksum/{slug}/{version}` serves.

## Usage

Add one step **after the build/dist step and before the "Upload … to S3"
steps** (no secrets needed):

```yaml
- name: Generate file checksums
  uses: Codeinwp/action-release-checksums@main
```

## Inputs

| Input | Default | Description |
|---|---|---|
| `artifact_dir` | `artifact` | Directory containing the release `*.zip` files |
| `out_dir` | = `artifact_dir` | Where to write the `<slug>.json` manifests |
| `strict` | `true` | Fail the build when a zip cannot be processed |

## Outputs

- `manifests` — JSON array of the manifest file paths written.

## Manifest format

```json
{
  "plugin": "neve-pro-addon",          // or "theme": "neve"
  "version": "4.2.9",
  "type": "plugin",
  "source": "https://github.com/Codeinwp/<repo>/actions/runs/<id>",
  "zip": "neve-pro-addon.zip",
  "generated_at": "2026-08-20T00:00:00.000Z",
  "files": {
    "relative/path.php": { "md5": "…", "sha256": "…" }
  }
}
```

- `slug` = the zip's root folder (multi-zip artifact dirs like otter's get one
  manifest per zip).
- Paths are zip-relative, `/`-separated, sorted. Symlinks and directories are
  never hashed.
- `version`/`type` come from the `Plugin Name:`/`Theme Name:` + `Version:`
  headers inside the zip.

## Backfill

`bin/backfill.js` generates manifests for already-released zips (run locally
with AWS credentials, never in CI):

```bash
node bin/backfill.js --dry-run          # see what would be uploaded
node bin/backfill.js                    # ~3000 zips, idempotent, concurrency 4
node bin/backfill.js --only neve        # single product folder
```

Historical note for the backfill: hestia-pro releases ≤ 3.3.5 were uploaded
to `products/hestia/<version>/` (a `dist.sh` typo, fixed in
Codeinwp/hestia-pro#2977). When generating their manifests, write them to
`products/hestia-pro/<version>/hestia-pro.json` so the API resolves them —
`bin/backfill.js` needs a small slug-folder relocation step for that case
before it runs for real.

After a backfill, invalidate the API cache:

```bash
aws cloudfront create-invalidation --distribution-id EQDB4UF8EXYCD --paths "/checksum/*"
```

## Development

```bash
npm test   # node --test, zero dependencies
```

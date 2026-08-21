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

## Historical versions

Already-released zips were backfilled once (2026-08-21): the newest 5
version folders of every product under `products/` got their `<slug>.json`
(490 manifests, 0 failures). Hestia Pro versions ≤ 3.3.5 were uploaded to
`products/hestia/` by a since-fixed `dist.sh` typo (Codeinwp/hestia-pro#2977);
their manifests were written to `products/hestia-pro/<version>/` so the API
resolves them. The one-off script lived at `bin/backfill.js` and was removed
after the run — see git history if it is ever needed again.

## Development

```bash
npm test   # node --test, zero dependencies
```

#!/usr/bin/env node
'use strict';

/**
 * One-off backfill: generate <slug>.json next to every existing release zip
 * in s3://downloads.themeisle.com/products/.
 *
 * Runs locally with AWS credentials (aws CLI must be configured); it is NOT
 * part of the GitHub action. Idempotent: zips whose sibling manifest already
 * exists are skipped, so it can be re-run safely.
 *
 *   node bin/backfill.js [--bucket downloads.themeisle.com] [--prefix products/]
 *                        [--dry-run] [--concurrency 4] [--only <folder>]
 *   # afterwards (once the /checksum endpoint is live):
 *   aws cloudfront create-invalidation --distribution-id EQDB4UF8EXYCD --paths "/checksum/*"
 */

const { execFileSync, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildManifestFromZip } = require('../src/manifest');

function parseArgs(argv) {
  const args = {
    bucket: 'downloads.themeisle.com',
    prefix: 'products/',
    dryRun: false,
    concurrency: 4,
    only: '',
    recent: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--bucket':
        args.bucket = argv[++i];
        break;
      case '--prefix':
        args.prefix = argv[++i];
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--concurrency':
        args.concurrency = parseInt(argv[++i], 10) || 4;
        break;
      case '--only':
        args.only = argv[++i];
        break;
      case '--recent':
        args.recent = parseInt(argv[++i], 10) || 0;
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

function listKeys(bucket, prefix) {
  // aws s3api handles pagination for us via --output json + repeated calls
  // through the CLI's own paginator.
  const out = execFileSync(
    'aws',
    ['s3api', 'list-objects-v2', '--bucket', bucket, '--prefix', prefix, '--query', 'Contents[].Key', '--output', 'json'],
    { maxBuffer: 256 * 1024 * 1024 }
  );
  const keys = JSON.parse(out.toString() || '[]');
  return Array.isArray(keys) ? keys : [];
}

function sh(cmd, cmdArgs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, cmdArgs, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * Store products whose historical zips were uploaded into another
 * product's folder. Their manifests are written into the slug-named
 * folder the API looks in, not next to the misplaced zip.
 * hestia-pro: dist.sh typo until Codeinwp/hestia-pro#2977 sent Pro
 * uploads to products/hestia/.
 */
const RELOCATE = new Set(['hestia-pro']);

function compareVersionsDesc(a, b) {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? parseInt(x, 10) : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? parseInt(x, 10) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) return 1;
    if (y === undefined) return -1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return y - x;
    return String(y).localeCompare(String(x));
  }
  return 0;
}

/** Keep only the newest N real version folders per product (no latest*). */
function selectRecent(zipKeys, n) {
  const byFolder = {};
  for (const key of zipKeys) {
    const m = /^products\/([^/]+)\/([^/]+)\/[^/]+\.zip$/.exec(key);
    if (!m) continue;
    const [, folder, version] = m;
    if (version.startsWith('latest') || !/^\d/.test(version)) continue;
    byFolder[folder] = byFolder[folder] || {};
    (byFolder[folder][version] = byFolder[folder][version] || []).push(key);
  }
  const out = [];
  for (const folder of Object.keys(byFolder).sort()) {
    const versions = Object.keys(byFolder[folder]).sort(compareVersionsDesc).slice(0, n);
    for (const v of versions) out.push(...byFolder[folder][v]);
  }
  return out;
}

async function processZip(bucket, key, existing, args, stats) {
  const dir = path.posix.dirname(key);
  const slugFromZip = path.posix.basename(key, '.zip');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-'));
  const local = path.join(tmp, path.posix.basename(key));
  try {
    await sh('aws', ['s3', 'cp', `s3://${bucket}/${key}`, local, '--quiet']);
    const result = buildManifestFromZip(local, {
      source: `backfill:s3://${bucket}/${key}`,
    });
    const folder = path.posix.basename(dir.replace(/\/[^/]+$/, ''));
    const version = path.posix.basename(dir);
    const manifestKey =
      RELOCATE.has(result.slug) && result.slug !== folder
        ? `products/${result.slug}/${version}/${result.slug}.json`
        : `${dir}/${result.slug}.json`;
    if (existing.has(manifestKey)) {
      stats.skipped++;
      return;
    }
    if (result.slug !== slugFromZip) {
      console.warn(`note: ${key} root folder is ${result.slug}, not ${slugFromZip}`);
    }
    const jsonPath = path.join(tmp, `${result.slug}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(result.manifest) + '\n');
    if (args.dryRun) {
      console.log(`[dry-run] would upload s3://${bucket}/${manifestKey}`);
    } else {
      await sh('aws', [
        's3', 'cp', jsonPath, `s3://${bucket}/${manifestKey}`,
        '--content-type', 'application/json',
        '--cache-control', 'public, max-age=86400',
        '--quiet',
      ]);
      console.log(`uploaded s3://${bucket}/${manifestKey}`);
    }
    stats.done++;
  } catch (e) {
    stats.failed++;
    console.error(`FAILED ${key}: ${e.message}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  const prefix = args.only ? `${args.prefix}${args.only}/` : args.prefix;
  console.log(`listing s3://${args.bucket}/${prefix} ...`);
  const keys = listKeys(args.bucket, prefix);
  let zips = keys.filter((k) => k.endsWith('.zip'));
  if (args.recent > 0) {
    zips = selectRecent(zips, args.recent);
  }
  const existing = new Set(keys.filter((k) => k.endsWith('.json')));
  // Skip zips whose manifest already exists (fast path; the root-folder-
  // differs case re-checks after extraction).
  const todo = zips.filter((k) => {
    const m = /^products\/([^/]+)\/([^/]+)\/([^/]+)\.zip$/.exec(k);
    if (m && RELOCATE.has(m[3]) && m[3] !== m[1]) {
      return !existing.has(`products/${m[3]}/${m[2]}/${m[3]}.json`);
    }
    return !existing.has(k.replace(/\.zip$/, '.json'));
  });
  console.log(`${zips.length} zips in scope${args.recent ? ` (newest ${args.recent} versions per product)` : ''}, ${existing.size} manifests present, ${todo.length} to process`);

  const stats = { done: 0, skipped: 0, failed: 0 };
  let index = 0;
  async function worker() {
    while (index < todo.length) {
      const key = todo[index++];
      await processZip(args.bucket, key, existing, args, stats);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(args.concurrency, todo.length || 1) }, worker)
  );
  console.log(
    `backfill finished: ${stats.done} uploaded, ${stats.skipped} skipped, ${stats.failed} failed`
  );
  if (!args.dryRun && stats.done > 0) {
    console.log(
      'Remember: aws cloudfront create-invalidation --distribution-id EQDB4UF8EXYCD --paths "/checksum/*"'
    );
  }
  if (stats.failed > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, listKeys };

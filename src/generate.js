'use strict';

/**
 * CLI glue for the composite action.
 *
 *   node src/generate.js [--artifact-dir artifact] [--out-dir <same>] [--no-strict]
 *
 * For every *.zip in the artifact dir, writes <out-dir>/<slug>.json (slug =
 * the zip's root folder). Uploading the manifest with the release is left to
 * the calling workflow.
 */

const fs = require('fs');
const path = require('path');
const { buildManifestFromZip } = require('./manifest');

function parseArgs(argv) {
  const args = { artifactDir: 'artifact', outDir: '', strict: true };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--artifact-dir':
        args.artifactDir = argv[++i];
        break;
      case '--out-dir':
        args.outDir = argv[++i];
        break;
      case '--no-strict':
        args.strict = false;
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!args.outDir) {
    args.outDir = args.artifactDir;
  }
  return args;
}

/** Separator-only differences (1.8.5-43 / 1.8.5.43) are the same version. */
function sameVersion(a, b) {
  const normalize = (v) => String(v).replace(/[-_+]/g, '.').toLowerCase();
  return normalize(a) === normalize(b);
}

function main(argv) {
  const args = parseArgs(argv);
  const source =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID || ''}`
      : '';

  const zips = fs
    .readdirSync(args.artifactDir)
    .filter((f) => f.endsWith('.zip'))
    .sort();
  if (zips.length === 0) {
    throw new Error(`No *.zip files found in ${args.artifactDir}`);
  }
  fs.mkdirSync(args.outDir, { recursive: true });

  const written = [];
  const failures = [];
  for (const zip of zips) {
    const zipPath = path.join(args.artifactDir, zip);
    let result;
    try {
      result = buildManifestFromZip(zipPath, { source });
    } catch (e) {
      failures.push(`${zip}: ${e.message}`);
      console.error(`::error::checksum generation failed for ${zip}: ${e.message}`);
      continue;
    }
    const outPath = path.join(args.outDir, `${result.slug}.json`);
    fs.writeFileSync(outPath, JSON.stringify(result.manifest) + '\n');
    written.push(outPath);

    const paths = Object.keys(result.manifest.files);
    console.log(
      `${zip}: ${result.type} ${result.slug} ${result.version} — ${paths.length} files -> ${outPath}`
    );
    if (
      process.env.BUILD_VERSION &&
      result.version &&
      !sameVersion(result.version, process.env.BUILD_VERSION)
    ) {
      const message = `header version ${result.version} != BUILD_VERSION ${process.env.BUILD_VERSION}`;
      // The released product (BUILD_NAME) must declare the version it is
      // released as, or the store offers an update the installed copy never
      // reaches. Companion zips in the same directory carry their own versions.
      const released =
        process.env.BUILD_NAME &&
        result.slug.toLowerCase() === process.env.BUILD_NAME.toLowerCase();
      if (released) {
        failures.push(`${zip}: ${message}`);
        console.error(`::error::${zip}: ${message}`);
      } else {
        console.warn(`::warning::${zip}: ${message}`);
      }
    }
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `manifests=${JSON.stringify(written)}\n`
    );
  }

  if (failures.length && args.strict) {
    throw new Error(`checksum generation failed for: ${failures.join('; ')}`);
  }
  return written;
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { main, parseArgs, sameVersion };

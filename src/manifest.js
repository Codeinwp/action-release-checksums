'use strict';

/**
 * Build a wp.org plugin-checksums-compatible manifest from a release zip.
 *
 * Zero npm dependencies by design: the action runs on ubuntu runners where
 * `unzip` is preinstalled, and vendoring node_modules into an action repo is
 * the thing we are trying to avoid.
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Hash one file with md5 + sha256, streaming (release zips contain files up
 * to ~40 MB; never buffer them whole).
 *
 * Sync on purpose: the action hashes a few thousand small files, and
 * sequential streaming IO is not the bottleneck of a release build.
 */
function hashFile(absPath) {
  const md5 = crypto.createHash('md5');
  const sha256 = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const chunk = buf.subarray(0, read);
      md5.update(chunk);
      sha256.update(chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { md5: md5.digest('hex'), sha256: sha256.digest('hex') };
}

/**
 * Recursively list regular files under root, returning zip-relative paths
 * with forward slashes, sorted. Symlinks are skipped (a zip should not
 * contain any; if one sneaks in we must not hash through it).
 */
function walk(root) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel === '' ? root : path.join(root, rel);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(childRel);
      } else if (entry.isFile()) {
        out.push(childRel);
      }
    }
  }
  out.sort();
  return out;
}

/**
 * Parse `Header Name: value` out of a plugin main file / style.css head.
 * Same tolerant matching WordPress' get_file_data() uses.
 */
function fileHeader(contents, header) {
  const re = new RegExp(
    '^(?:[ \\t]*<\\?php)?[ \\t/*#@]*' +
      header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
      ':(.*)$',
    'mi'
  );
  const m = re.exec(contents);
  if (!m) {
    return '';
  }
  return m[1].replace(/\s*(?:\*\/|\?>).*/, '').trim();
}

/**
 * Identify the product inside an extracted zip root folder.
 *
 * A root PHP file with a Plugin Name header makes it a plugin, even when the
 * zip also ships a style.css with a Theme Name header (Neve Pro does).
 *
 * Returns { type: 'plugin'|'theme', version, name } or null when no
 * recognizable header exists.
 */
function detectProduct(rootDir) {
  const entries = fs
    .readdirSync(rootDir)
    .filter((f) => f.endsWith('.php'))
    .sort();
  for (const file of entries) {
    let head;
    try {
      head = fs.readFileSync(path.join(rootDir, file), 'utf8').slice(0, 8192);
    } catch (e) {
      continue;
    }
    const name = fileHeader(head, 'Plugin Name');
    if (name) {
      return { type: 'plugin', version: fileHeader(head, 'Version'), name };
    }
  }
  const styleCss = path.join(rootDir, 'style.css');
  if (fs.existsSync(styleCss)) {
    const head = fs.readFileSync(styleCss, 'utf8').slice(0, 8192);
    const name = fileHeader(head, 'Theme Name');
    if (name) {
      return { type: 'theme', version: fileHeader(head, 'Version'), name };
    }
  }
  return null;
}

/**
 * Build the manifest for one zip.
 *
 * @param {string} zipPath absolute or cwd-relative path to the zip
 * @param {object} [opts]  { source?: string } — provenance string stored in
 *                         the manifest (e.g. repo + run URL).
 * @returns {{slug: string, version: string, type: string, manifest: object}}
 * @throws  {Error} on unreadable zip, empty zip, or missing product header.
 */
function buildManifestFromZip(zipPath, opts) {
  opts = opts || {};
  const zipBase = path.basename(zipPath, '.zip');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relchk-'));
  try {
    try {
      // -q quiet, -o overwrite without prompting (case-colliding names on
      // case-insensitive disks would otherwise hang on a prompt); a corrupt
      // zip makes unzip exit non-zero.
      execFileSync('unzip', ['-q', '-o', path.resolve(zipPath), '-d', tmp], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) {
      throw new Error(`unzip failed for ${zipPath}: ${e.message}`);
    }

    // Root folder = single common top-level directory (the WP convention:
    // neve.zip -> neve/...). Fall back to the zip basename for flat zips.
    const top = fs.readdirSync(tmp).filter((f) => f !== '__MACOSX');
    let root = tmp;
    let slug = zipBase;
    if (top.length === 1 && fs.statSync(path.join(tmp, top[0])).isDirectory()) {
      root = path.join(tmp, top[0]);
      slug = top[0];
    }

    const files = walk(root);
    if (files.length === 0) {
      throw new Error(`${zipPath} contains no files`);
    }

    const product = detectProduct(root);
    if (!product) {
      throw new Error(
        `${zipPath} has no Plugin Name/Theme Name header under ${slug}/`
      );
    }

    const fileMap = {};
    for (const rel of files) {
      fileMap[rel] = hashFile(path.join(root, rel));
    }

    const manifest = {};
    // wp.org compatibility: the slug lives under a "plugin" (or, for us,
    // "theme") key, then version/source/zip/files.
    manifest[product.type] = slug;
    manifest.version = product.version;
    manifest.type = product.type;
    manifest.source = opts.source || '';
    manifest.zip = path.basename(zipPath);
    manifest.generated_at = new Date().toISOString();
    manifest.files = fileMap;

    return { slug, version: product.version, type: product.type, manifest };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { buildManifestFromZip, hashFile, fileHeader, detectProduct, walk };

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildManifestFromZip, fileHeader } = require('../src/manifest');
const generate = require('../src/generate');

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relchk-test-'));
}

function writeTree(root, files) {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  }
}

/** zip the given top-level folder of `srcRoot` into zipPath */
function makeZip(srcRoot, folder, zipPath) {
  execFileSync('zip', ['-qr', path.resolve(zipPath), folder], { cwd: srcRoot });
}

const PLUGIN_MAIN = `<?php
/*
 * Plugin Name: Fake Product
 * Version: 1.2.3
 * WordPress Available: no
 * Requires License: yes
 */
`;

const THEME_CSS = `/*
Theme Name: Fake Theme
Version: 9.8.7
WordPress Available: yes
*/
`;

function makePluginZip(dir, slug, extraFiles) {
  const src = path.join(dir, 'src');
  writeTree(src, {
    [`${slug}/${slug}.php`]: PLUGIN_MAIN,
    [`${slug}/readme.txt`]: 'readme body\n',
    [`${slug}/inc/deep/nested.php`]: '<?php // nested\n',
    ...(extraFiles || {}),
  });
  const zipPath = path.join(dir, `${slug}.zip`);
  makeZip(src, slug, zipPath);
  return zipPath;
}

test('plugin zip: shape, slug from root folder, sorted paths', () => {
  const dir = tmpdir();
  try {
    const zipPath = makePluginZip(dir, 'fake-product');
    const { slug, version, type, manifest } = buildManifestFromZip(zipPath, {
      source: 'test-run',
    });

    assert.strictEqual(slug, 'fake-product');
    assert.strictEqual(version, '1.2.3');
    assert.strictEqual(type, 'plugin');
    assert.strictEqual(manifest.plugin, 'fake-product');
    assert.strictEqual(manifest.version, '1.2.3');
    assert.strictEqual(manifest.source, 'test-run');
    assert.strictEqual(manifest.zip, 'fake-product.zip');

    const paths = Object.keys(manifest.files);
    assert.deepStrictEqual(paths, [...paths].sort());
    assert.ok(paths.includes('fake-product.php'));
    assert.ok(paths.includes('inc/deep/nested.php'));
    // no root-folder prefix, no directories
    assert.ok(!paths.some((p) => p.startsWith('fake-product/')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hashes match the system shasum/md5', () => {
  const dir = tmpdir();
  try {
    const zipPath = makePluginZip(dir, 'fake-product');
    const { manifest } = buildManifestFromZip(zipPath);
    const entry = manifest.files['readme.txt'];
    const expectedSha = crypto
      .createHash('sha256')
      .update('readme body\n')
      .digest('hex');
    const expectedMd5 = crypto
      .createHash('md5')
      .update('readme body\n')
      .digest('hex');
    assert.strictEqual(entry.sha256, expectedSha);
    assert.strictEqual(entry.md5, expectedMd5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('theme zip detected via style.css', () => {
  const dir = tmpdir();
  try {
    const src = path.join(dir, 'src');
    writeTree(src, {
      'fake-theme/style.css': THEME_CSS,
      'fake-theme/functions.php': '<?php // fn\n',
      'fake-theme/index.php': '<?php\n',
    });
    const zipPath = path.join(dir, 'fake-theme.zip');
    makeZip(src, 'fake-theme', zipPath);

    const { slug, version, type, manifest } = buildManifestFromZip(zipPath);
    assert.strictEqual(type, 'theme');
    assert.strictEqual(slug, 'fake-theme');
    assert.strictEqual(version, '9.8.7');
    assert.strictEqual(manifest.theme, 'fake-theme');
    assert.strictEqual(manifest.plugin, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin header wins over a style.css Theme Name in the same zip', () => {
  const dir = tmpdir();
  try {
    const src = path.join(dir, 'src');
    // Neve Pro ships a style.css with a Theme Name header and no Version.
    writeTree(src, {
      'fake-addon/style.css': '/*\nTheme Name: Fake Addon\n*/\n',
      'fake-addon/fake-addon.php': PLUGIN_MAIN,
    });
    const zipPath = path.join(dir, 'fake-addon.zip');
    makeZip(src, 'fake-addon', zipPath);

    const { version, type, manifest } = buildManifestFromZip(zipPath);
    assert.strictEqual(type, 'plugin');
    assert.strictEqual(version, '1.2.3');
    assert.strictEqual(manifest.plugin, 'fake-addon');
    assert.strictEqual(manifest.theme, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('zip without product header throws', () => {
  const dir = tmpdir();
  try {
    const src = path.join(dir, 'src');
    writeTree(src, { 'stuff/data.txt': 'hello' });
    const zipPath = path.join(dir, 'stuff.zip');
    makeZip(src, 'stuff', zipPath);
    assert.throws(() => buildManifestFromZip(zipPath), /no Plugin Name\/Theme Name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt zip throws', () => {
  const dir = tmpdir();
  try {
    const zipPath = path.join(dir, 'broken.zip');
    fs.writeFileSync(zipPath, 'this is not a zip');
    assert.throws(() => buildManifestFromZip(zipPath), /unzip failed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fileHeader parses headers with comment furniture', () => {
  assert.strictEqual(fileHeader(' * Plugin Name:  Neve Pro Addon ', 'Plugin Name'), 'Neve Pro Addon');
  assert.strictEqual(fileHeader('Theme Name:     Neve', 'Theme Name'), 'Neve');
  assert.strictEqual(fileHeader(' * WordPress Available:  no', 'WordPress Available'), 'no');
  assert.strictEqual(fileHeader('nothing here', 'Plugin Name'), '');
});

test('generate.js writes <slug>.json next to zips (multi-zip artifact dir)', () => {
  const dir = tmpdir();
  try {
    const artifact = path.join(dir, 'artifact');
    fs.mkdirSync(artifact);
    // two products in one artifact dir, like otter's deploy
    const zipA = makePluginZip(dir, 'prod-a');
    const zipB = makePluginZip(dir, 'prod-b');
    fs.renameSync(zipA, path.join(artifact, 'prod-a.zip'));
    fs.renameSync(zipB, path.join(artifact, 'prod-b.zip'));

    const written = generate.main(['--artifact-dir', artifact]);
    assert.deepStrictEqual(written.sort(), [
      path.join(artifact, 'prod-a.json'),
      path.join(artifact, 'prod-b.json'),
    ]);
    const parsed = JSON.parse(
      fs.readFileSync(path.join(artifact, 'prod-a.json'), 'utf8')
    );
    assert.strictEqual(parsed.plugin, 'prod-a');
    assert.ok(Object.keys(parsed.files).length >= 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generate.js strict mode fails on a bad zip, --no-strict continues', () => {
  const dir = tmpdir();
  try {
    const artifact = path.join(dir, 'artifact');
    fs.mkdirSync(artifact);
    const zipA = makePluginZip(dir, 'prod-a');
    fs.renameSync(zipA, path.join(artifact, 'prod-a.zip'));
    fs.writeFileSync(path.join(artifact, 'broken.zip'), 'nope');

    assert.throws(() => generate.main(['--artifact-dir', artifact]), /broken.zip/);
    const written = generate.main(['--artifact-dir', artifact, '--no-strict']);
    assert.deepStrictEqual(written, [path.join(artifact, 'prod-a.json')]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function withBuildEnv(env, fn) {
  const saved = { BUILD_NAME: process.env.BUILD_NAME, BUILD_VERSION: process.env.BUILD_VERSION };
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('generate.js fails when the released product declares another version', () => {
  const dir = tmpdir();
  try {
    const artifact = path.join(dir, 'artifact');
    fs.mkdirSync(artifact);
    fs.renameSync(makePluginZip(dir, 'prod-a'), path.join(artifact, 'prod-a.zip'));

    withBuildEnv({ BUILD_NAME: 'prod-a', BUILD_VERSION: '1.2.4' }, () => {
      assert.throws(() => generate.main(['--artifact-dir', artifact]), /prod-a.zip: header version 1.2.3 != BUILD_VERSION 1.2.4/);
      assert.deepStrictEqual(generate.main(['--artifact-dir', artifact, '--no-strict']), [path.join(artifact, 'prod-a.json')]);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generate.js lets companion zips and separator-only differences through', () => {
  const dir = tmpdir();
  try {
    const artifact = path.join(dir, 'artifact');
    fs.mkdirSync(artifact);
    fs.renameSync(makePluginZip(dir, 'prod-a'), path.join(artifact, 'prod-a.zip'));
    fs.renameSync(makePluginZip(dir, 'prod-b'), path.join(artifact, 'prod-b.zip'));

    withBuildEnv({ BUILD_NAME: 'prod-b', BUILD_VERSION: '1-2-3' }, () => {
      assert.strictEqual(generate.main(['--artifact-dir', artifact]).length, 2);
    });
    withBuildEnv({ BUILD_NAME: 'prod-c', BUILD_VERSION: '9.9.9' }, () => {
      assert.strictEqual(generate.main(['--artifact-dir', artifact]).length, 2);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('symlinks inside the zip are not hashed', (t) => {
  const dir = tmpdir();
  try {
    const src = path.join(dir, 'src');
    writeTree(src, {
      'linky/linky.php': PLUGIN_MAIN.replace('Fake Product', 'Linky'),
      'linky/real.txt': 'real',
    });
    try {
      fs.symlinkSync('real.txt', path.join(src, 'linky', 'link.txt'));
    } catch (e) {
      t.skip('symlink not supported');
      return;
    }
    const zipPath = path.join(dir, 'linky.zip');
    // --symlinks stores the link as a link
    execFileSync('zip', ['-qr', '--symlinks', zipPath, 'linky'], { cwd: src });

    const { manifest } = buildManifestFromZip(zipPath);
    assert.ok(manifest.files['real.txt']);
    assert.strictEqual(manifest.files['link.txt'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

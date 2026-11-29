#!/usr/bin/env node
/** Offline release metadata checks; --unpublished guards CI before npm publish. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareVersions, NPM_REGISTRY, PACKAGE_NAME, publishedRelease, RAW_REPOSITORY, readJson, registryMetadata, REPOSITORY, ROOT, versionEdits } from './release.mjs'

function localFile(root, path, label) {
  assert.equal(typeof path, 'string', `${label}: file path must be a string`)
  assert.ok(path.length && !/^[a-z][a-z\d+.-]*:/i.test(path) && !/[?#\\]/.test(path), `${label}: expected a local package path`)
  const absolute = resolve(root, path)
  assert.ok(absolute.startsWith(resolve(root) + sep), `${label}: file reference escapes the package`)
  assert.ok(existsSync(absolute), `${label}: missing ${path}`)
  return absolute
}

function localized(value, label) {
  if (typeof value === 'string') return assert.ok(value.trim(), `${label}: empty text`)
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${label}: invalid localized text`)
  assert.equal(typeof value.en, 'string', `${label}: localized text requires en`)
  for (const [lang, text] of Object.entries(value)) {
    assert.match(lang, /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/, `${label}: invalid language`)
    assert.ok(typeof text === 'string' && text.trim(), `${label}: empty translation`)
  }
}

export function checkRelease({ root = ROOT } = {}) {
  const pkg = readJson(root, 'package.json')
  assert.equal(pkg.name, PACKAGE_NAME)
  assert.notEqual(pkg.private, true)
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.publishConfig?.registry, NPM_REGISTRY)
  assert.equal(pkg.repository?.url, `git+${REPOSITORY}.git`)
  assert.equal(pkg.main, './dist/index.js')
  assert.equal(pkg.exports?.['.'], pkg.main)
  assert.equal(pkg.exports?.['./client'], './client.js')
  assert.ok(typeof pkg.scripts?.prepare === 'string' && pkg.scripts.prepare.trim(), 'Git installations need a prepare script to build dist')
  for (const name of ['dist', 'client.js', 'docs', 'locale', 'icons', 'screenshots.json']) assert.ok(pkg.files?.includes(name), `Package must include ${name}`)
  localFile(root, 'src/index.ts', 'runtime source')
  localFile(root, pkg.dsh?.bundle?.patch, 'bundle patch')
  localFile(root, pkg.icon, 'package icon')
  versionEdits(root, pkg.version)
  const changelog = readFileSync(localFile(root, 'CHANGELOG.md', 'release notes'), 'utf8')
  const escaped = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(changelog, new RegExp(`^## \\[?${escaped}\\]?(?:\\s|$)`, 'm'), `CHANGELOG.md: missing release heading for ${pkg.version}`)
  for (const lang of ['en', 'zh']) {
    const locale = readJson(root, `locale/${lang}.json`)
    assert.ok(locale.meta?.title?.includes('Doubao Dock'), `locale/${lang}.json: missing title`)
    localFile(root, locale.meta.detail, `locale/${lang}.json detail`)
  }
  const screenshots = readJson(root, 'screenshots.json')
  assert.ok(Array.isArray(screenshots) && screenshots.length, 'screenshots.json must list screenshots')
  for (const path of screenshots) localFile(root, path, 'screenshot')
  for (const name of ['README.md', 'README.en.md', 'CHANGELOG.md', 'RELEASE.md', 'COMMITS.md', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md', 'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/IMPLEMENTATION.md']) {
    const content = readFileSync(localFile(root, name, 'documentation'), 'utf8')
    for (const match of content.matchAll(/\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g)) {
      const path = match[1].split('#')[0]
      if (!path || /^[a-z][a-z\d+.-]*:/i.test(path)) continue
      localFile(root, join(dirname(name), decodeURIComponent(path)), `${name} link`)
    }
  }
  const index = readJson(root, 'market-index.json')
  assert.equal(index.format, 1)
  localized(index.title, 'index title')
  if (index.description !== undefined) localized(index.description, 'index description')
  assert.equal(index.plugins?.length, 1, 'The project index must list exactly this plugin')
  const plugin = index.plugins[0]
  assert.equal(plugin.name, pkg.name)
  localized(plugin.title, 'plugin title')
  localized(plugin.description, 'plugin description')
  assert.equal(plugin.homepage, REPOSITORY)
  assert.equal(plugin.repository?.url, REPOSITORY)
  assert.equal(plugin.metadata?.category, 'models')
  localized(index.metadata?.categories?.models?.title, 'models category')
  assert.ok(Array.isArray(plugin.metadata?.keywords) && plugin.metadata.keywords.every(value => typeof value === 'string'), 'Invalid index keywords')
  assert.match(plugin.icon ?? '', new RegExp(`^${RAW_REPOSITORY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9a-f]{40}/icons/[A-Za-z0-9._-]+\\.png$`), 'Index icon must use an immutable source commit')
  localFile(root, plugin.icon.slice(RAW_REPOSITORY.length + 41), 'index icon')
  assert.equal(plugin.detail, undefined, 'Format 1 details belong in locale/*.json meta.detail')
  assert.equal(plugin.screenshots, undefined, 'Format 1 screenshots belong in screenshots.json')
  assert.ok(Array.isArray(plugin.versions) && plugin.versions.length, 'Index must list a published version')
  const seen = new Set()
  for (const entry of plugin.versions) {
    assert.ok(compareVersions(entry.version, pkg.version) <= 0, `Index version ${entry.version} is newer than package.json ${pkg.version}`)
    assert.ok(!seen.has(entry.version), 'Index repeats an exact version'); seen.add(entry.version)
    assert.ok(Number.isInteger(entry.publishTimestamp) && entry.publishTimestamp >= 0 && entry.publishTimestamp < 1e11, 'Index publishTimestamp must be Unix seconds')
    assert.deepEqual(entry.source, { type: 'npm', registry: NPM_REGISTRY }, 'Index must install exact versions from the public npm registry')
    if (entry.engines !== undefined) assert.ok(typeof entry.engines.dsh === 'string' && entry.engines.dsh.trim(), 'Invalid index engines.dsh')
  }
  return { pkg, index }
}

export async function checkRegistryVersion(pkg, mode, { fetcher = fetch, index } = {}) {
  assert.ok(mode === '--unpublished' || mode === '--published', 'Unknown registry check mode')
  const metadata = await registryMetadata({ fetcher })
  if (mode === '--unpublished') assert.ok(!metadata?.versions?.[pkg.version], `${PACKAGE_NAME}@${pkg.version} is already published; prepare a newer version before releasing`)
  else publishedRelease(metadata, pkg.version)
  if (index) for (const entry of index.plugins[0].versions) {
    const published = publishedRelease(metadata, entry.version)
    assert.equal(entry.publishTimestamp, published.publishTimestamp, `Index publish time for ${entry.version} differs from npm`)
    assert.deepEqual(entry.engines ?? {}, published.pkg.engines?.dsh ? { dsh: published.pkg.engines.dsh } : {}, `Index engines for ${entry.version} differ from its published manifest`)
  }
  return metadata
}

export async function main(args = process.argv.slice(2)) {
  assert.ok(args.length === 0 || (args.length === 1 && ['--unpublished', '--published'].includes(args[0])), 'Usage: node scripts/check-release.mjs [--unpublished | --published]')
  const { pkg, index } = checkRelease()
  if (args.length) await checkRegistryVersion(pkg, args[0], { index })
  const listed = index.plugins[0].versions.map(entry => entry.version)
  console.log(`Release metadata verified for ${pkg.version}; index lists ${listed.join(', ')}.${listed.includes(pkg.version) ? '' : ' Repin the index after publishing succeeds.'}${args.length ? ` Registry check: ${args[0].slice(2)}.` : ''}`)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}

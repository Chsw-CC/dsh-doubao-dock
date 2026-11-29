#!/usr/bin/env node
/** Prepare versions locally; repin the Discover index only after npm publishing succeeds. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const PACKAGE_NAME = 'dsh-doubao-dock'
export const NPM_REGISTRY = 'https://registry.npmjs.org/'
export const REPOSITORY = 'https://github.com/Jensen0925/dsh-doubao-dock'
export const RAW_REPOSITORY = 'https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/'
export const ROOT = fileURLToPath(new URL('../', import.meta.url))
const NUMERIC = '(?:0|[1-9]\\d*)'
const PRE = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const SEMVER = new RegExp(`^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${PRE}(?:\\.${PRE})*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`)

export function parseVersion(value) {
  const match = typeof value === 'string' && value.length <= 256 ? SEMVER.exec(value) : null
  assert.ok(match, `Invalid exact SemVer version: ${String(value)}`)
  return { core: match.slice(1, 4).map(BigInt), prerelease: match[4]?.split('.') }
}

export function compareVersions(left, right) {
  const a = parseVersion(left), b = parseVersion(right)
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : b.prerelease ? 1 : 0
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i], y = b.prerelease[i]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) return BigInt(x) > BigInt(y) ? 1 : -1
    if (xn !== yn) return xn ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0 // Build metadata does not change SemVer precedence.
}

export const readJson = (root, name) => JSON.parse(readFileSync(resolve(root, name), 'utf8'))
const versionPatterns = [
  ['src/service.ts', /\bexport\s+const\s+VERSION\s*=\s*['"]([^'"]+)['"]/g],
  ['src/protocol/host.ts', /dsh-doubao-dock\/([0-9A-Za-z.+-]+)/g],
  ['client.js', /state\?\.version\s*\|\|\s*['"]([^'"]+)['"]/g],
]

export function versionEdits(root, current, next = current) {
  const edits = []
  for (const [name, pattern] of versionPatterns) {
    const content = readFileSync(resolve(root, name), 'utf8'), matches = [...content.matchAll(pattern)]
    assert.equal(matches.length, 1, `${name}: expected exactly one release version reference`)
    assert.equal(matches[0][1], current, `${name}: release version differs from package.json`)
    edits.push([name, content.replace(pattern, match => match.replace(current, next))])
  }
  const archivePattern = /dsh-doubao-dock-([0-9A-Za-z.+-]+)\.tgz/g
  for (const name of ['README.md', 'README.en.md']) {
    const content = readFileSync(resolve(root, name), 'utf8'), matches = [...content.matchAll(archivePattern)]
    assert.ok(matches.length, `${name}: missing installation archive filename`)
    for (const match of matches) assert.equal(match[1], current, `${name}: installation archive version differs from package.json`)
    edits.push([name, content.replace(archivePattern, `${PACKAGE_NAME}-${next}.tgz`)])
  }
  return edits
}

export function prepareRelease(version, { root = ROOT } = {}) {
  const pkg = readJson(root, 'package.json')
  assert.equal(pkg.name, PACKAGE_NAME)
  parseVersion(version)
  assert.ok(compareVersions(version, pkg.version) > 0, `${version} must be newer than the current ${pkg.version}`)
  // Validate every reference before writing any file, so a drifted source cannot leave a partial bump.
  const edits = versionEdits(root, pkg.version, version)
  edits.unshift(['package.json', JSON.stringify({ ...pkg, version }, null, 2) + '\n'])
  for (const [name, content] of edits) writeFileSync(resolve(root, name), content)
  return { previous: pkg.version, version, files: edits.map(([name]) => name) }
}

/** Fetch the full packument: the abbreviated npm response omits real publication times. */
export async function registryMetadata({ fetcher = fetch } = {}) {
  const response = await fetcher(`${NPM_REGISTRY}${PACKAGE_NAME}`, {
    headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 404) return null
  assert.ok(response.ok, `npm registry request failed (HTTP ${response.status})`)
  const metadata = await response.json()
  assert.equal(metadata?.name, PACKAGE_NAME, 'npm registry returned a different package')
  assert.ok(metadata.versions && typeof metadata.versions === 'object' && !Array.isArray(metadata.versions), 'npm registry omitted versions')
  return metadata
}

export function publishedRelease(metadata, version) {
  parseVersion(version)
  const pkg = metadata?.versions?.[version]
  assert.ok(pkg, `${PACKAGE_NAME}@${version} is not published on ${NPM_REGISTRY}; publish it before repinning the index. Published versions: ${Object.keys(metadata?.versions ?? {}).join(', ') || '(none)'}`)
  assert.equal(pkg.name, PACKAGE_NAME)
  assert.equal(pkg.version, version)
  assert.notEqual(pkg.private, true, 'A private version cannot be listed')
  assert.ok(!pkg.deprecated, 'A deprecated version cannot be listed')
  assert.equal(typeof pkg.dsh?.bundle?.patch, 'string', 'Published version does not declare a DSH bundle')
  const publishedAt = Date.parse(metadata.time?.[version] ?? '')
  assert.ok(Number.isFinite(publishedAt), `npm registry omitted the real publish time for ${version}`)
  const publishTimestamp = Math.floor(publishedAt / 1000)
  assert.ok(publishTimestamp >= 0 && publishTimestamp < 1e11, 'npm publish time is outside index format 1 bounds')
  return { pkg, publishTimestamp }
}

function publishedCommit(root, version, pkg) {
  if (/^[0-9a-f]{40}$/.test(pkg.gitHead ?? '')) return pkg.gitHead
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', `refs/tags/v${version}^{commit}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    if (/^[0-9a-f]{40}$/.test(commit)) return commit
  } catch { /* Never invent a tag URL for a version without a release tag. */ }
  throw new Error(`No source commit is available for v${version}; fetch the published release tag before repinning`)
}

/** Format 1 has no detail/screenshots fields; those remain in the package's locale and screenshots.json. */
export async function repinMarketIndex({ root = ROOT, fetcher = fetch, version, sourceCommit } = {}) {
  const local = readJson(root, 'package.json')
  assert.equal(local.name, PACKAGE_NAME)
  version ??= local.version
  assert.ok(compareVersions(version, local.version) <= 0, 'Cannot list a version newer than this checkout')
  const { pkg, publishTimestamp } = publishedRelease(await registryMetadata({ fetcher }), version)
  const commit = sourceCommit ?? publishedCommit(root, version, pkg)
  assert.match(commit, /^[0-9a-f]{40}$/, 'Icon reference must be a full source commit')
  assert.match(pkg.icon ?? '', /^icons\/[A-Za-z0-9._-]+\.png$/, 'Published manifest must name its package icon')
  const index = {
    format: 1,
    title: { zh: 'Doubao Dock 插件索引', en: 'Doubao Dock plugin index' },
    description: { zh: '项目维护的第三方插件索引；非官方审核或推荐。', en: 'Project-maintained third-party index; not an official review or endorsement.' },
    metadata: { categories: { models: { title: { zh: '模型接入', en: 'Model providers' } } } },
    plugins: [{
      name: pkg.name,
      title: pkg.displayName || pkg.name,
      description: pkg.description,
      author: 'Jensen0925', homepage: REPOSITORY, repository: { url: REPOSITORY },
      icon: `${RAW_REPOSITORY}${commit}/${pkg.icon}`,
      metadata: { category: 'models', keywords: pkg.keywords ?? [] },
      versions: [{ version, publishTimestamp, source: { type: 'npm', registry: NPM_REGISTRY }, ...(pkg.engines?.dsh ? { engines: { dsh: pkg.engines.dsh } } : {}) }],
    }],
  }
  writeFileSync(resolve(root, 'market-index.json'), JSON.stringify(index, null, 2) + '\n')
  return index
}

export async function main(args = process.argv.slice(2)) {
  assert.equal(args.length, 1, 'Usage: node scripts/release.mjs <version> | --repin')
  if (args[0] === '--repin') {
    const index = await repinMarketIndex()
    console.log(`market-index.json: pinned published ${PACKAGE_NAME}@${index.plugins[0].versions[0].version}; review and commit the index`)
  } else {
    const result = prepareRelease(args[0])
    console.log(`Release version: ${result.previous} -> ${result.version}\nUpdated: ${result.files.join(', ')}\nAdd the matching CHANGELOG.md entry, then run pnpm check. Push the release commit and matching v${result.version} tag.\nAfter npm publishing succeeds, run node scripts/release.mjs --repin and commit market-index.json.`)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}

import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { checkRegistryVersion, checkRelease } from '../scripts/check-release.mjs'
import { compareVersions, NPM_REGISTRY, PACKAGE_NAME, prepareRelease, readJson, registryMetadata, repinMarketIndex, ROOT, versionEdits } from '../scripts/release.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'doubao-release-test-'))
  for (const name of ['package.json', 'client.js', 'src', 'locale', 'icons', 'docs', 'screenshots.json', 'cordis.patch.yml', 'LICENSE', ...readdirSync(ROOT).filter(name => name.endsWith('.md'))]) cpSync(join(ROOT, name), join(root, name), { recursive: true })
  const pkg = readJson(root, 'package.json')
  writeFileSync(join(root, 'CHANGELOG.md'), `# Changes\n\n## [${pkg.version}] - unreleased\n\nFixture notes.\n`)
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return { root, pkg }
}
const sourceCommit = '2902b832b1d69fe804a7f0695f254533697efd04'
const publishedAt = '2026-11-28T15:03:09.183Z'
const metadataFor = (pkg, version = pkg.version) => ({ name: PACKAGE_NAME, versions: { [version]: { ...pkg, version } }, time: { [version]: publishedAt } })
const jsonResponse = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
const fetchMetadata = metadata => async () => jsonResponse(metadata)
const releaseFiles = ['package.json', 'src/service.ts', 'src/protocol/host.ts', 'client.js', 'README.md', 'README.en.md']
const contents = root => releaseFiles.map(name => readFileSync(join(root, name), 'utf8'))

test('release preparation synchronizes every public version reference without repinning the published index', t => {
  const { root, pkg } = fixture(t)
  writeFileSync(join(root, 'market-index.json'), 'previous published index\n')
  const result = prepareRelease('99.0.0', { root })
  assert.equal(result.previous, pkg.version)
  assert.deepEqual(new Set(result.files), new Set(releaseFiles))
  assert.equal(readJson(root, 'package.json').version, '99.0.0')
  assert.doesNotThrow(() => versionEdits(root, '99.0.0'))
  assert.equal(readFileSync(join(root, 'market-index.json'), 'utf8'), 'previous published index\n')
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /dsh-doubao-dock-99\.0\.0\.tgz/)
  assert.match(readFileSync(join(root, 'README.en.md'), 'utf8'), /dsh-doubao-dock-99\.0\.0\.tgz/)
})

test.for(['README.md', 'README.en.md'])('stale %s installation archive aborts release preparation before any files change', (name, t) => {
  const { root } = fixture(t), path = join(root, name)
  writeFileSync(path, readFileSync(path, 'utf8').replace(/dsh-doubao-dock-[0-9A-Za-z.+-]+\.tgz/g, 'dsh-doubao-dock-0.0.0.tgz'))
  const before = contents(root)
  assert.throws(() => prepareRelease('99.0.0', { root }), /installation archive version differs/)
  assert.deepEqual(contents(root), before)
})

test('invalid, equal, downgraded and build-only changes leave all release files untouched', t => {
  const { root, pkg } = fixture(t), before = contents(root)
  for (const version of [pkg.version, '0.0.0', 'v99.0.0', '099.0.0', '99.0', '99.0.0-01', '99.0.0-rc..1', '99.0.0+']) {
    assert.throws(() => prepareRelease(version, { root }), /SemVer|newer/)
    assert.deepEqual(contents(root), before)
  }
  prepareRelease('99.0.0-rc.2', { root })
  prepareRelease('99.0.0-rc.10', { root })
  prepareRelease('99.0.0', { root })
  const stable = contents(root)
  assert.throws(() => prepareRelease('99.0.0+build.1', { root }), /newer/)
  assert.deepEqual(contents(root), stable)
  assert.equal(compareVersions('99.0.0-rc.10', '99.0.0-rc.2'), 1)
})

test('drift in an existing source version aborts before package.json or another file is changed', t => {
  const { root, pkg } = fixture(t)
  const path = join(root, 'src/protocol/host.ts')
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${PACKAGE_NAME}/${pkg.version}`, `${PACKAGE_NAME}/0.0.0`))
  const before = contents(root)
  assert.throws(() => prepareRelease('99.0.0', { root }), /host.ts: release version differs/)
  assert.deepEqual(contents(root), before)
})

test('repinning refuses unpublished versions or missing registry times and preserves the previous index', async t => {
  const { root, pkg } = fixture(t), path = join(root, 'market-index.json')
  const previous = '{"previous":"published version"}\n'
  writeFileSync(path, previous)
  for (const metadata of [
    { name: PACKAGE_NAME, versions: {}, time: { [pkg.version]: publishedAt } },
    metadataFor(pkg, '0.1.0'),
    { name: PACKAGE_NAME, versions: { [pkg.version]: pkg }, time: {} },
  ]) {
    await assert.rejects(repinMarketIndex({ root, sourceCommit, fetcher: fetchMetadata(metadata) }), /not published|real publish time/)
    assert.equal(readFileSync(path, 'utf8'), previous)
  }
  await assert.rejects(repinMarketIndex({ root, sourceCommit, fetcher: fetchMetadata(metadataFor(pkg, '0.1.0')) }), /Published versions: 0\.1\.0/)
  assert.equal(readFileSync(path, 'utf8'), previous)
})

test('release checks reject a missing Git installation build hook', async t => {
  const { root, pkg } = fixture(t)
  await repinMarketIndex({ root, sourceCommit, fetcher: fetchMetadata(metadataFor(pkg)) })
  delete pkg.scripts.prepare
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
  assert.throws(() => checkRelease({ root }), /Git installations need a prepare script/)
})

test('repinning uses real registry seconds, an immutable icon and a fixed npm install source', async t => {
  const { root, pkg } = fixture(t)
  let reads = 0
  const index = await repinMarketIndex({ root, sourceCommit, fetcher: async (url, options) => {
    reads++
    assert.equal(url, `${NPM_REGISTRY}${PACKAGE_NAME}`)
    assert.equal(options.headers.accept, 'application/json')
    assert.equal(options.redirect, 'error')
    return jsonResponse(metadataFor(pkg))
  } })
  assert.equal(reads, 1)
  const entry = index.plugins[0]
  assert.equal(entry.versions[0].publishTimestamp, 1795878189)
  assert.deepEqual(entry.versions[0].source, { type: 'npm', registry: NPM_REGISTRY })
  assert.ok(entry.icon.includes(sourceCommit))
  assert.equal(entry.detail, undefined); assert.equal(entry.screenshots, undefined)
  assert.deepEqual(readJson(root, 'market-index.json'), index)
  assert.doesNotThrow(() => checkRelease({ root }))
})

test('offline checks allow an older published index but catch newer versions and broken package assets', async t => {
  const { root, pkg } = fixture(t)
  await repinMarketIndex({ root, version: '0.1.0', sourceCommit, fetcher: fetchMetadata(metadataFor(pkg, '0.1.0')) })
  prepareRelease('99.0.0', { root })
  writeFileSync(join(root, 'CHANGELOG.md'), '# Changes\n\n## [99.0.0] - unreleased\n\nNew release.\n')
  assert.doesNotThrow(() => checkRelease({ root }))
  const index = readJson(root, 'market-index.json')
  index.plugins[0].versions[0].version = '100.0.0'
  writeFileSync(join(root, 'market-index.json'), JSON.stringify(index))
  assert.throws(() => checkRelease({ root }), /newer than package.json/)
  index.plugins[0].versions[0].version = '0.1.0'
  writeFileSync(join(root, 'market-index.json'), JSON.stringify(index))
  const locale = readJson(root, 'locale/en.json')
  locale.meta.detail = 'docs/missing.md'
  writeFileSync(join(root, 'locale/en.json'), JSON.stringify(locale))
  assert.throws(() => checkRelease({ root }), /missing docs\/missing.md/)
})

test('the pre-publish guard accepts only a confirmed absent version and fails closed on registry errors', async t => {
  const { pkg } = fixture(t)
  await assert.rejects(checkRegistryVersion(pkg, '--unpublished', { fetcher: fetchMetadata(metadataFor(pkg)) }), /already published/)
  await assert.doesNotReject(checkRegistryVersion(pkg, '--unpublished', { fetcher: fetchMetadata({ name: PACKAGE_NAME, versions: {} }) }))
  await assert.doesNotReject(checkRegistryVersion(pkg, '--unpublished', { fetcher: async () => new Response('', { status: 404 }) }))
  await assert.rejects(checkRegistryVersion(pkg, '--unpublished', { fetcher: async () => new Response('', { status: 503 }) }), /HTTP 503/)
  await assert.rejects(checkRegistryVersion(pkg, '--unpublished', { fetcher: async () => { throw new Error('network unavailable') } }), /network unavailable/)
  await assert.rejects(registryMetadata({ fetcher: fetchMetadata({ name: 'other-package', versions: {} }) }), /different package/)
})

test('online checks verify older index timestamps against npm rather than accepting invented dates', async t => {
  const { root, pkg } = fixture(t), metadata = metadataFor(pkg, '0.1.0')
  const index = await repinMarketIndex({ root, version: '0.1.0', sourceCommit, fetcher: fetchMetadata(metadata) })
  await assert.doesNotReject(checkRegistryVersion({ ...pkg, version: '99.0.0' }, '--unpublished', { index, fetcher: fetchMetadata(metadata) }))
  index.plugins[0].versions[0].publishTimestamp += 1
  await assert.rejects(checkRegistryVersion({ ...pkg, version: '99.0.0' }, '--unpublished', { index, fetcher: fetchMetadata(metadata) }), /publish time.*differs from npm/)
})

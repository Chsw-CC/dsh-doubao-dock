import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const archive=process.argv[2]
assert.ok(archive&&process.argv.length===3,'Usage: node scripts/check-archive.mjs PACKAGE.tgz')
const target=resolve(archive),pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
const entries=execFileSync('tar',['-tzf',target],{encoding:'utf8'}).trim().split('\n').filter(Boolean)
const required=['package.json','dist/index.js','dist/index.d.ts','client.js','cordis.patch.yml','README.md','README.en.md','RELEASE.md','COMMITS.md','CHANGELOG.md','market-index.json','SECURITY.md','THIRD_PARTY_NOTICES.md','LICENSE','screenshots.json',pkg.icon,...JSON.parse(readFileSync(new URL('../screenshots.json',import.meta.url),'utf8'))]
for(const path of required)assert.ok(entries.includes('package/'+path),`Missing archive entry: ${path}`)
for(const path of entries){
 assert.ok(path.startsWith('package/')&&!path.split('/').includes('..'),`Unsafe archive path: ${path}`)
 assert.ok(!/(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.git|\.preview-data|test-results|playwright-report|node_modules|state\.json|[^/]*(?:account-backup|accounts-backup|session-backup)[^/]*)(?:\/|$)/i.test(path),`Private or temporary file in archive: ${path}`)
 if(!/\.(?:js|json|md|ya?ml|map|txt|ts)$/.test(path))continue
 const content=execFileSync('tar',['-xOf',target,path],{encoding:'utf8',maxBuffer:16*1024*1024})
 assert.ok(!/(?:npm_[A-Za-z0-9]{30,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/.test(content),`Potential secret in archive: ${path}`)
 assert.ok(!/(?:sessionid|sessionid_ss|sid_tt|msToken)=[A-Za-z0-9_-]{16,}/.test(content),`Potential login session in archive: ${path}`)
}
const packed=JSON.parse(execFileSync('tar',['-xOf',target,'package/package.json'],{encoding:'utf8'}))
assert.equal(packed.name,pkg.name)
assert.equal(packed.version,pkg.version)
console.log(`Verified ${pkg.name}@${pkg.version}: ${entries.length} archive entries, required assets and text credential checks passed.`)

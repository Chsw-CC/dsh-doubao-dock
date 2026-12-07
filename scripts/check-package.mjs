import { readFileSync, existsSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const root=new URL('../',import.meta.url)
const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)))
const misplaced=readdirSync(root).filter(name=>/^\.preview-.*\.png$/i.test(name))
assert.deepEqual(misplaced,[],'Temporary preview screenshots belong in test-results/ui/, not the project root')
assert.ok(existsSync(new URL(pkg.icon,root)),`Missing package icon: ${pkg.icon}`)
const screenshots=JSON.parse(readFileSync(new URL('screenshots.json',root),'utf8'))
assert.ok(Array.isArray(screenshots)&&screenshots.length>0,'screenshots.json must list documentation screenshots')
for(const path of screenshots){
 assert.equal(typeof path,'string','Screenshot paths must be strings')
 assert.match(path,/^docs\/assets\/[^/]+\.png$/,'Documentation screenshots belong in docs/assets/')
 assert.ok(existsSync(new URL(path,root)),`Missing documentation screenshot: ${path}`)
}
for(const path of [pkg.main,pkg.exports['./client'],pkg.dsh.bundle.patch,'README.md','LICENSE','locale/zh.json'])assert.ok(existsSync(new URL('../'+path,import.meta.url)),`Missing package entry: ${path}`)
const {VERSION}=await import('../dist/service.js')
assert.equal(VERSION,pkg.version,'Built plugin version differs from package.json; run pnpm build before loading the plugin')
const entry=await import('../dist/index.js')
assert.equal(entry.name,pkg.name)
assert.equal(typeof entry.apply,'function')
assert.ok(entry.Config)
const client=readFileSync(new URL('../client.js',import.meta.url),'utf8')
const {ROUTES}=await import('../dist/http.js')
for(const path of ['/checkin','/checkin/all','/checkin/settings']){
 assert.ok(ROUTES.includes(path),`Missing built check-in route: ${path}; rebuild the plugin before loading it`)
}
assert.ok(client.includes('__ModuleLoader__.load'))
assert.ok(!client.includes('方舟'),'The shipped settings must target Doubao Work, not Ark')
assert.ok(client.includes('/login/start'),'The sign-in action must be wired')
assert.ok(client.includes('/quota'),'The quota view must use real routes')
console.log('Built plugin version, package entries, screenshot locations, Config schema and browser module verified.')

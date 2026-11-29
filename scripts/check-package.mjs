import { readFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'
const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url)))
for(const path of [pkg.main,pkg.exports['./client'],pkg.dsh.bundle.patch,'README.md','LICENSE','locale/zh.json'])assert.ok(existsSync(new URL('../'+path,import.meta.url)),`Missing package entry: ${path}`)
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
console.log('Package entries, Config schema and browser module verified.')

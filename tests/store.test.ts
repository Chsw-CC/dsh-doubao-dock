import assert from 'node:assert/strict'
import {test}from'node:test'
import{mkdtempSync,readFileSync,statSync,writeFileSync,rmSync}from'node:fs'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{DockStore}from'../src/store.js'
import{validateModels,validateSession}from'../src/validation.js'
function scratch(t:{after:(fn:()=>void)=>void}){const dir=mkdtempSync(join(tmpdir(),'doubao-store-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const session={cookie:'sessionid=test-only-not-a-real-session; sid_tt=test',userAgent:'Test Browser/1',query:{aid:'test',device_id:'test-device'},capturedAt:'2026-11-28T10:00:00Z'}
const model={id:'work-5',name:'工作模型',modelItemKey:'5',mode:'work',source:'manual',enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,tools:true,thinking:'auto'}
test('sessions persist atomically with owner-only permissions; public accounts never contain secrets',t=>{
 const dir=scratch(t),store=new DockStore(dir);const{id}=store.saveSession(session,{userId:'user-1',nickname:'测试'},'工作账号','browser')
 assert.equal(store.snapshot().activeAccountId,id);assert.equal(new DockStore(dir).account()?.session.cookie,session.cookie)
 assert.equal(statSync(store.file).mode&0o777,0o600)
 assert.ok(!JSON.stringify(store.publicAccounts()).includes('test-only-not-a-real-session'))
 assert.ok(!JSON.stringify(store.publicAccounts()).includes('Test Browser/1'))
 store.rename(id,'重命名');assert.equal(store.account()?.session.cookie,session.cookie)
})
test('relogging the same verified user updates the session without duplicating the account',t=>{
 const store=new DockStore(scratch(t)),first=store.saveSession(session,{userId:'u1'},'主账号','browser')
 const next=store.saveSession({...session,cookie:'sessionid=renewed-test-session'},{userId:'u1'},undefined,'browser')
 assert.equal(next.id,first.id);assert.equal(next.updated,true);assert.equal(store.snapshot().accounts.length,1);assert.equal(store.account()?.label,'主账号')
})
test('a rejected mutation leaves disk and memory untouched',t=>{
 const store=new DockStore(scratch(t));store.saveSession(session,{},'账号','manual');const before=readFileSync(store.file,'utf8')
 assert.throws(()=>store.mutate(d=>{d.accounts=[];throw Error('rollback')}))
 assert.equal(readFileSync(store.file,'utf8'),before);assert.equal(store.snapshot().accounts.length,1)
})
test('invalid or future-version config is never silently overwritten',t=>{
 const dir=scratch(t),file=join(dir,'state.json');writeFileSync(file,'{"version":999}')
 assert.throws(()=>new DockStore(dir),/保护原数据/);assert.equal(readFileSync(file,'utf8'),'{"version":999}')
})
test('session validation rejects header injection and foreign referers',()=>{
 assert.throws(()=>validateSession({...session,cookie:'sessionid=test\r\nx-evil:true'}))
 assert.throws(()=>validateSession({...session,referer:'https://evil.example/'}))
 assert.throws(()=>validateSession({...session,userAgent:''}))
})
test('work models retain string keys and enforce conservative byte-budget metadata',()=>{
 assert.equal(validateModels([model])[0].modelItemKey,'5')
 assert.equal(validateModels([{...model,modelItemKey:'seed-lite-7b'}])[0].modelItemKey,'seed-lite-7b')
 for(const models of [[model,model],[{...model,maxTokens:65536}],[{...model,contextWindow:32768}],[{...model,images:true}],[{...model,mode:'ark'}]])assert.throws(()=>validateModels(models))
})

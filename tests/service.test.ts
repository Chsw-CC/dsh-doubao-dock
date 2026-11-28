import assert from'node:assert/strict'
import{test}from'node:test'
import{mkdtempSync,rmSync}from'node:fs'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{createServer}from'node:http'
import{DockStore}from'../src/store.js'
import{DockService,ROUTE_PREFIX}from'../src/service.js'
import{handleHttp}from'../src/http.js'
import type{DoubaoClient}from'../src/doubao/client.js'
const session={cookie:'sessionid=private-test-cookie',userAgent:'Test Agent',query:{aid:'a',device_id:'d'},capturedAt:new Date().toISOString()}
const model={id:'doubao-work-5',name:'测试工作模型',modelItemKey:'5',mode:'work' as const,source:'remote' as const,enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,tools:true,thinking:'auto' as const}
function setup(t:{after:(fn:()=>void)=>void}){
 const dir=mkdtempSync(join(tmpdir(),'doubao-service-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir);let notifications=0;const calls:string[]=[]
 const service=new DockService({store,onModelsUpdated:()=>{notifications++},createClient:a=>({listModels:async()=>[model],getIdentity:async()=>({userId:a.id,nickname:a.label}),getQuota:async()=>({available:123,windows:[{name:'套餐积分',remaining:123,total:200}],updatedAt:new Date().toISOString()}),testModel:async()=>{calls.push(a.id);return{latencyMs:42}}})as unknown as DoubaoClient})
 return{store,service,calls,notifications:()=>notifications}
}
test('login-account selection, free checks, quota, model discovery and billed test form a working flow',async t=>{
 const{store,service,calls,notifications}=setup(t)
 const first=store.saveSession(session,{userId:'u1'},'主账号','browser'),second=store.saveSession({...session,cookie:'sessionid=second-test-session'},{userId:'u2'},'备用','manual')
 await service.dispatch('POST','/accounts/activate',{id:first.id});await service.dispatch('POST','/models/discover',{})
 await service.dispatch('POST','/accounts/check',{id:first.id});assert.equal(calls.length,0,'account checks must not create model requests')
 assert.equal(store.publicAccounts()[0].health?.state,'available')
 const quota=await service.dispatch('GET','/quota');assert.equal((quota.quota as{available:number}).available,123)
 await service.dispatch('POST','/accounts/activate',{id:second.id});await service.dispatch('POST','/models/test',{id:model.id});assert.deepEqual(calls,[second.id])
 await service.dispatch('POST','/accounts/save',{id:second.id,label:'重命名'});assert.equal(store.account()?.label,'重命名')
 await service.dispatch('POST','/accounts/remove',{id:second.id});assert.equal(service.getAccount()?.id,first.id);assert.ok(notifications()>=4)
 const publicData=JSON.stringify(service.state())+JSON.stringify(service.diagnostics());assert.ok(!publicData.includes('private-test-cookie'));assert.ok(!publicData.includes('Test Agent'));assert.ok(!JSON.stringify(service.diagnostics()).includes('u1'))
 await service.dispatch('POST','/activities/clear',{});assert.equal(store.snapshot().activities.length,0)
})
test('invalid operations preserve settings and unknown model tests are blocked before upstream calls',async t=>{
 const{service}=setup(t)
 await assert.rejects(service.dispatch('POST','/models/test',{id:'unknown'}),/先保存/)
 await service.dispatch('POST','/models/save',{models:[model]});await assert.rejects(service.dispatch('POST','/models/save',{models:[{...model,maxTokens:-1}]}))
 assert.deepEqual(service.getModels(),[model]);await assert.rejects(service.dispatch('POST','/accounts/activate',{id:'missing'}));await assert.rejects(service.dispatch('GET','/accounts/remove',{}))
})
test('HTTP rejects cross-site writes, malformed JSON and unsupported methods',async t=>{
 const{service}=setup(t),server=createServer((req,res)=>{void handleHttp(service,req,res)})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());const address=server.address();assert.ok(address&&typeof address==='object')
 const url=`http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
 const cross=await fetch(url+'/accounts/save',{method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},body:'{}'});assert.equal(cross.status,403)
 const bad=await fetch(url+'/accounts/save',{method:'POST',headers:{'content-type':'application/json'},body:'{bad'});assert.equal(bad.status,400)
 assert.equal((await fetch(url+'/accounts/remove')).status,405)
 const state=await fetch(url+'/state');assert.equal(state.headers.get('cache-control'),'no-store');assert.equal((await state.json()).ok,true)
})

test('a rejected concurrent login cannot rename or change the source of the pending browser session',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-login-race-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir)
 let persist:((secret:typeof session,identity:{userId:string})=>void|Promise<void>)|undefined
 let state:'idle'|'waiting'='idle'
 const service=new DockService({store,createLogin:options=>{
  persist=options.onSession
  return{status:()=>({state,message:'test'}),start:()=>{state='waiting';return{state,message:'test'}},cancel:async()=>({state:'cancelled',message:'test'})}as unknown as import('../src/auth.js').BrowserLoginManager
 },createClient:()=>({listModels:async()=>[model]})as unknown as DoubaoClient})
 await service.dispatch('POST','/login/start',{label:'浏览器账号'})
 await assert.rejects(service.dispatch('POST','/accounts/import',{label:'不应生效',cookie:session.cookie,userAgent:session.userAgent,query:session.query}),/先完成或取消/)
 assert.ok(persist);await persist(session,{userId:'verified-user'})
 assert.equal(store.account()?.label,'浏览器账号');assert.equal(store.account()?.source,'browser')
})

test('quota arriving after an account switch is never presented as the new account quota',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'doubao-quota-race-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const store=new DockStore(dir),a=store.saveSession(session,{userId:'A'},'A','browser'),b=store.saveSession(session,{userId:'B'},'B','browser')
 let finish:((quota:{windows:never[];updatedAt:string;available:number})=>void)|undefined
 const service=new DockService({store,createClient:()=>({getQuota:()=>new Promise(resolve=>{finish=resolve})})as unknown as DoubaoClient})
 await service.dispatch('POST','/accounts/activate',{id:a.id})
 const pending=service.dispatch('GET','/quota');await Promise.resolve();await service.dispatch('POST','/accounts/activate',{id:b.id})
 assert.ok(finish);finish({windows:[],updatedAt:new Date().toISOString(),available:99})
 await assert.rejects(pending,/账号已切换/)
 assert.equal(store.snapshot().quota[a.id].available,99);assert.equal(store.snapshot().quota[b.id],undefined)
})

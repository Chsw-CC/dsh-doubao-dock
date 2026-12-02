import assert from 'node:assert/strict'
import {test,type TestContext}from'vitest'
import{mkdtempSync,readFileSync,statSync,writeFileSync,rmSync}from'node:fs'
import{tmpdir}from'node:os'
import{join}from'node:path'
import{DockStore}from'../src/store.js'
import{validateModels,validateSession}from'../src/validation.js'
function scratch(t:TestContext){const dir=mkdtempSync(join(tmpdir(),'doubao-store-test-'));t.onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));return dir}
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
test('accounts saved by the retired desktop reader remain readable and manageable',t=>{
 const dir=scratch(t),store=new DockStore(dir),legacySession={...session,referer:'chrome://doubao-chat/'}
 const{id}=store.saveSession(legacySession,{userId:'legacy-local-user'},'已有客户端账号','local')
 const before=readFileSync(store.file,'utf8'),restored=new DockStore(dir)
 assert.equal(restored.account()?.id,id);assert.equal(restored.account()?.source,'local')
 assert.deepEqual(restored.account()?.session,legacySession)
 assert.equal(readFileSync(store.file,'utf8'),before)
 restored.rename(id,'保留的账号')
 assert.equal(restored.account()?.label,'保留的账号');assert.equal(restored.account()?.session.cookie,session.cookie)
 assert.ok(!JSON.stringify(restored.publicAccounts()).includes(session.cookie))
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

test('large context budgets validate and persist across store reloads',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const configured=validateModels([{...model,contextWindow:512000}])
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].contextWindow,512000)
 assert.equal(validateModels([{...model,contextWindow:1_000_000}])[0].contextWindow,1_000_000)
 assert.throws(()=>validateModels([{...model,contextWindow:1_000_001}]))
})

test('upstream campaign labels survive model validation, save and reload',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const configured=validateModels([{...model,badge:'新上线 · 限时优惠 0.01x'}])
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].badge,'新上线 · 限时优惠 0.01x')
})

test('saved reasoning defaults persist and must match a known client effort',t=>{
 const reasoningLevels=[{id:'3',name:'低',level:3},{id:'8',name:'中',level:8},{id:'5',name:'高',level:5}]
 const configured=validateModels([{...model,reasoningLevels,defaultReasoningEffort:'8'}])
 const dir=scratch(t),store=new DockStore(dir)
 store.mutate(d=>{d.models=configured})
 assert.equal(new DockStore(dir).snapshot().models[0].defaultReasoningEffort,'8')
 assert.throws(()=>validateModels([{...model,reasoningLevels,defaultReasoningEffort:'unknown'}]),/模型目录提供的档位/)
 assert.throws(()=>validateModels([{...model,defaultReasoningEffort:'8'}]),/模型目录提供的档位/)
})

test('legacy version-2 states load with automatic check-in disabled and no check-in history',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'legacy-checkin'},'旧配置','browser')
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 delete raw.autoCheckin;delete raw.checkins
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.equal(restored.account()?.id,account.id);assert.equal(restored.snapshot().autoCheckin,false)
 assert.deepEqual(restored.snapshot().checkins,{})
 assert.equal(readFileSync(store.file,'utf8'),JSON.stringify(raw),'loading a legacy state should not rewrite it')
})

test('automatic check-in preferences and validated account results survive a restart',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const first=store.saveSession(session,{userId:'persist-checkin-a'},'已签到','browser')
 const second=store.saveSession({...session,cookie:'sessionid=persist-checkin-b'},{userId:'persist-checkin-b'},'暂无活动','browser')
 const success={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success' as const,reward:20}
 const unavailable={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'unavailable' as const}
 store.mutate(d=>{d.autoCheckin=true;d.checkins[first.id]=success;d.checkins[second.id]=unavailable})
 store.activity('checkin.manual','success')
 const restored=new DockStore(dir)
 assert.equal(restored.snapshot().autoCheckin,true)
 assert.deepEqual(restored.snapshot().checkins[first.id],success);assert.deepEqual(restored.snapshot().checkins[second.id],unavailable)
 assert.equal(restored.publicAccounts().find(a=>a.id===first.id)?.checkin?.reward,20)
 assert.equal(restored.snapshot().activities[0].action,'checkin.manual')
 const publicData=JSON.stringify(restored.publicAccounts())
 assert.ok(!publicData.includes(session.cookie));assert.ok(!publicData.includes(session.userAgent))
})

test('invalid and orphaned persisted check-in results are ignored without losing saved accounts',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const accounts=Array.from({length:4},(_,i)=>store.saveSession({...session,cookie:`sessionid=validate-checkin-${i}`},{userId:`validate-checkin-${i}`},`账号 ${i}`,'browser'))
 const raw=JSON.parse(readFileSync(store.file,'utf8'))
 raw.autoCheckin='true'
 raw.checkins={
  [accounts[0].id]:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'already'},
  [accounts[1].id]:{date:'not-a-day',checkedAt:'2026-11-29T01:00:00.000Z',status:'success'},
  [accounts[2].id]:{date:'2026-11-29',checkedAt:'not-a-time',status:'success'},
  [accounts[3].id]:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'invented-status'},
  orphan:{date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success'},
 }
 writeFileSync(store.file,JSON.stringify(raw))
 const restored=new DockStore(dir)
 assert.equal(restored.snapshot().accounts.length,4);assert.equal(restored.snapshot().autoCheckin,false)
 assert.deepEqual(Object.keys(restored.snapshot().checkins),[accounts[0].id])
 assert.equal(restored.publicAccounts()[0].checkin?.status,'already')
})

test('renewing credentials for the same user preserves an already completed daily check-in',t=>{
 const store=new DockStore(scratch(t)),account=store.saveSession(session,{userId:'renew-checkin'},'主账号','browser')
 const completed={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'success' as const,reward:20}
 store.mutate(d=>{d.checkins[account.id]=completed})
 const renewed=store.saveSession({...session,cookie:'sessionid=renewed-with-checkin',capturedAt:'2026-11-29T02:00:00.000Z'},{userId:'renew-checkin'},undefined,'browser')
 assert.equal(renewed.id,account.id);assert.deepEqual(store.snapshot().checkins[account.id],completed)
})

test('persisted automatic failure attempts and stop codes survive a restart',t=>{
 const dir=scratch(t),store=new DockStore(dir)
 const account=store.saveSession(session,{userId:'retry-state-checkin'},'失败状态','browser')
 const failed={date:'2026-11-29',checkedAt:'2026-11-29T01:00:00.000Z',status:'error' as const,message:'请重新登录。',attempts:3,code:'SESSION_EXPIRED'}
 store.mutate(d=>{d.autoCheckin=true;d.checkins[account.id]=failed})
 assert.deepEqual(new DockStore(dir).snapshot().checkins[account.id],failed,'a restart must not reset the retry budget or a credential stop')
 store.saveSession({...session,cookie:'sessionid=retry-with-new-session',capturedAt:'2026-11-29T02:00:00.000Z'},{userId:'retry-state-checkin'},undefined,'browser')
 assert.equal(store.snapshot().checkins[account.id],undefined,'renewed credentials allow a fresh attempt')
})

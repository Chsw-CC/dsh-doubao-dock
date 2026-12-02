import { randomUUID } from 'node:crypto'
import { DockStore } from './store.js'
import { createAccountPool } from './account-pool.js'
import { BrowserLoginManager, AuthError, type BrowserLoginOptions } from './auth.js'
import { CheckinRequestError, DoubaoClient } from './doubao/client.js'
import { checkinWithBrowser } from './doubao/browser-checkin.js'
import { ACCOUNT_BACKUP_FORMAT, ACCOUNT_IMPORT_MAX_BYTES, InputError, object, text, validateAccountBackup, validateModels } from './validation.js'
import type { Account, AccountBackup, CheckinStatus, Health, ModelConfig, QuotaSummary, VerifiedAccountImport } from './types.js'
export const VERSION='0.2.2'
export const ROUTE_PREFIX='/plugins/dsh-doubao-dock'
export const CHECKIN_TIMEZONE='Asia/Shanghai'
export function checkinDate(now=Date.now()):string{return new Date(now+8*60*60*1000).toISOString().slice(0,10)}
type CheckinResult={accountId:string;ok:true;checkin:CheckinStatus}|{accountId:string;ok:false;error:string;code:string}
type AccountImportResult={index:number;label:string;ok:true}|{index:number;label:string;ok:false;error:string;code:string}
export class HttpError extends Error {constructor(readonly status:number,message:string,readonly code='REQUEST_FAILED'){super(message)}}
export function publicError(error:unknown):{status:number;error:string;code:string}{
  if(error instanceof InputError||error instanceof HttpError||error instanceof AuthError)return{status:error.status,error:error.message,code:error.code}
  const e=error as {status?:number;code?:string|number;name?:string}
  if(e?.status===401||(e?.status===403&&e?.code==='AUTH')||['SESSION_EXPIRED','NOT_LOGGED_IN','UNAUTHORIZED','AUTH_EXPIRED'].includes(String(e?.code)))return{status:401,error:'豆包未接受当前登录会话，请重新登录并完成页面验证。',code:'SESSION_EXPIRED'}
  if(['RISK_CONTROL','RISK_CHALLENGE','710022004'].includes(String(e?.code)))return{status:429,error:'豆包要求验证或暂时限制了请求。请重新登录，并在豆包页面手动完成验证后再试。',code:'RISK_CONTROL'}
  if(e?.status===429||['RATE_LIMITED','ACCOUNT_RATE_LIMITED','QUOTA_EXHAUSTED','QUOTA_EXCEEDED'].includes(String(e?.code)))return{status:429,error:'豆包工作额度不足或请求受限，请在豆包官方页面查看额度，或稍后重试。',code:'RATE_LIMITED'}
  if(e?.code==='IDENTITY_INCOMPLETE')return{status:400,error:'会话缺少同次登录的工作请求参数。请重新登录，在打开的豆包窗口切到「工作」并手动发送一条消息。',code:'IDENTITY_INCOMPLETE'}
  if(e?.code==='CHECKIN_REWARD_FAILED')return{status:502,error:'豆包已记录今日签到，但奖励发放失败，请在豆包官方页面查看。',code:'CHECKIN_REWARD_FAILED'}
  if(e?.code==='CHECKIN_UNCONFIRMED')return{status:502,error:'豆包尚未确认签到及奖励结果，请在豆包官方页面检查后重试。',code:'CHECKIN_UNCONFIRMED'}
  if(e?.name==='AbortError'||e?.name==='TimeoutError'||e?.code==='TIMEOUT')return{status:504,error:'请求已取消或超时，请检查网络后重试。',code:'TIMEOUT'}
  if(error instanceof CheckinRequestError){
    const phase={activity:'读取签到活动',claim:'提交签到',verification:'确认签到结果'}[error.phase]
    const details:string[]=[],httpStatus=error.httpStatus
    if(typeof httpStatus==='number'&&Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599)details.push(`HTTP ${httpStatus}`)
    if([710010202,710010702].includes(error.upstreamCode??-1))details.push(`上游错误码 ${error.upstreamCode}`)
    if(error.code==='INVALID_RESPONSE')details.push('响应格式不兼容')
    if(error.code==='TRANSPORT')details.push('网络连接失败')
    const advice=error.code==='TRANSPORT'?'请检查网络或代理后重试。':httpStatus===404?'签到接口不存在或尚未开放，可能需要更新插件。':httpStatus!==undefined&&httpStatus>=500?'豆包签到服务暂时不可用，请稍后重试。':'请在豆包官方页面确认签到入口，并重新登录以采集完整工作请求身份。'
    return{status:502,error:`${phase}失败${details.length?`（${details.join('，')}）`:''}。${advice}`,code:'CHECKIN_UPSTREAM_ERROR'}
  }
  return{status:502,error:'豆包工作服务请求失败。请检查登录状态、网络和账号权限；私有接口发生变化时可能需要更新插件。',code:'UPSTREAM_ERROR'}
}
export interface ServiceOptions {
  store?:DockStore
  onModelsUpdated?:()=>void
  createClient?:(account:Account)=>DoubaoClient
  createLogin?:(options:BrowserLoginOptions)=>BrowserLoginManager
  preview?:boolean
  /** @internal Browser transport injection for deterministic offline tests. */
  checkinBrowser?:typeof checkinWithBrowser
  /** @internal Exercise dormant check-in flows with an injected client; never read from host config. */
  checkinForTests?:boolean
}
export class DockService {
  readonly store:DockStore
  readonly login:BrowserLoginManager
  private disposed=false
  private readonly accountPool=createAccountPool({snapshot:()=>this.store.snapshot(),onSwitch:()=>{this.record('account.autoswitch','success');this.notify()}})
  private pendingLabel:string|undefined
  private sessionSource:Account['source']='browser'
  private accountImportPending=false
  private readonly checkinPending=new Map<string,{session:string;operation:Promise<CheckinStatus>;controller:AbortController}>()
  private readonly checkinEnabled:boolean
  private readonly checkinAutomationForTests:boolean
  private readonly checkinTimer:ReturnType<typeof setInterval>|undefined
  private autoCheckinRun:Promise<void>|undefined
  constructor(private readonly options:ServiceOptions={}){
    this.store=options.store??new DockStore()
    this.checkinAutomationForTests=options.checkinForTests===true&&typeof options.createClient==='function'
    this.checkinEnabled=true
    if(!this.checkinAutomationForTests&&this.store.snapshot().autoCheckin)this.store.mutate(d=>{d.autoCheckin=false})
    const authOptions:BrowserLoginOptions={directory:this.store.directory,onSession:(secret,identity)=>{
      if(this.disposed)throw new HttpError(409,'插件已停用，请重新启用后登录。','DISPOSED')
      if(this.accountImportPending)throw new HttpError(409,'账号导入进行中，请稍后再登录。','IMPORT_BUSY')
      this.store.saveSession(secret,identity,this.pendingLabel,this.sessionSource)
      this.accountPool.clear()
      this.record('account.login','success');this.notify()
      void this.refreshModels().catch(()=>{this.record('models.discover','error')})
      if(this.checkinAutomationForTests)void this.runAutoCheckin().catch(()=>{this.record('checkin.auto','error')})
    }}
    this.login=options.createLogin?.(authOptions)??new BrowserLoginManager(authOptions)
    if(this.checkinAutomationForTests){
      this.checkinTimer=setInterval(()=>{void this.runAutoCheckin().catch(()=>{this.record('checkin.auto','error')})},60_000)
      this.checkinTimer.unref?.()
      void this.runAutoCheckin().catch(()=>{this.record('checkin.auto','error')})
    }
  }
  getAccount=():Account|undefined=>this.store.account()
  getModels=():ModelConfig[]=>this.store.snapshot().models
  bindAccountPool=(signal?:AbortSignal)=>this.accountPool.bind(signal)
  private client(account:Account):DoubaoClient{return this.options.createClient?.(account)??new DoubaoClient({session:account.session})}
  private requireAccount():Account{const account=this.getAccount();if(!account)throw new HttpError(400,'请先登录豆包工作账号。','NO_ACCOUNT');return account}
  private record(action:string,status:'success'|'error'){if(this.disposed)return;try{this.store.activity(action,status)}catch{/* Never replace a completed operation with a logging failure. */}}
  private assertLoginIdle(){if(this.disposed)throw new HttpError(409,'插件已停用，请重新启用后登录。','DISPOSED');if(this.accountImportPending)throw new HttpError(409,'账号导入进行中，请稍后再试。','IMPORT_BUSY');if(['starting','waiting'].includes(this.login.status().state))throw new HttpError(409,'请先完成或取消当前登录。','LOGIN_BUSY')}
  private notify(){if(this.disposed)return;try{this.options.onModelsUpdated?.()}catch{/* The persisted catalog remains authoritative. */}}
  state(){const s=this.store.snapshot();return{ok:true,version:VERSION,provider:'doubao',accounts:this.store.publicAccounts(),activeAccountId:s.activeAccountId,autoSwitch:s.autoSwitch,accountPoolIds:s.accountPoolIds,lastAccountSwitch:this.accountPool.lastSwitch,models:s.models,activities:s.activities,quotas:s.quota,checkinEnabled:this.checkinEnabled,autoCheckin:this.checkinAutomationForTests&&s.autoCheckin,checkinTimezone:CHECKIN_TIMEZONE,configDir:this.store.directory,login:this.login.status(),...(this.options.preview?{preview:true}:{})}}
  diagnostics(){const s=this.store.snapshot();return{ok:true,report:{plugin:'dsh-doubao-dock',version:VERSION,provider:'doubao',connection:'doubao-work-session',runtime:process.version,platform:process.platform,accountCount:s.accounts.length,autoSwitch:s.autoSwitch,accountPoolCount:s.accountPoolIds.length,credentialSource:this.getAccount()?'local-session':'none',modelCount:s.models.length,enabledModelCount:s.models.filter(m=>m.enabled).length,catalogSource:[...new Set(s.models.map(m=>m.source))],loginState:this.login.status().state,storage:'local-owner-only-file-not-encrypted',toolExecution:'harness-declared-tools-only',preview:Boolean(this.options.preview)}}}
  private exportAccounts(id:unknown):{ok:true;backup:AccountBackup}{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    const snapshot=this.store.snapshot(),accountId=id===undefined?undefined:text(id,'账号 ID')
    const accounts=accountId===undefined?snapshot.accounts:snapshot.accounts.filter(account=>account.id===accountId)
    if(!accounts.length)throw new InputError(accountId===undefined?'没有可导出的账号':'账号不存在')
    const backup:AccountBackup={format:ACCOUNT_BACKUP_FORMAT,version:1,exportedAt:new Date().toISOString(),accounts:accounts.map(account=>({label:account.label,session:account.session}))}
    if(Buffer.byteLength(JSON.stringify(backup,null,2)+'\n','utf8')>ACCOUNT_IMPORT_MAX_BYTES||Buffer.byteLength(JSON.stringify({backup}),'utf8')>ACCOUNT_IMPORT_MAX_BYTES)throw new HttpError(413,'账号备份超过 2 MiB 上限，请逐个导出账号。','BACKUP_TOO_LARGE')
    return{ok:true,backup}
  }
  private async importAccounts(value:unknown):Promise<Record<string,unknown>>{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    this.assertLoginIdle()
    const backup=validateAccountBackup(value)
    this.accountImportPending=true
    try{
      const results:AccountImportResult[]=new Array(backup.accounts.length),verified:Array<VerifiedAccountImport|undefined>=new Array(backup.accounts.length)
      let cursor=0
      const workers=Array.from({length:Math.min(4,backup.accounts.length)},async()=>{
        while(!this.disposed){
          const index=cursor++;if(index>=backup.accounts.length)return
          const entry=backup.accounts[index]
          try{
            const account:Account={id:randomUUID(),label:entry.label,session:entry.session,source:'manual',createdAt:new Date().toISOString()}
            const identity=await this.client(account).getIdentity()
            if(this.disposed)return
            const userId=typeof identity?.userId==='string'?identity.userId.trim():''
            if(!userId||userId.length>200||/[\u0000-\u001f]/.test(userId))throw new HttpError(400,'无法验证该会话的稳定用户身份，请重新登录后再导出。','IDENTITY_UNCONFIRMED')
            const safeIdentity:VerifiedAccountImport['identity']={userId}
            if(typeof identity.nickname==='string'&&identity.nickname.trim()&&identity.nickname.trim().length<=100&&!/[\u0000-\u001f]/.test(identity.nickname))safeIdentity.nickname=identity.nickname.trim()
            if(typeof identity.avatarUrl==='string'&&identity.avatarUrl.startsWith('https://')&&identity.avatarUrl.length<=2048&&!/[\u0000-\u001f]/.test(identity.avatarUrl))safeIdentity.avatarUrl=identity.avatarUrl
            verified[index]={...entry,identity:safeIdentity};results[index]={index,label:entry.label,ok:true}
          }catch(error){const safe=publicError(error);results[index]={index,label:entry.label,ok:false,error:safe.error,code:safe.code}}
        }
      })
      await Promise.all(workers)
      if(this.disposed)throw new HttpError(409,'插件已停用，未导入账号。','DISPOSED')
      if(['starting','waiting'].includes(this.login.status().state))throw new HttpError(409,'登录状态已变化，未导入账号，请完成或取消登录后重试。','LOGIN_BUSY')
      const committed=this.store.importAccounts(verified.filter((entry):entry is VerifiedAccountImport=>Boolean(entry)))
      for(const id of committed.changedSessionIds)this.checkinPending.get(id)?.controller.abort()
      if(committed.added||committed.updated){this.accountPool.clear();this.notify()}
      return{...this.state(),added:committed.added,updated:committed.updated,failed:results.filter(result=>!result.ok).length,results}
    }finally{this.accountImportPending=false}
  }
  async dispose(){this.disposed=true;clearInterval(this.checkinTimer);for(const pending of this.checkinPending.values())pending.controller.abort();await this.login.cancel()}
  private async refreshModels(){
    const account=this.requireAccount(),rows=await this.client(account).listModels()
    const current=this.getAccount();if(this.disposed||current?.id!==account.id||current.session.cookie!==account.session.cookie||current.session.capturedAt!==account.session.capturedAt)throw new HttpError(409,'账号已切换或会话已更新，请重新刷新当前账号的模型。','ACCOUNT_CHANGED')
    const previous=this.getModels(),hadModels=previous.length>0
    const models=rows.map(row=>{const old=previous.find(m=>m.modelItemKey===row.modelItemKey);return{...row,enabled:old?.enabled??(!hadModels&&row.mode==='work'),contextWindow:old?.contextWindow??row.contextWindow,maxTokens:old?.maxTokens??row.maxTokens,images:false,tools:old?.tools??row.tools,thinking:old?.thinking??row.thinking,...(old?.defaultReasoningEffort&&row.reasoningLevels?.some(level=>level.id===old.defaultReasoningEffort)?{defaultReasoningEffort:old.defaultReasoningEffort}:{})}})
    const validated=validateModels(models)
    if(!validated.length)throw new HttpError(502,'豆包未返回可用的工作模型目录，请稍后刷新，或在豆包官方页面确认账号是否可使用工作模式。','EMPTY_CATALOG')
    this.store.mutate(d=>{d.models=validated});this.record('models.discover','success');this.notify()
    return{ok:true,count:validated.length,added:validated.filter(m=>!previous.some(p=>p.id===m.id)).length}
  }
  private sameSession(account:Account):boolean{const current=this.store.account(account.id);return Boolean(current&&JSON.stringify(current.session)===JSON.stringify(account.session))}
  private async quota(account:Account):Promise<QuotaSummary>{const quota=await this.client(account).getQuota();if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED');if(this.sameSession(account))this.store.mutate(d=>{if(d.accounts.some(a=>a.id===account.id))d.quota[account.id]=quota});return quota}
  private async currentQuota(force=false){const account=this.requireAccount(),cached=this.store.snapshot().quota[account.id];const fresh=cached&&Date.now()-Date.parse(cached.updatedAt)<30000;const quota=!force&&fresh?cached:await this.quota(account);if(this.getAccount()?.id!==account.id||!this.sameSession(account))throw new HttpError(409,'账号已切换或会话已更新，请刷新当前账号额度。','ACCOUNT_CHANGED');return{ok:true,accountId:account.id,quota}}
  private async refreshAllQuotas(){
    const accounts=this.store.snapshot().accounts
    if(!accounts.length)throw new InputError('请先登录豆包账号')
    const results:Array<{accountId:string;ok:true;quota:QuotaSummary}|{accountId:string;ok:false;error:string;code:string}>=new Array(accounts.length)
    let cursor=0
    const workers=Array.from({length:Math.min(4,accounts.length)},async()=>{
      while(true){
        const index=cursor++;if(index>=accounts.length)return
        const account=accounts[index]
        try{
          const quota=await this.quota(account)
          if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
          results[index]={accountId:account.id,ok:true,quota}
        }catch(error){const safe=publicError(error);results[index]={accountId:account.id,ok:false,error:safe.error,code:safe.code}}
      }
    })
    await Promise.all(workers)
    const succeeded=results.filter(result=>result.ok).length,failed=results.length-succeeded
    const errors=Object.fromEntries(results.flatMap(result=>result.ok?[]:[[result.accountId,result.error]]))
    this.record('quota.refresh',succeeded?'success':'error')
    return{...this.state(),succeeded,failed,results,errors}
  }
  private assertCheckinSession(account:Account):void{
    if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
    if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')
  }
  private assertCheckinEnabled():void{if(!this.checkinEnabled)throw new HttpError(403,'签到功能尚未完成真实账号验证，暂时停用。','CHECKIN_DISABLED')}
  private assertCheckinAutomationEnabled():void{if(!this.checkinAutomationForTests)throw new HttpError(403,'自动签到和定时签到暂时停用。','CHECKIN_DISABLED')}
  private async checkinAccount(account:Account,source:'manual'|'auto'):Promise<CheckinStatus>{
    this.assertCheckinEnabled()
    if(source==='auto')this.assertCheckinAutomationEnabled()
    this.assertCheckinSession(account)
    const pending=this.checkinPending.get(account.id),session=JSON.stringify(account.session)
    if(pending){
      if(pending.session!==session){
        // Let the old operation finish without passing its result to renewed credentials.
        pending.controller.abort()
        try{await pending.operation}catch{/* Its caller owns the previous session's failure. */}
        this.assertCheckinSession(account)
        if(this.checkinPending.get(account.id)===pending)this.checkinPending.delete(account.id)
        return this.checkinAccount(account,source)
      }
      const result=await pending.operation
      this.assertCheckinSession(account)
      return result
    }
    const previous=this.store.snapshot().checkins[account.id],date=checkinDate()
    if(previous?.date===date&&(previous.status==='success'||previous.status==='already'))return{...previous,status:'already',message:'今日已签到（本机记录）。'}
    const controller=new AbortController(),operation=this.performCheckin(account,source,date,previous,controller.signal)
    const entry={session,operation,controller}
    this.checkinPending.set(account.id,entry)
    try{return await operation}finally{if(this.checkinPending.get(account.id)===entry)this.checkinPending.delete(account.id)}
  }
  private async performCheckin(account:Account,source:'manual'|'auto',date:string,previous:CheckinStatus|undefined,signal:AbortSignal):Promise<CheckinStatus>{
    const attempts=previous?.date===date?(previous.attempts??1)+1:1
    try{
      const simulated=this.checkinAutomationForTests||(this.options.preview===true&&typeof this.options.createClient==='function')
      const result=simulated?await this.client(account).checkin(signal):await(this.options.checkinBrowser??checkinWithBrowser)({session:account.session,expectedUserId:account.identity?.userId,directory:this.store.directory,signal})
      signal.throwIfAborted()
      this.assertCheckinSession(account)
      const checkin:CheckinStatus={date,checkedAt:new Date().toISOString(),status:result.status,attempts,
        message:result.message??(result.status==='unavailable'?'当前账号暂无可领取的签到活动。':result.status==='already'?'今日已签到。':'签到成功。'),
        ...(result.reward!==undefined?{reward:result.reward}:{})}
      // Claim confirmation and the optional balance refresh have independent outcomes.
      this.store.mutate(d=>{d.checkins[account.id]=checkin})
      if(result.status!=='unavailable'){
        try{await this.quota(account)}catch{
          this.assertCheckinSession(account)
          checkin.message='今日签到已完成，积分刷新失败，请稍后刷新额度。'
          this.store.mutate(d=>{d.checkins[account.id]=checkin})
        }
      }
      this.assertCheckinSession(account)
      this.record(result.status==='unavailable'?'checkin.unavailable':`checkin.${source}`,'success')
      return checkin
    }catch(error){
      this.assertCheckinSession(account)
      if(signal.aborted)throw error
      const safe=publicError(error)
      this.store.mutate(d=>{d.checkins[account.id]={date,checkedAt:new Date().toISOString(),status:'error',message:safe.error,code:safe.code,attempts}})
      this.record(`checkin.${source}`,'error')
      throw error
    }
  }
  private async checkinBatch(accounts:Account[],source:'manual'|'auto'):Promise<CheckinResult[]>{
    const results:CheckinResult[]=new Array(accounts.length)
    let cursor=0
    // Real manual claims start only after one explicit click. Run them
    // sequentially so each account owns its isolated browser without opening a
    // burst of windows or overlapping upstream claims; offline simulations
    // and the existing bounded test-only automation keep their worker pool.
    const simulated=this.checkinAutomationForTests||(this.options.preview===true&&typeof this.options.createClient==='function')
    const concurrency=source==='manual'&&!simulated?1:4
    const workers=Array.from({length:Math.min(concurrency,accounts.length)},async()=>{
      while(true){
        const index=cursor++;if(index>=accounts.length)return
        const account=accounts[index]
        if(source==='auto'&&(this.disposed||!this.store.snapshot().autoCheckin))return
        try{results[index]={accountId:account.id,ok:true,checkin:await this.checkinAccount(account,source)}}
        catch(error){const safe=publicError(error);results[index]={accountId:account.id,ok:false,error:safe.error,code:safe.code}}
      }
    })
    await Promise.all(workers)
    return results.filter(Boolean)
  }
  /** Run at startup, after login/enabling, and once per minute while the plugin lives. */
  async runAutoCheckin():Promise<void>{
    if(!this.checkinAutomationForTests||this.disposed||!this.store.snapshot().autoCheckin)return
    if(this.autoCheckinRun)return this.autoCheckinRun
    const run=async()=>{
      const snapshot=this.store.snapshot(),today=checkinDate(),now=Date.now()
      const accounts=snapshot.accounts.filter(account=>{
        const previous=snapshot.checkins[account.id]
        if(!previous||previous.date!==today)return true
        if(previous.status!=='error')return false
        if(previous.code==='SESSION_EXPIRED'||previous.code==='RISK_CONTROL'||previous.code==='IDENTITY_INCOMPLETE')return false
        return(previous.attempts??1)<3&&now-Date.parse(previous.checkedAt)>=60*60*1000
      })
      await this.checkinBatch(accounts,'auto')
    }
    const pending=run();this.autoCheckinRun=pending
    try{await pending}finally{if(this.autoCheckinRun===pending)this.autoCheckinRun=undefined}
  }
  private async checkinAll(){
    const accounts=this.store.snapshot().accounts
    if(!accounts.length)throw new InputError('请先登录豆包账号')
    const results=await this.checkinBatch(accounts,'manual')
    const failed=results.filter(result=>!result.ok).length,skipped=results.filter(result=>result.ok&&result.checkin.status==='unavailable').length
    const errors=Object.fromEntries(results.flatMap(result=>result.ok?[]:[[result.accountId,result.error]]))
    return{...this.state(),succeeded:results.length-failed-skipped,failed,skipped,results,errors}
  }
  private async checkAccount(account:Account):Promise<Health>{
    const started=Date.now();let health:Health
    const assertCurrent=()=>{if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED');if(!this.sameSession(account))throw new HttpError(409,'账号已移除或会话已更新，请重试。','ACCOUNT_CHANGED')}
    assertCurrent()
    try{const identity=await this.client(account).getIdentity();assertCurrent();health={state:'available',checkedAt:new Date().toISOString(),latencyMs:Date.now()-started,message:'登录验证成功（只读检查）'};this.store.mutate(d=>{const row=d.accounts.find(a=>a.id===account.id);if(row)row.identity=identity});try{await this.quota(account)}catch{/* Quota is independently optional. */}}
    catch(error){const safe=publicError(error);health={state:safe.code==='SESSION_EXPIRED'?'credentials':safe.status===429?'rate_limited':safe.code==='TIMEOUT'?'network':'error',checkedAt:new Date().toISOString(),message:safe.error}}
    assertCurrent()
    this.store.mutate(d=>{if(d.accounts.some(a=>a.id===account.id))d.health[account.id]=health});this.record('connection.check',health.state==='available'?'success':'error');return health
  }
  async dispatch(method:string,path:string,body:unknown={}):Promise<Record<string,unknown>>{
    if(method==='GET'&&path==='/state')return this.state()
    if(method==='GET'&&path==='/diagnostics')return this.diagnostics()
    if(method==='GET'&&path==='/login/status')return{ok:true,...this.login.status(),login:this.login.status()}
    if(method==='GET'&&path==='/quota')return this.currentQuota()
    if(method!=='POST')throw new HttpError(405,'请求方法不受支持。','METHOD_NOT_ALLOWED')
    if(path==='/checkin')this.assertCheckinEnabled()
    if(path==='/checkin/all')this.assertCheckinEnabled()
    const value=object(body)
    switch(path){
      case'/login/start':{this.assertLoginIdle();this.pendingLabel=value.label?text(value.label,'账号名称',80):undefined;this.sessionSource='browser';const login=this.login.start();return{ok:true,...login,login}}
      case'/login/cancel':{const login=await this.login.cancel();return{ok:true,...login,login}}
      case'/accounts/import':{
        this.assertLoginIdle()
        this.pendingLabel=value.label?text(value.label,'账号名称',80):undefined;this.sessionSource='manual'
        const query=value.query===undefined?undefined:object(value.query) as Record<string,string>
        const login=await this.login.importCookie(text(value.cookie,'Cookie',32768),{userAgent:text(value.userAgent,'User-Agent',1024),...(value.secChUa?{secChUa:text(value.secChUa,'sec-ch-ua',1024)}:{}),...(query?{query}:{})});return{ok:true,...login,login}
      }
      case'/accounts/export':return this.exportAccounts(value.id)
      case'/accounts/import-file':return this.importAccounts(value.backup)
      case'/accounts/save':{this.store.rename(text(value.id,'账号 ID'),value.label);this.record('account.rename','success');return{ok:true}}
      case'/accounts/auto-switch':{
        if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED')
        if(value.enabled===undefined&&value.accountIds===undefined)throw new InputError('请提供自动切换开关或入池账号')
        if(value.enabled!==undefined&&typeof value.enabled!=='boolean')throw new InputError('账号自动切换开关必须为布尔值')
        const snapshot=this.store.snapshot(),enabled=value.enabled===undefined?snapshot.autoSwitch:value.enabled as boolean
        if(value.accountIds!==undefined&&(!Array.isArray(value.accountIds)||value.accountIds.length>50||value.accountIds.some(id=>typeof id!=='string'||!snapshot.accounts.some(a=>a.id===id))))throw new InputError('账号池包含无效或不存在的账号，请刷新后重试')
        const ids=value.accountIds===undefined?[...snapshot.accountPoolIds]:[...new Set(value.accountIds as string[])]
        if(enabled&&!ids.length){
          if(value.enabled!==true||snapshot.autoSwitch)throw new InputError('自动切换开启时至少保留一个入池账号')
          const initial=snapshot.accounts.find(a=>a.id===snapshot.activeAccountId)??snapshot.accounts[0]
          if(!initial)throw new InputError('请先添加账号，再开启自动切换')
          ids.push(initial.id)
        }
        this.store.mutate(d=>{d.autoSwitch=enabled;d.accountPoolIds=ids});this.accountPool.clear()
        this.record('account.switchsettings','success');return this.state()
      }
      case'/accounts/activate':{const id=text(value.id,'账号 ID');if(!this.store.account(id))throw new InputError('账号不存在');this.store.mutate(d=>{d.activeAccountId=id});this.accountPool.clear(id);this.record('account.activate','success');this.notify();return{ok:true}}
      case'/accounts/remove':{const id=text(value.id,'账号 ID');if(!this.store.account(id))throw new InputError('账号不存在');this.store.mutate(d=>{d.accounts=d.accounts.filter(a=>a.id!==id);delete d.health[id];delete d.quota[id];delete d.checkins[id];d.accountPoolIds=d.accountPoolIds.filter(member=>member!==id);if(!d.accountPoolIds.length)d.autoSwitch=false;if(d.activeAccountId===id)d.activeAccountId=d.accounts[0]?.id??null});this.accountPool.clear(id);this.checkinPending.get(id)?.controller.abort();this.record('account.remove','success');this.notify();return{ok:true}}
      case'/accounts/check':{if(value.id!==undefined){const id=text(value.id,'账号 ID'),a=this.store.account(id);if(!a)throw new InputError('账号不存在');return{ok:true,id,health:await this.checkAccount(a)}}const accounts=this.store.snapshot().accounts;if(!accounts.length)throw new InputError('请先登录豆包账号');const checks=[];for(const a of accounts)checks.push({id:a.id,health:await this.checkAccount(a)});return{ok:true,checks}}
      case'/quota/refresh':{try{const result=await this.currentQuota(true);this.record('quota.refresh','success');return result}catch(error){this.record('quota.refresh','error');throw error}}
      case'/quotas/refresh':return this.refreshAllQuotas()
      case'/checkin':{const account=value.id===undefined?this.requireAccount():this.store.account(text(value.id,'账号 ID'));if(!account)throw new InputError('账号不存在');const checkin=await this.checkinAccount(account,'manual');return{...this.state(),checkin}}
      case'/checkin/all':return this.checkinAll()
      case'/checkin/settings':{if(typeof value.enabled!=='boolean')throw new InputError('自动签到开关必须为布尔值');if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED');if(value.enabled)this.assertCheckinAutomationEnabled();this.store.mutate(d=>{d.autoCheckin=value.enabled as boolean});if(!value.enabled&&this.checkinAutomationForTests)for(const pending of this.checkinPending.values())pending.controller.abort();this.record('checkin.settings','success');if(value.enabled)void this.runAutoCheckin().catch(()=>{this.record('checkin.auto','error')});return this.state()}
      case'/models/save':{const models=validateModels(value.models);this.store.mutate(d=>{d.models=models});this.record('models.save','success');this.notify();return{ok:true}}
      case'/models/discover':{try{return await this.refreshModels()}catch(error){this.record('models.discover','error');throw error}}
      case'/models/test':{const id=text(value.id,'模型 ID',256),model=this.getModels().find(m=>m.id===id);if(!model)throw new InputError('请先保存该模型配置，再测试');try{const result=await this.client(this.requireAccount()).testModel(model);this.record('models.test','success');return{ok:true,...result}}catch(error){this.record('models.test','error');throw error}}
      case'/activities/clear':{this.store.mutate(d=>{d.activities=[]});return{ok:true}}
      default:throw new HttpError(404,'接口不存在。','NOT_FOUND')
    }
  }
}

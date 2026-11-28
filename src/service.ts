import { DockStore } from './store.js'
import { BrowserLoginManager, AuthError, type BrowserLoginOptions } from './auth.js'
import { DoubaoClient } from './doubao/client.js'
import { InputError, object, text, validateModels } from './validation.js'
import type { Account, Health, ModelConfig, QuotaSummary } from './types.js'
export const VERSION='0.1.0'
export const ROUTE_PREFIX='/plugins/dsh-doubao-dock'
export class HttpError extends Error {constructor(readonly status:number,message:string,readonly code='REQUEST_FAILED'){super(message)}}
export function publicError(error:unknown):{status:number;error:string;code:string}{
  if(error instanceof InputError||error instanceof HttpError||error instanceof AuthError)return{status:error.status,error:error.message,code:error.code}
  const e=error as {status?:number;code?:string|number;name?:string}
  if(e?.status===401||['SESSION_EXPIRED','NOT_LOGGED_IN','UNAUTHORIZED','AUTH_EXPIRED'].includes(String(e?.code)))return{status:401,error:'豆包登录已失效，请重新登录。',code:'SESSION_EXPIRED'}
  if(['RISK_CONTROL','RISK_CHALLENGE','710022004'].includes(String(e?.code)))return{status:429,error:'豆包要求验证或暂时限制了请求。请回到登录窗口手动完成验证后重试。',code:'RISK_CONTROL'}
  if(e?.status===429||['RATE_LIMITED','QUOTA_EXHAUSTED','QUOTA_EXCEEDED'].includes(String(e?.code)))return{status:429,error:'豆包工作额度不足或请求受限，请查看客户端额度后重试。',code:'RATE_LIMITED'}
  if(e?.code==='IDENTITY_INCOMPLETE')return{status:400,error:'会话缺少同次登录的请求身份。请重新登录，并在打开的豆包窗口切到工作模式完成身份采集。',code:'IDENTITY_INCOMPLETE'}
  if(e?.name==='AbortError'||e?.name==='TimeoutError'||e?.code==='TIMEOUT')return{status:504,error:'请求已取消或超时，请检查网络后重试。',code:'TIMEOUT'}
  return{status:502,error:'豆包工作服务请求失败。请检查登录状态、网络和账号权限；私有接口发生变化时可能需要更新插件。',code:'UPSTREAM_ERROR'}
}
export interface ServiceOptions {
  store?:DockStore
  onModelsUpdated?:()=>void
  createClient?:(account:Account)=>DoubaoClient
  createLogin?:(options:BrowserLoginOptions)=>BrowserLoginManager
  preview?:boolean
}
export class DockService {
  readonly store:DockStore
  readonly login:BrowserLoginManager
  private disposed=false
  private pendingLabel:string|undefined
  private sessionSource:Account['source']='browser'
  constructor(private readonly options:ServiceOptions={}){
    this.store=options.store??new DockStore()
    const authOptions:BrowserLoginOptions={directory:this.store.directory,onSession:(secret,identity)=>{
      if(this.disposed)throw new HttpError(409,'插件已停用，请重新启用后登录。','DISPOSED')
      this.store.saveSession(secret,identity,this.pendingLabel,this.sessionSource)
      this.record('account.login','success');this.notify()
      void this.refreshModels().catch(()=>{this.record('models.discover','error')})
    }}
    this.login=options.createLogin?.(authOptions)??new BrowserLoginManager(authOptions)
  }
  getAccount=():Account|undefined=>this.store.account()
  getModels=():ModelConfig[]=>this.store.snapshot().models
  private client(account:Account):DoubaoClient{return this.options.createClient?.(account)??new DoubaoClient({session:account.session})}
  private requireAccount():Account{const account=this.getAccount();if(!account)throw new HttpError(400,'请先登录豆包工作账号。','NO_ACCOUNT');return account}
  private record(action:string,status:'success'|'error'){try{this.store.activity(action,status)}catch{/* Never replace a completed operation with a logging failure. */}}
  private assertLoginIdle(){if(['starting','waiting'].includes(this.login.status().state))throw new HttpError(409,'请先完成或取消当前登录。','LOGIN_BUSY')}
  private notify(){if(this.disposed)return;try{this.options.onModelsUpdated?.()}catch{/* The persisted catalog remains authoritative. */}}
  state(){const s=this.store.snapshot();return{ok:true,version:VERSION,provider:'doubao',accounts:this.store.publicAccounts(),activeAccountId:s.activeAccountId,models:s.models,activities:s.activities,configDir:this.store.directory,login:this.login.status(),...(this.options.preview?{preview:true}:{})}}
  diagnostics(){const s=this.store.snapshot();return{ok:true,report:{plugin:'dsh-doubao-dock',version:VERSION,provider:'doubao',connection:'doubao-work-session',runtime:process.version,platform:process.platform,accountCount:s.accounts.length,credentialSource:this.getAccount()?'local-session':'none',modelCount:s.models.length,enabledModelCount:s.models.filter(m=>m.enabled).length,catalogSource:[...new Set(s.models.map(m=>m.source))],loginState:this.login.status().state,storage:'local-owner-only-file-not-encrypted',toolExecution:'harness-declared-tools-only',preview:Boolean(this.options.preview)}}}
  async dispose(){this.disposed=true;await this.login.cancel()}
  private async refreshModels(){
    const account=this.requireAccount(),rows=await this.client(account).listModels()
    const current=this.getAccount();if(this.disposed||current?.id!==account.id||current.session.cookie!==account.session.cookie||current.session.capturedAt!==account.session.capturedAt)throw new HttpError(409,'账号已切换或会话已更新，请重新刷新当前账号的模型。','ACCOUNT_CHANGED')
    const previous=this.getModels(),hadModels=previous.length>0
    const models=rows.map(row=>{const old=previous.find(m=>m.modelItemKey===row.modelItemKey);return{...row,enabled:old?.enabled??(!hadModels&&row.mode==='work'),contextWindow:old?.contextWindow??row.contextWindow,maxTokens:old?.maxTokens??row.maxTokens,images:false,tools:old?.tools??row.tools,thinking:old?.thinking??row.thinking}})
    const validated=validateModels(models)
    if(!validated.length)throw new HttpError(502,'豆包未返回可用的工作模型目录，请稍后重试或手动添加已确认的工作模型 Key。','EMPTY_CATALOG')
    this.store.mutate(d=>{d.models=validated});this.record('models.discover','success');this.notify()
    return{ok:true,count:validated.length,added:validated.filter(m=>!previous.some(p=>p.id===m.id)).length}
  }
  private async quota(account:Account):Promise<QuotaSummary>{const quota=await this.client(account).getQuota();if(this.disposed)throw new HttpError(409,'插件已停用。','DISPOSED');this.store.mutate(d=>{if(d.accounts.some(a=>a.id===account.id))d.quota[account.id]=quota});return quota}
  private async currentQuota(force=false){const account=this.requireAccount(),cached=this.store.snapshot().quota[account.id];const fresh=cached&&Date.now()-Date.parse(cached.updatedAt)<30000;const quota=!force&&fresh?cached:await this.quota(account);if(this.getAccount()?.id!==account.id)throw new HttpError(409,'账号已切换，请刷新当前账号额度。','ACCOUNT_CHANGED');return{ok:true,accountId:account.id,quota}}
  private async checkAccount(account:Account):Promise<Health>{
    const started=Date.now();let health:Health
    try{const identity=await this.client(account).getIdentity();health={state:'available',checkedAt:new Date().toISOString(),latencyMs:Date.now()-started,message:'登录验证成功（只读检查）'};this.store.mutate(d=>{const row=d.accounts.find(a=>a.id===account.id);if(row)row.identity=identity});try{await this.quota(account)}catch{/* Quota is independently optional. */}}
    catch(error){const safe=publicError(error);health={state:safe.code==='SESSION_EXPIRED'?'credentials':safe.status===429?'rate_limited':safe.code==='TIMEOUT'?'network':'error',checkedAt:new Date().toISOString(),message:safe.error}}
    this.store.mutate(d=>{if(d.accounts.some(a=>a.id===account.id))d.health[account.id]=health});this.record('connection.check',health.state==='available'?'success':'error');return health
  }
  async dispatch(method:string,path:string,body:unknown={}):Promise<Record<string,unknown>>{
    if(method==='GET'&&path==='/state')return this.state()
    if(method==='GET'&&path==='/diagnostics')return this.diagnostics()
    if(method==='GET'&&path==='/login/status')return{ok:true,...this.login.status(),login:this.login.status()}
    if(method==='GET'&&path==='/quota')return this.currentQuota()
    if(method!=='POST')throw new HttpError(405,'请求方法不受支持。','METHOD_NOT_ALLOWED')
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
      case'/accounts/save':{this.store.rename(text(value.id,'账号 ID'),value.label);this.record('account.rename','success');return{ok:true}}
      case'/accounts/activate':{const id=text(value.id,'账号 ID');if(!this.store.account(id))throw new InputError('账号不存在');this.store.mutate(d=>{d.activeAccountId=id});this.record('account.activate','success');this.notify();return{ok:true}}
      case'/accounts/remove':{const id=text(value.id,'账号 ID');if(!this.store.account(id))throw new InputError('账号不存在');this.store.mutate(d=>{d.accounts=d.accounts.filter(a=>a.id!==id);delete d.health[id];delete d.quota[id];if(d.activeAccountId===id)d.activeAccountId=d.accounts[0]?.id??null});this.record('account.remove','success');this.notify();return{ok:true}}
      case'/accounts/check':{if(value.id!==undefined){const id=text(value.id,'账号 ID'),a=this.store.account(id);if(!a)throw new InputError('账号不存在');return{ok:true,id,health:await this.checkAccount(a)}}const accounts=this.store.snapshot().accounts;if(!accounts.length)throw new InputError('请先登录豆包账号');const checks=[];for(const a of accounts)checks.push({id:a.id,health:await this.checkAccount(a)});return{ok:true,checks}}
      case'/quota/refresh':{try{const result=await this.currentQuota(true);this.record('quota.refresh','success');return result}catch(error){this.record('quota.refresh','error');throw error}}
      case'/models/save':{const models=validateModels(value.models);this.store.mutate(d=>{d.models=models});this.record('models.save','success');this.notify();return{ok:true}}
      case'/models/discover':{try{return await this.refreshModels()}catch(error){this.record('models.discover','error');throw error}}
      case'/models/test':{const id=text(value.id,'模型 ID',256),model=this.getModels().find(m=>m.id===id);if(!model)throw new InputError('请先保存该模型配置，再测试');try{const result=await this.client(this.requireAccount()).testModel(model);this.record('models.test','success');return{ok:true,...result}}catch(error){this.record('models.test','error');throw error}}
      case'/activities/clear':{this.store.mutate(d=>{d.activities=[]});return{ok:true}}
      default:throw new HttpError(404,'接口不存在。','NOT_FOUND')
    }
  }
}

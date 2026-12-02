import { existsSync,mkdirSync,readFileSync,renameSync,writeFileSync,chmodSync,rmSync,statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DockState, Account, PublicAccount, DoubaoSessionSecret, SessionIdentity, CheckinStatus, VerifiedAccountImport } from './types.js'
import { text,validateSession,validateModels,object,InputError } from './validation.js'
export function configDirectory(env:NodeJS.ProcessEnv=process.env):string{return env.DOUBAO_DOCK_HOME||join(env.APPDATA||env.XDG_CONFIG_HOME||join(homedir(),'.config'),'dsh-doubao-dock')}
function empty():DockState{return{version:2,accounts:[],activeAccountId:null,autoSwitch:false,accountPoolIds:[],models:[],activities:[],health:{},quota:{},autoCheckin:false,checkins:{}}}
export class DockStore {
  private data:DockState
  readonly file:string
  constructor(readonly directory=configDirectory()){
    this.file=join(directory,'state.json');this.data=empty()
    if(existsSync(this.file)){
      try{
        if(statSync(this.file).size>4_000_000)throw Error()
        const raw=object(JSON.parse(readFileSync(this.file,'utf8')))
        if(raw.version!==2||!Array.isArray(raw.accounts)||raw.accounts.length>50)throw Error()
        const accounts:Account[]=raw.accounts.map(row=>{const a=object(row);if(!['browser','manual','local'].includes(String(a.source)))throw Error();return{id:text(a.id,'账号ID'),label:text(a.label,'账号名称',80),session:validateSession(a.session),source:a.source as Account['source'],createdAt:text(a.createdAt,'创建时间'),identity:readIdentity(a.identity)}})
        if(new Set(accounts.map(a=>a.id)).size!==accounts.length)throw Error()
        this.data={...empty(),accounts,models:validateModels(raw.models),activeAccountId:accounts.some(a=>a.id===raw.activeAccountId)?raw.activeAccountId as string:accounts[0]?.id??null}
        this.data.accountPoolIds=Array.isArray(raw.accountPoolIds)?[...new Set(raw.accountPoolIds.filter((id):id is string=>typeof id==='string'&&accounts.some(account=>account.id===id)))]:[]
        this.data.autoSwitch=raw.autoSwitch===true&&this.data.accountPoolIds.length>0
        this.data.autoCheckin=raw.autoCheckin===true
        if(raw.checkins&&typeof raw.checkins==='object'&&!Array.isArray(raw.checkins))for(const account of accounts){const status=readCheckin((raw.checkins as Record<string,unknown>)[account.id]);if(status)this.data.checkins[account.id]=status}
        if(Array.isArray(raw.activities))this.data.activities=raw.activities.slice(0,200).flatMap(row=>{try{const a=object(row);if(!/^(account|models|connection|login|quota|system|checkin)\.[a-z]+$/.test(String(a.action))||!['success','error'].includes(String(a.status)))return[];return[{id:text(a.id,'ID'),time:text(a.time,'时间'),action:String(a.action),status:a.status as 'success'|'error'}]}catch{return[]}})
      }catch{throw new Error('豆包驿站配置无法读取。为保护原数据，已停止加载；请备份并检查 state.json 后重试。')}
    }
  }
  snapshot():DockState{return structuredClone(this.data)}
  mutate<T>(update:(draft:DockState)=>T):T{
    const draft=this.snapshot(),result=update(draft)
    const serialized=JSON.stringify(draft,null,2)+'\n'
    if(Buffer.byteLength(serialized,'utf8')>4_000_000)throw new InputError('本机账号配置超过 4 MB 上限，请减少账号或请求身份参数后重试')
    mkdirSync(this.directory,{recursive:true,mode:0o700});chmodSync(this.directory,0o700)
    const tmp=join(this.directory,`.state-${randomUUID()}.tmp`)
    try{writeFileSync(tmp,serialized,{mode:0o600,flag:'wx'});chmodSync(tmp,0o600);renameSync(tmp,this.file);this.data=draft;return result}finally{try{rmSync(tmp,{force:true})}catch{/* A cleanup failure cannot turn a committed atomic replacement into a failed write. */}}
  }
  publicAccounts():PublicAccount[]{return this.data.accounts.map(({session:_session,...account})=>({...account,sessionHint:'已保存',health:this.data.health[account.id],quota:this.data.quota[account.id],checkin:this.data.checkins[account.id]}))}
  account(id?:string):Account|undefined{const account=this.data.accounts.find(a=>a.id===(id??this.data.activeAccountId));return account?structuredClone(account):undefined}
  saveSession(session:DoubaoSessionSecret,identity:SessionIdentity,label:string|undefined,source:Account['source']):{id:string;updated:boolean}{
    const secret=validateSession(session),safeIdentity=readIdentity(identity)
    const existing=safeIdentity?.userId?this.data.accounts.find(a=>a.identity?.userId===safeIdentity.userId):undefined
    const id=existing?.id??randomUUID(),accountLabel=text(label||existing?.label||safeIdentity?.nickname?.slice(0,80)||'豆包工作账号','账号名称',80)
    this.mutate(d=>{if(!existing&&d.accounts.length>=50)throw new InputError('最多保存 50 个账号');const a:Account={id,label:accountLabel,session:secret,identity:safeIdentity,source,createdAt:existing?.createdAt??new Date().toISOString()};if(existing)d.accounts[d.accounts.findIndex(x=>x.id===id)]=a;else d.accounts.push(a);if(!existing)d.activeAccountId=id;delete d.health[id];delete d.quota[id];if(!['success','already'].includes(d.checkins[id]?.status))delete d.checkins[id]})
    return{id,updated:Boolean(existing)}
  }
  importAccounts(entries:readonly VerifiedAccountImport[]):{added:number;updated:number;changedSessionIds:string[]}{
    const unique=new Map<string,VerifiedAccountImport>()
    for(const entry of entries){
      const identity=readIdentity(entry.identity),userId=text(identity?.userId,'已验证用户ID',200)
      unique.set(userId,{label:text(entry.label,'账号名称',80),session:validateSession(entry.session),identity:{...identity,userId}})
    }
    if(!unique.size)return{added:0,updated:0,changedSessionIds:[]}
    return this.mutate(d=>{
      const added=[...unique.keys()].filter(userId=>!d.accounts.some(account=>account.identity?.userId===userId)).length
      if(d.accounts.length+added>50)throw new InputError('导入后将超过最多 50 个账号的上限，请先移除部分账号')
      const active=d.activeAccountId,hadAccounts=d.accounts.length>0,changedSessionIds:string[]=[]
      for(const entry of unique.values()){
        const existing=d.accounts.find(account=>account.identity?.userId===entry.identity.userId)
        const id=existing?.id??randomUUID()
        if(existing&&JSON.stringify(existing.session)!==JSON.stringify(entry.session))changedSessionIds.push(id)
        const account:Account={id,label:entry.label,session:entry.session,identity:entry.identity,source:'manual',createdAt:existing?.createdAt??new Date().toISOString()}
        if(existing)d.accounts[d.accounts.findIndex(row=>row.id===id)]=account;else d.accounts.push(account)
        delete d.health[id];delete d.quota[id]
        if(!['success','already'].includes(d.checkins[id]?.status))delete d.checkins[id]
      }
      d.activeAccountId=hadAccounts?active:d.accounts[0]?.id??null
      return{added,updated:unique.size-added,changedSessionIds}
    })
  }
  rename(id:string,label:unknown):void{const value=text(label,'账号名称',80);this.mutate(d=>{const a=d.accounts.find(a=>a.id===id);if(!a)throw new InputError('账号不存在');a.label=value})}
  activity(action:string,status:'success'|'error'):void{this.mutate(d=>{d.activities.unshift({id:randomUUID(),time:new Date().toISOString(),action,status});d.activities.length=Math.min(d.activities.length,200)})}
}
function readCheckin(value:unknown):CheckinStatus|undefined{
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined
  const row=value as Record<string,unknown>
  if(typeof row.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(row.date)||!Number.isFinite(Date.parse(row.date))||new Date(row.date).toISOString().slice(0,10)!==row.date)return undefined
  if(typeof row.checkedAt!=='string'||!Number.isFinite(Date.parse(row.checkedAt))||!['success','already','unavailable','error'].includes(String(row.status)))return undefined
  return{date:row.date,checkedAt:new Date(row.checkedAt).toISOString(),status:row.status as CheckinStatus['status'],
    ...(typeof row.message==='string'&&row.message.length<=500?{message:row.message}:{}),
    ...(typeof row.reward==='number'&&Number.isFinite(row.reward)&&row.reward>=0?{reward:row.reward}:{}),
    ...(Number.isSafeInteger(row.attempts)&&Number(row.attempts)>=1?{attempts:Number(row.attempts)}:{}),
    ...(typeof row.code==='string'&&/^[A-Z_0-9]{1,80}$/.test(row.code)?{code:row.code}:{})}
}
function readIdentity(value:unknown):SessionIdentity|undefined{
  if(value===undefined)return undefined
  const raw=object(value),result:SessionIdentity={}
  if(typeof raw.userId==='string')result.userId=text(raw.userId,'用户ID',200)
  if(typeof raw.nickname==='string'&&raw.nickname.trim())result.nickname=text(raw.nickname,'昵称',100)
  if(typeof raw.avatarUrl==='string'&&raw.avatarUrl.startsWith('https://'))result.avatarUrl=text(raw.avatarUrl,'头像地址',2048)
  return result
}

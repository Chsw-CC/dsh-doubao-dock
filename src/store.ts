import { existsSync,mkdirSync,readFileSync,renameSync,writeFileSync,chmodSync,rmSync,statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DockState, Account, PublicAccount, DoubaoSessionSecret, SessionIdentity } from './types.js'
import { text,validateSession,validateModels,object,InputError } from './validation.js'
export function configDirectory(env:NodeJS.ProcessEnv=process.env):string{return env.DOUBAO_DOCK_HOME||join(env.APPDATA||env.XDG_CONFIG_HOME||join(homedir(),'.config'),'dsh-doubao-dock')}
function empty():DockState{return{version:2,accounts:[],activeAccountId:null,models:[],activities:[],health:{},quota:{}}}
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
        const accounts:Account[]=raw.accounts.map(row=>{const a=object(row);if(!['browser','manual'].includes(String(a.source)))throw Error();return{id:text(a.id,'账号ID'),label:text(a.label,'账号名称',80),session:validateSession(a.session),source:a.source as Account['source'],createdAt:text(a.createdAt,'创建时间'),identity:readIdentity(a.identity)}})
        if(new Set(accounts.map(a=>a.id)).size!==accounts.length)throw Error()
        this.data={...empty(),accounts,models:validateModels(raw.models),activeAccountId:accounts.some(a=>a.id===raw.activeAccountId)?raw.activeAccountId as string:accounts[0]?.id??null}
        if(Array.isArray(raw.activities))this.data.activities=raw.activities.slice(0,200).flatMap(row=>{try{const a=object(row);if(!/^(account|models|connection|login|quota|system)\.[a-z]+$/.test(String(a.action))||!['success','error'].includes(String(a.status)))return[];return[{id:text(a.id,'ID'),time:text(a.time,'时间'),action:String(a.action),status:a.status as 'success'|'error'}]}catch{return[]}})
      }catch{throw new Error('豆包驿站配置无法读取。为保护原数据，已停止加载；请备份并检查 state.json 后重试。')}
    }
  }
  snapshot():DockState{return structuredClone(this.data)}
  mutate<T>(update:(draft:DockState)=>T):T{
    const draft=this.snapshot(),result=update(draft)
    mkdirSync(this.directory,{recursive:true,mode:0o700});chmodSync(this.directory,0o700)
    const tmp=join(this.directory,`.state-${randomUUID()}.tmp`)
    try{writeFileSync(tmp,JSON.stringify(draft,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(tmp,this.file);chmodSync(this.file,0o600)}finally{rmSync(tmp,{force:true})}
    this.data=draft;return result
  }
  publicAccounts():PublicAccount[]{return this.data.accounts.map(({session:_session,...account})=>({...account,sessionHint:'已保存',health:this.data.health[account.id]}))}
  account(id?:string):Account|undefined{const account=this.data.accounts.find(a=>a.id===(id??this.data.activeAccountId));return account?structuredClone(account):undefined}
  saveSession(session:DoubaoSessionSecret,identity:SessionIdentity,label:string|undefined,source:Account['source']):{id:string;updated:boolean}{
    const secret=validateSession(session),safeIdentity=readIdentity(identity)
    const existing=safeIdentity?.userId?this.data.accounts.find(a=>a.identity?.userId===safeIdentity.userId):undefined
    const id=existing?.id??randomUUID(),accountLabel=text(label||existing?.label||safeIdentity?.nickname||'豆包工作账号','账号名称',80)
    this.mutate(d=>{if(!existing&&d.accounts.length>=50)throw new InputError('最多保存 50 个账号');const a:Account={id,label:accountLabel,session:secret,identity:safeIdentity,source,createdAt:existing?.createdAt??new Date().toISOString()};if(existing)d.accounts[d.accounts.findIndex(x=>x.id===id)]=a;else d.accounts.push(a);d.activeAccountId=id;delete d.health[id];delete d.quota[id]})
    return{id,updated:Boolean(existing)}
  }
  rename(id:string,label:unknown):void{const value=text(label,'账号名称',80);this.mutate(d=>{const a=d.accounts.find(a=>a.id===id);if(!a)throw new InputError('账号不存在');a.label=value})}
  activity(action:string,status:'success'|'error'):void{this.mutate(d=>{d.activities.unshift({id:randomUUID(),time:new Date().toISOString(),action,status});d.activities.length=Math.min(d.activities.length,200)})}
}
function readIdentity(value:unknown):SessionIdentity|undefined{
  if(value===undefined)return undefined
  const raw=object(value),result:SessionIdentity={}
  if(typeof raw.userId==='string')result.userId=text(raw.userId,'用户ID',200)
  if(typeof raw.nickname==='string'&&raw.nickname.trim())result.nickname=text(raw.nickname,'昵称',100)
  if(typeof raw.avatarUrl==='string'&&raw.avatarUrl.startsWith('https://'))result.avatarUrl=text(raw.avatarUrl,'头像地址',2048)
  return result
}

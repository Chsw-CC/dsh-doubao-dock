/** Opt-in request-scoped routing; automatic selection never changes the saved active account. */
import {DoubaoError} from './doubao/client.js'
import type {Account} from './types.js'
export type AccountSwitchReason='selection'|'insufficient'|'rate_limited'
export interface AccountSwitch {fromId:string|null;toId:string;reason:AccountSwitchReason;at:number}
export interface AccountPoolBinding {
  resolve():Account|undefined
  next(error:unknown):Account|undefined
  recordFailure(error:unknown):void
}
interface PoolSnapshot {accounts:Account[];activeAccountId:string|null;autoSwitch:boolean;accountPoolIds:string[]}
interface PoolOptions {snapshot:()=>PoolSnapshot;onSwitch?:(change:AccountSwitch)=>void;now?:()=>number}
function reason(error:unknown):Exclude<AccountSwitchReason,'selection'>|undefined{
 if(!(error instanceof DoubaoError))return undefined
 return error.code==='QUOTA_EXHAUSTED'?'insufficient':error.code==='ACCOUNT_RATE_LIMITED'?'rate_limited':undefined
}
export function createAccountPool(options:PoolOptions){
 const now=options.now??Date.now,blocked=new Map<string,{until:number;reason:Exclude<AccountSwitchReason,'selection'>}>()
 let lastSwitch:AccountSwitch|null=null
 return{
  get lastSwitch(){return lastSwitch?{...lastSwitch}:null},
  clear(id?:string){if(id)blocked.delete(id);else blocked.clear()},
  bind(signal?:AbortSignal):AccountPoolBinding{
   const snapshot=structuredClone(options.snapshot()),accounts=snapshot.accounts
   const active=accounts.find(a=>a.id===snapshot.activeAccountId)??accounts[0]
   const selected=accounts.filter(a=>snapshot.accountPoolIds.includes(a.id)),enabled=snapshot.autoSwitch===true,used=new Set<string>()
   let bound:Account|undefined,resolved=false
   const available=(account:Account)=>!used.has(account.id)&&(blocked.get(account.id)?.until??0)<=now()
   const remember=(error:unknown)=>{if(signal?.aborted||!enabled||!bound)return undefined;const why=reason(error);if(why)blocked.set(bound.id,{until:now()+60_000,reason:why});return why}
   const select=(account:Account,why?:AccountSwitchReason)=>{
    signal?.throwIfAborted();const fromId=bound?.id??active?.id??null
    used.add(account.id);bound=account;resolved=true
    if(why&&fromId!==account.id){lastSwitch={fromId,toId:account.id,reason:why,at:now()};try{options.onSwitch?.({...lastSwitch})}catch{/* History cannot break an already selected account. */}}
    return structuredClone(account)
   }
   return{
    resolve(){
     signal?.throwIfAborted();if(resolved)return bound?structuredClone(bound):undefined
     if(!enabled){resolved=true;return active?select(active):undefined}
     if(!selected.length)throw new DoubaoError('账号池尚未选择账号，请勾选参与账号或关闭自动切换。','ACCOUNT_POOL_EMPTY',400)
     const preferred=selected.find(a=>a.id===active?.id),first=preferred&&available(preferred)?preferred:selected.find(available)
     if(!first)throw new DoubaoError('暂时没有可用的入池账号，请检查额度或稍后重试。','ACCOUNT_POOL_UNAVAILABLE',429)
     return select(first,first.id!==active?.id?(preferred?blocked.get(preferred.id)?.reason:'selection')??'selection':undefined)
    },
    next(error:unknown){
     if(signal?.aborted||!enabled||!bound)return undefined
     const why=remember(error);if(!why)return undefined
     const next=selected.find(available);return next?select(next,why):undefined
    },
    recordFailure(error:unknown){remember(error)},
   }
  },
 }
}

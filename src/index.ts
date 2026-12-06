import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createDoubaoAdapter, type AdapterDeps } from './adapter.js'
import { DockService, ROUTE_PREFIX } from './service.js'
import { handleHttp, ROUTES } from './http.js'
import { FileConversationStore } from './conversations.js'
export const name='dsh-doubao-dock'
export const inject=['llm']
export const Config=z.object({
  enabled:z.boolean().default(true).description('启用豆包模型服务'),
  projectId:z.string().default('').description('新建豆包会话归入的项目 ID（纯数字；留空表示不归档）'),
  projectName:z.string().default('').description('项目名称（仅用于请求上下文展示）'),
})
interface HostContext {
  fiber?: {entry?: {options?: {id?:string}}}
  llm: {
    registerAdapter(providers:string[],adapter:unknown):()=>void
    registerConfigurableProviders(providers:unknown[]):()=>void
    registerModelDiscovery(namespace:string,discover:()=>Promise<unknown[]>):()=>void
  }
  effect(callback:()=>unknown,label?:string):unknown
  get(name:string):unknown
  emit(event:string,provider:string):unknown
  inject(services:string[],callback:(ctx:WebContext)=>void):unknown
}
interface WebContext {
  effect(callback:()=>unknown,label?:string):unknown
  connection:{requestRejection(req:IncomingMessage):401|403|undefined}
  webServer:{register(route:{kind:'exact';path:string;handler:(req:IncomingMessage,res:ServerResponse)=>void}):()=>void}
}
export function apply(ctx:HostContext,config:{enabled?:boolean;projectId?:string;projectName?:string}={}) {
  if(config.enabled===false)return
  const conversations=new FileConversationStore()
  const service=new DockService({onModelsUpdated:()=>{ctx.emit('llm/models-updated','doubao')},projectId:config.projectId,projectName:config.projectName})
  const adapter=createDoubaoAdapter({getAccount:service.getAccount,getModels:service.getModels,isAccountCurrent:service.isAccountCurrent,bindAccountPool:service.bindAccountPool,project:service.project,conversations,attachments:()=>ctx.get('attachments') as ReturnType<NonNullable<AdapterDeps['attachments']>>,onError:(error,account)=>{try{if(account)service.reportAccountError(account,error)}catch{/* Status persistence must not replace the original error. */}try{service.recordRequestError(error,account)}catch{/* Never replace a generation error with a logging error. */}}})
  const settingsNs=ctx.fiber?.entry?.options?.id || name
  ctx.effect(()=>ctx.llm.registerAdapter(['doubao'],adapter),'doubao: native adapter')
  ctx.effect(()=>ctx.llm.registerConfigurableProviders([{provider:'doubao',displayName:'豆包工作 · Doubao Work',settingsNs,settingsPath:[],declared:false}]),'doubao: provider directory')
  ctx.effect(()=>ctx.llm.registerModelDiscovery(settingsNs,async()=>service.getModels().map(m=>({id:m.id,name:m.name,contextWindow:m.contextWindow,maxTokens:m.maxTokens,inputModalities:m.images?['text','image']:['text']}))),'doubao: model discovery')
  ctx.effect(()=>()=>service.dispose(),'doubao: login lifecycle')
  ctx.inject(['webServer','connection'],webCtx=>{
    for(const path of ROUTES)webCtx.effect(()=>webCtx.webServer.register({kind:'exact',path:ROUTE_PREFIX+path,handler:(req,res)=>{
      const rejection=webCtx.connection.requestRejection(req)
      if(rejection!==undefined){res.statusCode=rejection;res.end();return}
      void handleHttp(service,req,res)
    }}),`doubao: ${path}`)
  })
}

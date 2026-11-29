/** Standalone development host; the shipped plugin does not depend on this server. */
import { createServer } from 'node:http'
import { readFileSync, mkdtempSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { DockStore } from '../src/store.js'
import { DockService, ROUTE_PREFIX } from '../src/service.js'
import { handleHttp } from '../src/http.js'
import type { BrowserLoginManager, BrowserLoginOptions, LoginStatus } from '../src/auth.js'
import type { DoubaoClient } from '../src/doubao/client.js'
const demo=process.argv.includes('--demo')
const directory=demo?mkdtempSync(join(tmpdir(),'doubao-dock-demo-')):resolve('.preview-data')
const store=new DockStore(directory)
if(demo){
  for(const [label,key] of [['日常开发','demo-account-development'],['备用空间','demo-account-backup']]) store.saveSession({cookie:'sessionid='+key,userAgent:'DEMO',query:{aid:'demo',device_id:'demo'},capturedAt:new Date().toISOString()},{userId:key,nickname:label},label,'browser')
  store.mutate(d=>{d.models=[
    {id:'demo-doubao-thinking',name:'豆包 2.1 Pro',modelItemKey:'5',mode:'work',source:'remote',badge:'0.65x',enabled:true,contextWindow:128000,maxTokens:8192,images:false,reasoning:true,reasoningLevels:[{id:'3',name:'低',level:3},{id:'8',name:'中',level:8},{id:'5',name:'高',level:5}],tools:true,thinking:'auto'},
    {id:'demo-doubao-fast',name:'豆包 2.1 Lite',modelItemKey:'seed-lite-7b',mode:'work',source:'remote',badge:'限时优惠 0.01x',enabled:true,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:true,thinking:'auto'},
    {id:'demo-auto',name:'自动',modelItemKey:'9',mode:'work',source:'remote',badge:'小额免费',enabled:false,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:false,thinking:'auto'},
    {id:'demo-glm-new',name:'GLM 5.4',modelItemKey:'demo-glm-new',mode:'work',source:'remote',badge:'新上线 0.80x',enabled:false,contextWindow:128000,maxTokens:4096,images:false,reasoning:false,tools:true,thinking:'auto'}
  ];for(const a of d.accounts)d.health[a.id]={state:'available',checkedAt:new Date().toISOString(),latencyMs:a.label==='日常开发'?286:412}})
  store.activity('account.save','success');store.activity('models.save','success');store.activity('connection.check','success')
}
function demoLogin(options:BrowserLoginOptions):BrowserLoginManager {
 let status:LoginStatus={state:'idle',message:'演示登录，不会打开真实浏览器'}
 let timer:ReturnType<typeof setTimeout>|undefined
 let generation=0
 const save=async()=>{const id=String(++generation);await options.onSession({cookie:'sessionid=demo-signed-in-'+id,userAgent:'DEMO',query:{aid:'demo',device_id:'demo'},capturedAt:new Date().toISOString()},{userId:'demo-login-'+id,nickname:'新登录的演示账号'});status={state:'success',message:'演示账号已连接'}}
 return {status:()=>({...status}),start:()=>{status={state:'waiting',message:'演示登录中… 不会打开真实浏览器'};timer=setTimeout(()=>{void save()},1000);return{...status}},cancel:async()=>{clearTimeout(timer);status={state:'cancelled',message:'已取消演示登录'};return{...status}},importCookie:async()=>{await save();return{...status}}} as unknown as BrowserLoginManager
}
const service=new DockService({store,preview:true,...(demo?{createLogin:demoLogin,createClient:()=>({
  testModel:async()=>({latencyMs:286}),
  listModels:async()=>store.snapshot().models,
  getIdentity:async()=>({userId:'demo',nickname:'演示账号'}),
  getQuota:async()=>{
    const available=3280
    return{planName:'演示套餐',available,expiringSoon:30.22,windows:[{name:'套餐积分',remaining:available,total:5000,unit:'积分'},{name:'活动赠送',remaining:200,total:200,unit:'积分'}],updatedAt:new Date().toISOString()}
  },
}) as unknown as DoubaoClient}:{})})
const runtime=await build({stdin:{contents:`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {createPortal} from 'react-dom';
const mounts=new Map();
const settingsStore={create:()=>({actions:{openSection(sectionId){
  if(sectionId!=='dsh-doubao-dock')return;
  document.querySelector('#dbd-tab-accounts')?.click();
  const root=document.getElementById('root');
  root.dataset.settingsJump=String(Number(root.dataset.settingsJump||0)+1);
  root.scrollIntoView({block:'start'});
}}})};
const slots={
  inject(name,fn){return fn()},
  entries(name){return name==='sidebar.settings'?[{store:settingsStore}]:[]},
  register(meta,Component){
    const target=meta.name==='settings.section'?'root':meta.name==='conversation.input.right'?'preview-composer-slot':null;
    if(!target||mounts.has(target))return()=>{};
    const mount=createRoot(document.getElementById(target));mounts.set(target,mount);
    const props={...meta.inject?.(),useProjection:()=>({next:{provider:'doubao'}})};
    mount.render(React.createElement(Component,props));
    return()=>{mount.unmount();mounts.delete(target)};
  }
};
window.__ModuleLoader__={load(def){
  const plugin=def.factory(id=>{if(id==='react')return React;if(id==='react-dom')return{createPortal};throw Error('Unknown preview module '+id)});
  plugin.apply({effect(fn){return fn()},slots,get(name){return name==='slots'?slots:undefined}});
}};
`,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser',define:{'process.env.NODE_ENV':'"development"'},logLevel:'silent'})
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>豆包驿站 · 开发预览</title><style>*{box-sizing:border-box}body{margin:0;background:#f8f9fa;color:#20262c;font:14px -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}.preview-bar{padding:10px 24px;border-bottom:1px solid #e5e7eb;background:#fff;color:#687178;display:flex;justify-content:space-between;font-size:12px}.preview-bar b{font-weight:600;color:#333}#root{max-width:1140px;margin:32px auto;padding:0 28px 36px}.preview-bar button{border:0;background:none;color:inherit;cursor:pointer}.preview-composer{max-width:1040px;margin:0 auto 40px;padding:22px 28px 28px}.preview-composer h2{margin:0 0 8px;font-size:16px}.preview-composer-note{margin:0 0 20px;color:#77817c;font-size:12px}.preview-composer-box{border:1px solid #e0e3e7;border-radius:24px;background:#fff;min-height:180px;padding:22px 18px 14px;display:flex;flex-direction:column;box-shadow:0 8px 28px #00000005}.preview-composer-placeholder{color:#a2a8b0;font-size:16px;flex:1;min-height:100px}.preview-composer-controls{display:flex;justify-content:flex-end;align-items:center;gap:12px;flex-wrap:wrap}.preview-model{color:#77817c;font-size:12px;white-space:nowrap}.dark .preview-composer-box{background:#1c2024;border-color:#353a3f}.dark body{background:#15181b;color:#e8edf0}.dark .preview-bar{background:#1c2024;border-color:#353a3f}.dark .preview-bar b{color:#e8edf0}@media(max-width:600px){#root{margin:16px auto;padding:0 14px}.preview-bar{padding:10px 14px;gap:12px}.preview-composer{padding:18px 14px}.preview-composer-controls{gap:8px}.preview-model{font-size:11px}}</style></head><body><div class="preview-bar"><span><b>DEEPSEEK HARNESS</b>　/　插件开发预览　${demo?'· 演示数据，不会调用真实模型':'· 本地独立数据，测试模型可能消耗豆包工作额度'}</span><button id="theme" type="button">切换主题 ◐</button></div><main id="root"></main><section class="preview-composer" aria-label="输入框插件预览"><h2>输入框插件预览</h2><p class="preview-composer-note">同一份 conversation.input.right 插槽组件 · ${demo?'演示数据，不会发送真实消息':'本机开发数据，仅用于查看账号入口'}</p><div class="preview-composer-box"><div class="preview-composer-placeholder">发送消息或创建任务…</div><div class="preview-composer-controls"><div id="preview-composer-slot"></div><span class="preview-model">豆包工作 · 输入框示意</span></div></div></section><script src="/runtime.js"></script><script src="/client.js"></script><script>document.getElementById('theme').onclick=()=>{const dark=document.documentElement.classList.toggle('dark');document.documentElement.dataset.theme=dark?'dark':'light';document.documentElement.style.colorScheme=dark?'dark':'light'};</script></body></html>`
const server=createServer((req,res)=>{
  const path=new URL(req.url || '/', 'http://localhost').pathname
  if(path.startsWith(ROUTE_PREFIX+'/')){void handleHttp(service,req,res);return}
  if(req.method!=='GET'){res.writeHead(405).end();return}
  if(path==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(html)}
  else if(path==='/runtime.js'){res.setHeader('content-type','text/javascript');res.end(runtime.outputFiles[0].text)}
  else if(path==='/client.js'){res.setHeader('content-type','text/javascript');res.end(readFileSync(resolve('client.js')))}
  else{res.writeHead(404).end()}
})
const port=Number(process.env.PORT || 4173)
server.listen(port,'127.0.0.1',()=>{const address=server.address();const actualPort=address&&typeof address==='object'?address.port:port;console.log(`Doubao Dock preview: http://127.0.0.1:${actualPort}${demo?' (DEMO — no upstream calls)':''}`)})

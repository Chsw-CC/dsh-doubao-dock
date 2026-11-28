import type { ModelConfig, DoubaoSessionSecret } from './types.js'
export class InputError extends Error { readonly status = 400; readonly code = 'INVALID_INPUT' }
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('请求必须是 JSON 对象')
  return value as Record<string, unknown>
}
export function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f]/.test(value)) throw new InputError(`${name}不能为空，且不能包含控制字符或超过 ${max} 个字符`)
  return value.trim()
}
export function validateSession(value: unknown): DoubaoSessionSecret {
  const raw=object(value)
  const cookie=text(raw.cookie,'Cookie',32768)
  if (!/(?:^|;\s*)(?:sessionid|sessionid_ss|sid_guard|sid_tt)=/.test(cookie)) throw new InputError('会话中未找到豆包登录 Cookie，请重新登录')
  const userAgent=text(raw.userAgent,'User-Agent',1024)
  const result:DoubaoSessionSecret={cookie,userAgent,capturedAt:text(raw.capturedAt || new Date().toISOString(),'会话时间')}
  if(raw.referer!==undefined){const referer=text(raw.referer,'Referer',2048);if(!referer.startsWith('https://www.doubao.com/'))throw new InputError('Referer 必须来自 www.doubao.com');result.referer=referer}
  if(raw.secChUa!==undefined)result.secChUa=text(raw.secChUa,'sec-ch-ua',1024)
  if(raw.query!==undefined){const query=object(raw.query);if(Object.keys(query).length>80)throw new InputError('请求身份参数过多');result.query={};for(const [key,value] of Object.entries(query)){if(!/^[\w-]{1,80}$/.test(key))throw new InputError('请求参数名称无效');result.query[key]=text(value,'请求身份参数',2048)}}
  return result
}
function integer(value: unknown, name: string, min: number, max: number): number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw new InputError(`${name}必须为 ${min}–${max} 之间的整数`)
  return value
}
export function validateModels(value: unknown): ModelConfig[] {
  if(!Array.isArray(value)||value.length>200)throw new InputError('模型列表最多包含 200 个模型')
  const ids=new Set<string>()
  return value.map(raw=>{
    const item=object(raw),id=text(item.id,'模型 ID',256),modelItemKey=text(item.modelItemKey,'工作模型 Key',256)
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id)||!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(modelItemKey))throw new InputError('模型 ID 和 Key 只能包含字母、数字及 . _ : / -')
    if(ids.has(id))throw new InputError('模型 ID 不能重复');ids.add(id)
    const contextWindow=integer(item.contextWindow,'上下文长度',81920,128000),maxTokens=integer(item.maxTokens,'输出上限',1,8192)
    if(maxTokens>=contextWindow)throw new InputError('输出上限必须小于上下文长度')
    for(const key of ['enabled','images','reasoning','tools'])if(typeof item[key]!=='boolean')throw new InputError(`${key} 必须为布尔值`)
    if(!['auto','enabled','disabled'].includes(item.thinking as string))throw new InputError('思考模式无效')
    if(item.mode!=='work'||!['remote','fallback','manual'].includes(item.source as string))throw new InputError('工作模型来源无效')
    if(item.images)throw new InputError('当前工作适配器暂不支持图片输入，请关闭该选项')
    const result:ModelConfig={id,name:text(item.name,'模型名称',100),modelItemKey,mode:'work',source:item.source as ModelConfig['source'],enabled:item.enabled as boolean,contextWindow,maxTokens,images:false,reasoning:item.reasoning as boolean,tools:item.tools as boolean,thinking:item.thinking as ModelConfig['thinking']}
    if(typeof item.badge==='string'&&item.badge.trim())result.badge=text(item.badge,'模型角标',100)
    if(Array.isArray(item.reasoningLevels)){if(item.reasoningLevels.length>20)throw new InputError('推理档位过多');result.reasoningLevels=item.reasoningLevels.map(raw=>{const level=object(raw);return{id:text(level.id,'推理档位ID',20),name:text(level.name,'推理档位名称',40),level:integer(level.level,'推理档位',0,100)}})}
    return result
  })
}

import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {chromium} from '@playwright/test'
const root=fileURLToPath(new URL('..',import.meta.url))
const server=spawn(process.execPath,['--import','tsx','scripts/preview.ts','--demo'],{cwd:root,env:{...process.env,PORT:'0'},stdio:['ignore','pipe','pipe']})
let browser,page
const checks=[]
try{
 const url=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Preview startup timed out')),20000)
  let output=''
  server.stdout.on('data',chunk=>{output+=chunk;const match=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(match){clearTimeout(timer);resolve(match[0])}})
  server.once('exit',code=>{clearTimeout(timer);reject(Error('Preview exited '+code))})
  server.stderr.on('data',chunk=>{output+=chunk})
 })
 browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),headless:true})
 const context=await browser.newContext({viewport:{width:1280,height:1080},permissions:['clipboard-read','clipboard-write']})
 page=await context.newPage();page.setDefaultTimeout(8000);const errors=[]
 page.on('pageerror',error=>errors.push(error.message))
 page.on('dialog',dialog=>dialog.accept())
 await page.goto(url)
 await page.getByRole('heading',{name:'工作账号',exact:true}).waitFor()
 await page.getByText(/3,280/).first().waitFor()
 assert.equal(await page.locator('.dbd-account').count(),2)
 checks.push('accounts and real-route quota render')
 if(process.argv.includes('--screenshots')){mkdirSync(join(root,'docs/assets'),{recursive:true});await page.screenshot({path:join(root,'docs/assets/accounts-demo.png'),fullPage:true})}
 await page.getByRole('button',{name:'切换',exact:true}).click()
 await page.getByRole('status').filter({hasText:'账号已切换'}).waitFor()
 assert.equal(await page.locator('.dbd-account[data-active=true] .dbd-account-name').textContent(),'日常开发')
 checks.push('account switch uses server-confirmed state')
 await page.getByRole('tab',{name:/^模型/}).click()
 await page.getByRole('button',{name:'手动添加',exact:true}).click()
 await page.getByLabel('工作模型 Key（modelItemKey）',{exact:false}).fill('smoke-test-model')
 await page.getByLabel('显示名称（选填）',{exact:true}).fill('交互验证模型')
 await page.getByRole('button',{name:'添加到草稿',exact:true}).click()
 await page.getByRole('tab',{name:/^账号/}).click();await page.getByRole('tab',{name:/^模型/}).click()
 assert.equal(await page.locator('.dbd-model').count(),4)
 await page.getByRole('button',{name:'保存模型配置',exact:true}).click()
 await page.getByRole('status').filter({hasText:'模型配置已保存'}).waitFor()
 await page.getByRole('searchbox').count().then(async n=>{if(n)await page.getByRole('searchbox').fill('交互验证模型');else await page.getByLabel('搜索模型名称或 Key').fill('交互验证模型')})
 assert.equal(await page.locator('.dbd-model').count(),1)
 await page.getByRole('button',{name:'测试',exact:true}).click()
 await page.getByRole('status').filter({hasText:'模型测试通过'}).waitFor()
 checks.push('model draft survives tabs, saves, searches and tests through backend')
 await page.getByLabel('搜索模型名称或 Key').fill('')
 if(process.argv.includes('--screenshots'))await page.screenshot({path:join(root,'docs/assets/models-demo.png'),fullPage:true})
 await page.getByRole('tab',{name:'活动记录',exact:true}).click()
 assert.ok(await page.locator('.dbd-record').count()>0)
 await page.getByRole('tab',{name:'诊断',exact:true}).click()
 await page.getByRole('button',{name:'复制脱敏诊断',exact:true}).click()
 const report=await page.getByLabel('脱敏诊断信息',{exact:true}).innerText()
 assert.ok(report.includes('doubao-work-session'));assert.ok(!report.includes('sessionid='));assert.ok(!report.includes('demo-account'))
 checks.push('activity and redacted diagnostic copy')
 await page.getByRole('tab',{name:/^账号/}).click()
 await page.getByRole('button',{name:'登录豆包账号',exact:true}).click()
 await page.locator('.dbd-account').filter({hasText:'新登录的演示账号'}).waitFor({timeout:10000})
 assert.equal(await page.locator('.dbd-account').count(),3)
 checks.push('browser sign-in polling commits account without real browser/network side effects')
 await page.getByRole('button',{name:'登录豆包账号',exact:true}).click()
 await page.getByRole('button',{name:'取消登录',exact:true}).click()
 await page.getByRole('button',{name:'取消登录',exact:true}).waitFor({state:'hidden'})
 checks.push('pending login can be cancelled')
 await page.getByRole('button',{name:'高级：导入会话',exact:true}).click()
 await page.getByRole('dialog').waitFor();await page.keyboard.press('Escape');assert.equal(await page.getByRole('dialog').count(),0)
 await page.getByRole('button',{name:'切换主题 ◐',exact:true}).click()
 const dark=await page.locator('.dbd').evaluate(el=>getComputedStyle(el).getPropertyValue('--dbd-bg').trim())
 assert.ok(dark)
 if(process.argv.includes('--screenshots'))await page.screenshot({path:join(root,'docs/assets/dark-demo.png'),fullPage:true})
 await page.setViewportSize({width:390,height:844})
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth)
 assert.equal(overflow,false,'mobile page must not overflow horizontally')
 if(process.argv.includes('--screenshots'))await page.screenshot({path:join(root,'docs/assets/mobile-demo.png'),fullPage:true})
 checks.push('modal escape, dark theme and mobile layout')
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({ok:true,checks,pageErrors:errors},null,2))
}catch(error){
 if(page){await page.screenshot({path:'/tmp/doubao-ui-failed.png',fullPage:true}).catch(()=>{});console.error(JSON.stringify({checks,text:(await page.locator('body').innerText().catch(()=>'' )).slice(0,4500)}))}
 throw error
}finally{
 await browser?.close()
 server.kill('SIGTERM')
}

// Touch HUD regression: bounds, occlusion and real pointer interactions.
// Usage: node tools/check-mobile.mjs [--dist]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const site=fileURLToPath(new URL('../',import.meta.url));
const root=resolve(site,process.argv.includes('--dist')?'dist':'.');
const output=resolve(site,'tools/.check/mobile-ui');mkdirSync(output,{recursive:true});
const types={'.js':'text/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.jpg':'image/jpeg','.webp':'image/webp'};
const server=createServer((req,res)=>{
  let file=resolve(root,'.'+new URL(req.url,'http://localhost').pathname);
  if(file!==root&&!file.startsWith(root+sep)){res.writeHead(403);return res.end();}
  if(existsSync(file)&&statSync(file).isDirectory())file=resolve(file,'index.html');
  if(!existsSync(file)){res.writeHead(404);return res.end();}
  res.setHeader('Content-Type',types[extname(file)]||'application/octet-stream');
  res.setHeader('Cache-Control','no-cache');res.end(readFileSync(file));
});
let browser;
try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  browser=await chromium.launch({channel:'chrome',args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist']});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(15000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.routeWebSocket('**/api/campus/ws',socket=>socket.onMessage(raw=>{
    const message=JSON.parse(raw);
    if(message.type==='join')socket.send(JSON.stringify({type:'welcome',protocol:1,self:{id:'mobile-self',nickname:'访客测试',position:{x:-235.25,y:0,z:412},heading:0,seq:0,updated_at:1},players:[],capacity:1024}));
    if(message.type==='chat')socket.send(JSON.stringify({type:'chat',message_id:String(Date.now()),player_id:'mobile-self',nickname:'访客测试',text:message.text,at:Date.now()}));
  }));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(()=>window.__home&&document.querySelector('#campus-ui.ready')&&document.querySelector('.campus-chat').dataset.mode==='online',null,{timeout:60000});
  const selectors=['.campus-header','.campus-toolbar','.campus-chat','.campus-room-announcement','.campus-mode','.campus-welcome','#corner','#minimap','#prompt','#flightPad .dpad','#flightPad .lift'];
  async function checkLayout(label){
    const failures=await page.evaluate(selectors=>{
      const failures=[],boxes=[];
      for(const selector of selectors){
        const element=document.querySelector(selector);if(!element?.checkVisibility())continue;
        const r=element.getBoundingClientRect();
        if(r.width===0||r.height===0)continue;
        boxes.push({selector,r,element});
        if(r.left<0||r.top<0||r.right>innerWidth+.5||r.bottom>innerHeight+.5)failures.push(`Offscreen: ${selector}`);
      }
      for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){
        const a=boxes[i],b=boxes[j];
        if(a.element.contains(b.element)||b.element.contains(a.element))continue;
        if(a.r.left<b.r.right&&a.r.right>b.r.left&&a.r.top<b.r.bottom&&a.r.bottom>b.r.top)failures.push(`Overlap: ${a.selector} / ${b.selector}`);
      }
      for(const element of document.querySelectorAll('#corner button,#flightPad button,.campus-toolbar button,.campus-site-links a,.campus-chat-toggle')){
        if(!element.checkVisibility())continue;
        const r=element.getBoundingClientRect(),top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if(r.height<40||r.width<36)failures.push(`Small target: ${element.id||element.textContent.trim()}`);
        if(top!==element&&!element.contains(top))failures.push(`Blocked target: ${element.id||element.textContent.trim()}`);
      }
      return failures;
    },selectors);
    assert.deepEqual(failures,[],label);
  }
  await page.setViewportSize({width:568,height:320});
  await checkLayout('Landscape join announcement');
  const views=process.argv.includes('--keyboard-only')?[]:[[390,844],[320,568],[360,640],[430,932],[768,1024],[568,320],[667,375],[844,390],[1024,768]];
  for(const [width,height] of views){
    await page.setViewportSize({width,height});
    await page.evaluate(()=>{__home.teleport(-235.25,412);__home.extras.overview();document.body.classList.remove('quiet');});
    await page.waitForTimeout(250);
    assert.equal(await page.locator('.campus-header').evaluate(e=>e.getBoundingClientRect().height),50);
    await checkLayout(`${width}x${height} overview`);
    await page.locator('[data-campus=walk]').tap();await page.waitForTimeout(300);
    await checkLayout(`${width}x${height} walking`);
    await page.locator('#flyButton').tap();await page.locator('#flightPad .dpad').waitFor({state:'visible'});await page.waitForTimeout(200);
    await checkLayout(`${width}x${height} flying`);
    for(const selector of ['#flightPad [data-lift=up]','#flightPad [data-dir=up]']){
      const control=page.locator(selector);const r=await control.boundingBox();
      await page.mouse.move(r.x+r.width/2,r.y+r.height/2);await page.mouse.down();
      await page.waitForFunction(s=>document.querySelector(s).classList.contains('on'),selector,{timeout:2000}).catch(async error=>{
        await page.screenshot({path:resolve(output,'failure.png')});
        console.log(await page.evaluate(s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {rect:r.toJSON(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML,body:document.body.className,mode:__home.player.mode,hidden:document.querySelector('#flightPad').hidden};},selector));
        throw error;
      });
      await page.waitForTimeout(120);await page.mouse.up();
      assert.equal(await control.evaluate(e=>e.classList.contains('on')),false);
    }
    await page.screenshot({path:resolve(output,`${width}x${height}-flight.png`)});
    await page.locator('.campus-chat-toggle').tap();
    assert.equal(await page.locator('#flightPad .dpad').isVisible(),false);
    assert.equal(await page.locator('#minimap').isVisible(),false);
    const message=`手机端聊天测试 ${width}x${height}`;
    await page.locator('.campus-chat-form input').fill(message);
    await page.locator('.campus-chat-form button').tap();
    await page.waitForFunction(text=>document.querySelector('.campus-chat-log').textContent.includes(text),message);
    const chat=await page.locator('.campus-chat').boundingBox();assert.ok(chat.y>=0&&chat.y+chat.height<=height+.5);
    await page.screenshot({path:resolve(output,`${width}x${height}-chat.png`)});
    await page.locator('.campus-chat-toggle').tap();
    await page.locator('#flyButton').tap();
    await page.locator('#flightPad .dpad').waitFor({state:'hidden'});
    await page.locator('[data-campus=directory]').tap();
    assert.equal(await page.locator('.campus-search input').evaluate(e=>document.activeElement===e),false,'Touch directory should not open the keyboard automatically');
    assert.equal(await page.locator('#flightPad .dpad').isVisible(),false);
    const directory=await page.locator('#campus-directory').boundingBox();assert.ok(directory.y>=0&&directory.y+directory.height<=height+.5);
    await page.locator('.campus-search input').fill('图书馆');
    await page.locator('.campus-place-row:visible').first().tap();
    await page.locator('#panel').waitFor({state:'visible'});
    await page.locator('#panel .close').tap();
    await page.locator('#moodButton').tap();
    const weather=await page.locator('#weatherMenu').boundingBox();assert.ok(weather.y>=0&&weather.y+weather.height<=height+.5);
    await page.locator('#environmentDone').tap();
    await page.locator('#minimap .expand').tap();
    const close=await page.locator('#bigmap .close').boundingBox();assert.ok(close.y>=0&&close.x+close.width<=width);
    await page.locator('#bigmap .close').tap();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'No horizontal page overflow');
    console.log(`${width}x${height}: overview, walking, flight controls, chat, directory, card, weather and map passed.`);
  }
  // Simulate safe-area reservations and the visible space above a keyboard.
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-campus=overview]').tap();
  await page.locator('[data-campus=directory]').tap();
  await page.locator('.campus-search input').fill('图书馆');
  await page.setViewportSize({width:390,height:500});
  assert.equal(await page.locator('#campus-directory').isVisible(),true,'Keyboard resize must preserve an open directory');
  assert.equal(await page.locator('.campus-search input').inputValue(),'图书馆');
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-campus=close-directory]').tap();
  await page.addStyleTag({content:':root{--campus-top:44px!important;--campus-bottom:34px!important;--campus-left:20px!important;--campus-right:20px!important}'});
  await checkLayout('Safe-area reservations');
  await page.locator('.campus-chat-toggle').tap();
  await page.evaluate(()=>{const root=document.querySelector('#campus-ui');root.style.setProperty('--campus-view-height','260px');root.style.setProperty('--campus-view-top','100px');});
  await page.locator('.campus-chat-form input').scrollIntoViewIfNeeded();
  const input=await page.locator('.campus-chat-form input').boundingBox();assert.ok(input.y>=100&&input.y+input.height<=360);
  await page.locator('.campus-chat-toggle').tap();
  const stats=await page.evaluate(()=>__home.stats());assert.ok(stats.calls<=60&&stats.triangles<=200000);
  assert.deepEqual(errors,[]);
  console.log(`Safe areas, reduced keyboard viewport and render budget passed (${stats.calls} calls, ${stats.triangles} triangles).`);
} finally {
  await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));
}

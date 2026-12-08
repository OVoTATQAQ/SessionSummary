import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const [debugUrl,pageUrl,recorderUrl,outDir]=process.argv.slice(2);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
class CDP {
    constructor(ws){this.ws=ws;this.id=0;this.pending=new Map();this.errors=[];this.network=[];
        ws.addEventListener('message',event=>{
            const msg=JSON.parse(event.data);
            if(msg.id){const job=this.pending.get(msg.id);if(!job)return;this.pending.delete(msg.id);msg.error?job.reject(Error(JSON.stringify(msg.error))):job.resolve(msg.result);}
            else if(msg.method==='Runtime.exceptionThrown')this.errors.push(msg.params.exceptionDetails);
            else if(msg.method==='Runtime.consoleAPICalled'&&['error','warning'].includes(msg.params.type))this.errors.push(msg.params);
            else if(msg.method==='Network.responseReceived')this.network.push({url:msg.params.response.url,status:msg.params.response.status});
        });
    }
    static async connect(url){const ws=new WebSocket(url);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});return new CDP(ws);}
    call(method,params={}){const id=++this.id;return new Promise((resolve,reject)=>{this.pending.set(id,{resolve,reject});this.ws.send(JSON.stringify({id,method,params}));});}
    async eval(expression){const result=await this.call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.text+':'+(result.exceptionDetails.exception?.description||''));return result.result?.value;}
    async ready(){for(let i=0;i<100;i++){const info=await this.eval('window.fixture?.info()');if(info?.settingsSeen&&info.recorderUrl===recorderUrl)return info;await sleep(30);}throw Error('Browser module/settings not ready');}
    async init(url){await this.call('Page.enable');await this.call('Runtime.enable');await this.call('Network.enable');await this.call('Emulation.setDeviceMetricsOverride',{width:420,height:250,deviceScaleFactor:2,mobile:false});await this.call('Emulation.setDefaultBackgroundColorOverride',{color:{r:24,g:26,b:30,a:1}});await this.call('Page.navigate',{url});return this.ready();}
    close(){this.ws.close();}
}
const jobs=[];const checks=[];
async function check(name,fn){await fn();checks.push(name);console.log('PASS '+name);}
async function settle(page){return page.eval('(async()=>{const r=sessionSummary.recorder;for(let i=0;i<20;i++){if(r.runRequest)await r.runRequest;if(r.sendRequest)await r.sendRequest;await new Promise(resolve=>setTimeout(resolve,10));if(!r.runRequest&&!r.sendRequest)break;}return fixture.info();})()');}
async function frame(page,state='menu',id=1,pp=100,createdAt=null,delta=150){await page.eval(`fixture.advance(${delta});fixture.push(fixture.makeFrame(${JSON.stringify(state)},${id},${pp},${createdAt?JSON.stringify(createdAt):'undefined'}));`);return settle(page);}
async function data(){return (await (await fetch(recorderUrl+'/fixture')).json());}
async function control(values){return (await(await fetch(recorderUrl+'/fixture',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(values)})).json());}
let a,b;let diskBeforeReset;
try{
 const targets=await(await fetch(debugUrl+'/json/list')).json();a=await CDP.connect(targets.find(t=>t.type==='page').webSocketDebuggerUrl);jobs.push(a);
 await a.init(pageUrl);
 await check('首帧前的旧localStorage不写入档案',async()=>{await sleep(100);const d=await data();assert.equal(d.files.length,0);assert.equal(d.posts,0);});
 await frame(a,'menu');
 await check('真实GET /run确认后丢弃前一天缓存',async()=>{const d=await data();assert.equal(d.files.length,1);assert.equal(d.records[0].playCount,0);assert.equal((await a.eval('fixture.info()')).count,0);});
 await a.eval('fixture.disablePaint()');await sleep(40);
 for(let i=0;i<21;i++)await frame(a,'play',1,100,null,i?150:0);
 const created=await a.eval('new Date(Date.now()).toISOString()');
 await frame(a,'resultScreen',0,0,created,0);
 await check('rAF停转仍通过真实HTTP保存结算与3秒计时',async()=>{const d=await data();assert.equal(d.records[0].playCount,1);assert.equal(d.records[0].playMs,3000);assert.equal(d.records[0].plays[0].pp,0);});
 await frame(a,'resultScreen',401,123.45,created);
 await frame(a,'resultScreen',0,0,created);
 await check('scoreId和pp晚到补全，ID回到0也不重复',async()=>{const d=await data();assert.equal(d.records[0].playCount,1);assert.equal(d.records[0].plays[0].scoreId,401);assert.equal(d.records[0].plays[0].pp,123.45);assert.equal((await a.eval('fixture.info()')).count,1);});
 await frame(a,'resultScreen',402,88);
 await frame(a,'resultScreen',401,123.45,created);
 await check('A→B→A全集合去重',async()=>{assert.equal((await data()).records[0].playCount,2);});
 const cTarget=await(await fetch(debugUrl+'/json/new?'+encodeURIComponent('about:blank'),{method:'PUT'})).json();
 b=await CDP.connect(cTarget.webSocketDebuggerUrl);jobs.push(b);await b.init(pageUrl);
 await b.eval(`fixture.setClock(${await a.eval('fixture.now()')});`);await frame(b,'menu');
 await check('第二页面从磁盘恢复成绩、时长和尝试数',async()=>{const s=await b.eval('fixture.info()');assert.equal(s.count,2);assert.equal(s.playMs,3000);assert.ok(s.attempts>=1);assert.equal((await data()).files.length,1);});
 await b.eval('sessionSummary.stop()');
 await a.call('Page.bringToFront');
 await control({failPosts:true});
 await frame(a,'resultScreen',403,77);
 await check('HTTP500后保留持久待发送数据',async()=>{const s=await a.eval('fixture.info()');assert.ok(s.queued.some(entry=>entry.count>=3));assert.equal((await data()).records[0].playCount,2);});
 // A reload during a transport failure must retain the isolated browser's outbox.
 const beforeReloadClock=await a.eval('fixture.now()');
 await a.call('Page.reload');await a.ready();await a.eval(`fixture.setClock(${beforeReloadClock+2000});`);
 await control({failPosts:false});await frame(a,'menu');
 await check('刷新后恢复队列并成功写盘，旧快照不覆盖新成绩',async()=>{const d=await data();assert.equal(d.records[0].playCount,3);assert.ok(d.records[0].plays.some(p=>p.scoreId===403));assert.equal((await a.eval('fixture.info()')).queued.length,0);});
 await check('无帧60秒不增加时长也不重开',async()=>{const s=await a.eval('fixture.info()');await a.eval('fixture.advance(60000);sessionSummary.recorder.heartbeat()');await settle(a);const s2=await frame(a,'play',1,100,null,0);assert.equal(s2.playMs,s.playMs);assert.equal(s2.count,s.count);});
 await frame(a,'menu',1,100,null,150);
 diskBeforeReset=(await data()).records[0];
 await a.eval('fixture.advance(150);sessionSummary.applySettings({resetSession:true});');await settle(a);
 await frame(a,'menu');
 await check('手动清空不复活旧显示，不删除完整磁盘档案',async()=>{assert.equal((await a.eval('fixture.info()')).count,0);assert.equal((await data()).records[0].playCount,3);});
 await a.eval('fixture.advance(2000)');await control({newRunEpoch:await a.eval('fixture.now()-500')});
 await frame(a,'menu');await frame(a,'resultScreen',404,66);
 await check('清空后的真实进程身份切换仍正确分场',async()=>{const d=await data();assert.equal(d.records.length,2);const latest=d.records.find(r=>r.runId===d.run.runId);assert.equal(latest.playCount,1);assert.equal(latest.plays[0].scoreId,404);assert.equal((await a.eval('fixture.info()')).count,1);assert.ok(d.records.find(r=>r.runId!==d.run.runId).endedAt);});
 await check('残留旧run POST写回旧档案且不撤销endedAt',async()=>{const response=await fetch(recorderUrl+'/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({runId:diskBeforeReset.runId,session:{runId:diskBeforeReset.runId,plays:diskBeforeReset.plays.slice(0,1),intervals:[]}})});assert.equal(response.status,200);const r=await response.json();assert.equal(r.record.playCount,3);assert.ok(r.record.endedAt);});
 await a.eval('sessionSummary.applySettings({resetSession:false,showRecent:true,showBest:true,showPlayTime:true,visibility:"Always"});fixture.restorePaint();sessionSummary.render();');await sleep(350);
 await check('谱面、评级和 ACC 晚到时，最近列表在 pp 不变的情况下更新', async () => {
     await a.eval(`(() => {
         const play = sessionSummary.store.session.plays.find(play => play.scoreId === 404);
         fixture.advance(150);
         const frame = fixture.makeFrame('resultScreen', 404, 66, play.createdAt);
         frame.resultsScreen.rank = 'X';
         frame.resultsScreen.accuracy = 99.75;
         frame.beatmap.title = 'Updated title';
         fixture.push(frame);
     })()`);
     await settle(a);
     const cells = await a.eval("Array.from(document.querySelectorAll('#ss-recent li:first-child span'), cell => cell.textContent)");
     assert.deepEqual(cells, ['Updated title [Mania]', 'SS', '99.75%', '+66.0']);
 });
 await check('420px真实布局：长标题按原CSS省略，不越出视口',async()=>{const info=await a.eval('fixture.info()');for(const rect of info.rects){assert.ok(rect.left>=0&&rect.right<=420,JSON.stringify(rect));if(rect.scroll>rect.width+1)assert.ok(rect.overflow==='hidden'&&rect.textOverflow==='ellipsis',JSON.stringify(rect));}assert.ok(info.rects.every(r=>r.bottom<=250));assert.ok(info.main.includes('66'));});
 const shot=await a.call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(outDir+'/browser-e2e.png',Buffer.from(shot.data,'base64'));
 await a.call('Emulation.setDeviceMetricsOverride',{width:320,height:92,deviceScaleFactor:2,mobile:false});
 await a.eval('sessionSummary.applySettings({showRecent:false,showPlayTime:false});sessionSummary.render()');await sleep(100);
 await check('默认三行在metadata的320x92视口完整可见',async()=>{const info=await a.eval('fixture.info()');assert.equal(info.rects.length,3);assert.ok(info.rects.every(r=>r.bottom<=92&&r.left>=0&&r.right<=320));});
 const defaultShot=await a.call('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(outDir+'/browser-default.png',Buffer.from(defaultShot.data,'base64'));
 await check('相同内容不重复测宽，调整窗口后重新选择完整或精简谱面名', async () => {
     for (const [width, expected] of [[840, 'Fixture - Updated title'], [230, '66.0PP · Updated title']]) {
         await a.call('Emulation.setDeviceMetricsOverride', {width, height: 250, deviceScaleFactor: 2, mobile: false});
         let best = '';
         for (let i = 0; i < 40; i++) {
             best = await a.eval("document.getElementById('ss-best').textContent");
             if (best.includes(expected)) break;
             await sleep(50);
         }
         assert.ok(best.includes(expected), best);
     }
     const reads = await a.eval(`(() => {
         const row = document.getElementById('ss-best');
         const readWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth').get;
         let count = 0;
         Object.defineProperty(row, 'scrollWidth', { configurable: true, get() { count++; return readWidth.call(row); } });
         try {
             for (let i = 0; i < 60; i++) sessionSummary.render();
             return count;
         } finally { delete row.scrollWidth; }
     })()`);
     assert.equal(reads, 0);
 });
 assert.equal(a.errors.length,0,'uncaught browser exceptions/warnings: '+JSON.stringify(a.errors));assert.equal(b.errors.length,0);
 const report={ok:true,checks,checkCount:checks.length,gameInput:'fixture WebSocket; NOT a real osu gameplay session',http:'real production Handler on isolated loopback port',browserErrors:[...a.errors,...b.errors],network:a.network,final:await data(),screenshot:outDir+'/browser-e2e.png'};
 await fs.writeFile(outDir+'/browser-results.json',JSON.stringify(report,null,2));console.log(JSON.stringify({ok:true,checkCount:checks.length,screenshot:report.screenshot}));
}catch(error){await fs.writeFile(outDir+'/browser-failure.json',JSON.stringify({error:error.stack,checks,fixture:await data().catch(()=>null),browserErrors:a?.errors},null,2));console.error(error);process.exitCode=1;}
finally{for(const page of jobs){try{await page.eval('window.sessionSummary?.stop()');}catch{}page.close();}}

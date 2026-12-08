/* TEST ONLY: injected by dev/test-browser.py into an isolated Chrome profile.
 * Production main.js, app.js, socket.js and recording modules remain unchanged.
 * Only the upstream game socket is simulated; HTTP recording uses the real server.
 */
(() => {
    const config = window.__fixtureConfig;
    let clock = config.clock;
    Date.now = () => clock;
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
        const target = new URL(String(url), location.href);
        if (target.origin !== config.recorderUrl) throw new Error(`Fixture blocked unexpected fetch: ${target.origin}`);
        return realFetch(url, options);
    };
    window.COUNTER_PATH = 'Session Summary by Hermes';
    const key = 'hermes.sessionSummary.v1:session-summary-by-hermes';
    if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ version:1, startedAt:clock-86400000, plays:[{
            key:'id:98765',scoreId:98765,at:clock-86400000,createdAt:new Date(clock-86400000).toISOString(),
            score:900000,accuracy:95,maxCombo:50,pp:44,fcPp:50,misses:0,stars:3,grade:'A',
            title:'Old cache fixture',map:'Old cache fixture',diff:'Test',mods:'NM',mode:'mania',playerName:'fixture',checksum:'0'.repeat(32),runId:''
        }] }));
    }
    const sockets=[];
    class FixtureWebSocket {
        static OPEN=1;
        constructor(url) { this.url=url;this.readyState=0;sockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen?.();},0); }
        send(message) {
            if (message.startsWith('getSettings:')) setTimeout(()=>this.onmessage?.({data:JSON.stringify({command:'getSettings',message:{
                recorderUrl:config.recorderUrl,resetOnOsuRestart:true,autoResetHours:0,
                visibility:'Always',showStatsRow:true,showPlayTime:true,showBest:true,showRecent:false,showStatusBadge:false
            }})}),0);
        }
        close() {this.readyState=3;this.onclose?.();}
    }
    window.WebSocket=FixtureWebSocket;
    const raf=window.requestAnimationFrame.bind(window);
    window.fixture={
        now:()=>clock,
        advance:ms=>clock+=ms,
        setClock:value=>clock=value,
        disablePaint(){window.requestAnimationFrame=()=>0;},
        restorePaint(){window.requestAnimationFrame=raf;},
        makeFrame(state='menu',id=1,pp=100,createdAt=new Date(clock).toISOString(),checksum='a'.repeat(32)) {
            return {state:{name:state},game:{paused:false,focused:true},beatmap:{checksum,artist:'Fixture',title:'Browser recording test',version:'Mania',mode:{name:'mania'},stats:{stars:{total:4},maxCombo:1000}},
            resultsScreen:state.toLowerCase().includes('result')?{scoreId:id,score:900000,accuracy:98.5,maxCombo:500,rank:'S',createdAt,pp:{current:pp,fc:140},hits:{'0':1,'50':0,'100':1,'300':498,geki:200,katu:1},playerName:'fixture',mode:{name:'mania'},mods:{name:'NM',array:[],rate:1}}:{}};
        },
        push(data){for(const socket of sockets)if(socket.readyState===1&&socket.url.includes('/websocket/v2?'))socket.onmessage?.({data:JSON.stringify(data)});},
        info(){
            const app=window.sessionSummary;
            if(!app)return null;
            app.render();
            const s=app.store.summary();
            return {count:s.count,playMs:s.playMs,attempts:s.attempts,runId:s.runId,ids:s.plays.map(p=>p.scoreId),pp:s.plays.map(p=>p.pp),queued:Object.values(app.recorder.outbox).map(entry=>({runId:entry.runId,count:entry.session.plays.length})),recorderError:app.state.recorderError,
                main:document.getElementById('ss-main').textContent,rects:[...document.querySelectorAll('#session > *:not([hidden])')].map(e=>({id:e.id,width:e.clientWidth,scroll:e.scrollWidth,left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,bottom:e.getBoundingClientRect().bottom,overflow:getComputedStyle(e).overflow,textOverflow:getComputedStyle(e).textOverflow})),settingsSeen:app.state.settingsSeen,recorderUrl:app.state.settings.recorderUrl};
        }
    };
})();

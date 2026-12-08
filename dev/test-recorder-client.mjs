import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecorderClient } from '../js/recorder-client.js';
import { SessionStore } from '../js/session.js';
import { DEFAULT_SETTINGS } from '../js/settings.js';
function memoryStorage() {
 const m=new Map(); return {getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k),key:i=>[...m.keys()][i]??null,get length(){return m.size;}};
}
function client(storage,run,plays=[],fetchImpl=async()=>{throw Error('offline fixture');},url='http://127.0.0.1:9999') {
 const now=()=>run.startedAt+10000;
 const store=new SessionStore({storageKey:'outbox-test',storage,now});
 store.session.runId=run.runId; store.session.plays=plays.map(id=>({key:`id:${id}`,scoreId:id,checksum:'a'.repeat(32),createdAt:new Date(now()).toISOString(),runId:run.runId,at:now(),pp:id,score:900000,accuracy:98,maxCombo:100}));
 const state={}; const r=new RecorderClient({store,state,fetchImpl,now});
 r.configure(url); r.hasFrame=true;r.lastObservedAt=now();r.run=run;
 return {r,state,store};
}
const run={runId:'osu:123:13435800000000',startedAt:Date.UTC(2026,9,7,3,30)};

test('无法确认的旧run保留待发送，但不能堵住当前run的保存',async()=>{
 const mem=memoryStorage();const old={...run,runId:'osu:111:13435700000000'};const a=client(mem,old,[1]);
 let b;const posts=[];
 try{
  a.r.capture();a.r.stop();b=client(mem,run,[2],async(_url,opt)=>{
   const data=JSON.parse(opt.body);posts.push(data.runId);
   return data.runId===old.runId ? {ok:false,status:409} : {ok:true,json:async()=>({ok:true,runId:run.runId,record:null})};
  });
  b.r.capture();await b.r.sync();await b.r.sync();
  assert.ok(posts.includes(run.runId),'当前场被旧409请求堵住');
  assert.ok(Object.values(b.r.outbox).some(entry=>entry.runId===old.runId),'未知旧场不能直接丢弃');
 }finally{a.r.stop();b?.r.stop();}
});

test('两个页面的离线待发快照分别持久化，刷新不能丢掉其中一个',()=>{
 const mem=memoryStorage(),a=client(mem,run,[1]),b=client(mem,run,[2]);let c;
 try{
  a.r.capture();b.r.capture();c=client(mem,run);
  const ids=new Set(Object.values(c.r.outbox).flatMap(entry=>entry.session.plays.map(p=>p.scoreId)));
  assert.deepEqual([...ids].sort(),[1,2]);
 }finally{a.r.stop();b.r.stop();c?.r.stop();}
});

test('旧版无地址的队列仍可由默认地址确认和清理', async () => {
    const fixture = client(memoryStorage(), run, [61]);
    fixture.r.capture();
    fixture.r.stop();
    const entry = Object.values(fixture.r.outbox)[0];
    const oldKey = fixture.r.outboxKey;
    const perClientKey = `${oldKey}:legacy-client:${run.runId}`;
    const storage = memoryStorage();
    storage.setItem(oldKey, JSON.stringify({ version: 2, runs: { [run.runId]: entry } }));
    storage.setItem(perClientKey, JSON.stringify({ version: 3, entry }));

    const destinations = [];
    const acknowledge = async url => {
        destinations.push(url);
        return { ok: true, json: async () => ({ ok: true, runId: run.runId }) };
    };
    const alternate = client(storage, run, [], acknowledge);
    const local = client(storage, run, [], acknowledge, DEFAULT_SETTINGS.recorderUrl);
    try {
        assert.equal(await alternate.r.sync(), false);
        assert.equal(await local.r.sync(), true);
        assert.equal(await local.r.sync(), true);
        assert.deepEqual(destinations, Array(2).fill(`${DEFAULT_SETTINGS.recorderUrl}/session`));
        assert.deepEqual(JSON.parse(storage.getItem(oldKey)).runs, {});
        assert.equal(storage.getItem(perClientKey), null);
    } finally {
        alternate.r.stop();
        local.r.stop();
    }
});

test('切换地址取消当前请求，旧快照仍排队', async () => {
    const nextUrl = 'http://127.0.0.1:8790';
    const destinations = [];
    let originalSignal;
    const { r } = client(memoryStorage(), run, [71], (url, options) => {
        destinations.push(url);
        if (url === `${nextUrl}/run`) {
            return Promise.resolve({ ok: true, json: async () => ({ ok: true, run }) });
        }
        if (url === `${nextUrl}/session`) {
            return Promise.resolve({ ok: true, json: async () => ({ ok: true, runId: run.runId }) });
        }
        originalSignal = options.signal;
        return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
    });
    try {
        r.capture();
        const originalRequest = r.sync();
        r.configure(nextUrl);
        assert.ok(originalSignal.aborted);
        assert.ok(destinations.includes(`${nextUrl}/run`));
        assert.equal(await originalRequest, false);
        await r.sync();
        const pendingScores = Object.values(r.outbox).flatMap(entry => entry.session.plays.map(play => play.scoreId));
        assert.deepEqual(pendingScores, [71]);
    } finally { r.stop(); }
});

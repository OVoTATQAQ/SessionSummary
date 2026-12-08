import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionStore } from '../js/session.js';

export function memoryStorage() {
    const m = new Map();
    return { getItem: k => m.get(k) ?? null, setItem: (k,v) => m.set(k,String(v)), removeItem: k => m.delete(k), key: i => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
function harness() {
    let clock = Date.UTC(2026,9,7,3,30);
    const storage = memoryStorage();
    const store = new SessionStore({ storageKey:'integration', storage, now:()=>clock });
    const run = { runId:`osu:123:13435800000000`, startedAt:clock-1000 };
    store.setResetOnOsuRestart(true); store.setRunIdentity(run);
    function frame(id=1, overrides={}) {
        return { state:{ name:'resultScreen' }, beatmap:{ checksum:'a'.repeat(32), title:'Fixture', mode:{name:'mania'} }, resultsScreen:{ scoreId:id, score:900000, accuracy:98, maxCombo:100, rank:'S', pp:{current:100,fc:120}, createdAt:new Date(clock).toISOString(), playerName:'fixture', mode:{name:'mania'}, mods:{name:'NM'}, ...overrides } };
    }
    return { store,storage,run,frame,now:()=>clock,advance:ms=>clock+=ms };
}

test('游戏重开不会被上一次手动重置的generation拉回旧run',()=>{
    const h=harness(); h.store.push(h.frame()); h.advance(100); h.store.reset();
    h.advance(1000); const second={runId:'osu:456:13435800001000',startedAt:h.now()};
    h.store.setRunIdentity(second); h.store.push(h.frame(2)); h.store.flush();
    assert.equal(JSON.parse(h.storage.getItem('integration')).runId,second.runId);
    const reloaded=new SessionStore({storageKey:'integration',storage:h.storage,now:h.now});
    assert.equal(reloaded.session.runId,second.runId);
    assert.equal(reloaded.summary().count,1);
});

test('已补上scoreId的结算再次短暂回到0不得多记',()=>{
    const h=harness(); const first=h.frame(99); h.store.push(first);
    h.advance(150); h.store.push({...first,resultsScreen:{...first.resultsScreen,scoreId:0}});
    assert.equal(h.store.summary().count,1);
    assert.equal(h.store.summary().plays[0].scoreId,99);
});

test('失去进程身份后新成绩保持未归属，重连同run才绑定',()=>{
    const h=harness(); h.store.push(h.frame(1)); h.store.setRunIdentity(null);
    h.advance(150); h.store.push(h.frame(2));
    assert.equal(h.store.session.plays.find(p=>p.scoreId===2).runId,'');
    h.store.setRunIdentity(h.run);
    assert.equal(h.store.session.plays.find(p=>p.scoreId===2).runId,h.run.runId);
    assert.equal(h.store.summary().count,2);
});

test('自动分节只清显示；回读同run完整档案不会复活旧成绩',()=>{
    const h=harness(); h.store.setAutoSplitHours(0.001); h.store.push(h.frame(1));
    const old={...h.store.session.plays[0]}; h.advance(5000); h.store.push(h.frame(2));
    h.store.setRunIdentity(h.run);
    h.store.mergeRecord({runId:h.run.runId,plays:[old],intervals:[],attemptEvents:[]});
    assert.equal(h.store.summary().count,1);
    assert.equal(h.store.summary().plays[0].scoreId,2);
    assert.equal(h.store.summary().plays[0].runId,h.run.runId);
});

test('身份确认跨过重开时保留本页刚观测的未归属成绩，不带走旧run',()=>{
    const h=harness(); h.store.push(h.frame(1)); h.store.setRunIdentity(null);
    h.advance(5000); const second={runId:'osu:456:13435800005000',startedAt:h.now()-1000};
    h.store.push(h.frame(2)); h.store.setRunIdentity(second);
    assert.equal(h.store.summary().count,1);
    assert.equal(h.store.summary().plays[0].scoreId,2);
    assert.equal(h.store.summary().plays[0].runId,second.runId);
});

test('同成绩的非零初值也能被较新计算结果纠正，旧快照不能回退',()=>{
    const h=harness(); const initial=h.frame(101,{rank:'A'}); h.store.push(initial);
    const old={...h.store.session.plays[0]};
    h.advance(150); h.store.push({...initial,resultsScreen:{...initial.resultsScreen,rank:'S',accuracy:99,pp:{current:80,fc:110}}});
    assert.equal(h.store.summary().plays[0].pp,80);
    assert.equal(h.store.summary().plays[0].grade,'S');
    assert.equal(h.store.summary().plays[0].accuracy,99);
    h.store.mergeRecord({runId:h.run.runId,plays:[old],intervals:[]});
    assert.equal(h.store.summary().plays[0].pp,80);
});

test('canonical回读同时恢复时长、非重叠区间与尝试次数',()=>{
    const h=harness(); const t=h.now();
    h.store.session.intervals=[[t,t+1000,h.run.runId]]; h.store.session.playMs=1000;
    h.store.mergeRecord({runId:h.run.runId,plays:[],intervals:[[t+2000,t+3000,h.run.runId]],attemptEvents:[{at:t,checksum:'a',runId:h.run.runId},{at:t+2000,checksum:'b',runId:h.run.runId}]});
    assert.equal(h.store.summary().playMs,2000);
    assert.equal(h.store.summary().attempts,2);
});

test('跨清空时刻的区间只恢复后半段，重复或更短快照不触发写入', () => {
    const h = harness();
    h.store.reset();
    const t = h.now();
    const record = { runId: h.run.runId, intervals: [[t - 500, t + 500, h.run.runId]] };
    assert.equal(h.store.mergeRecord(record), true);
    assert.deepEqual(h.store.session.intervals, [[t, t + 500, h.run.runId]]);
    assert.equal(h.store.session.playMs, 500);
    const revision = h.store.session.revision;
    assert.equal(h.store.mergeRecord(record), false);
    assert.equal(h.store.mergeRecord({ ...record, intervals: [[t + 10, t + 20, h.run.runId]] }), false);
    assert.equal(h.store.session.revision, revision);
});

test('实时帧与另一页面先写入的区间求并集，保留旧版累计时长和 1ms 断档', () => {
    const h = harness();
    const t = h.now();
    const runId = h.run.runId;
    h.store.session.playMs = 6000; // v1 只有总时长，没有明细
    const play = { state: { name: 'play' } };
    h.store.push(play, t);
    h.store.mergeRecord({ runId, intervals: [[t + 201, t + 300, runId], [t + 50, t + 150, runId]] });
    h.store.push(play, t + 100);
    h.store.push(play, t + 200);
    assert.deepEqual(h.store.session.intervals, [[t, t + 200, runId], [t + 201, t + 300, runId]]);
    assert.equal(h.store.session.playMs, 6299);
    h.store.push(play, t + 350);
    assert.deepEqual(h.store.session.intervals, [[t, t + 350, runId]]);
    assert.equal(h.store.session.playMs, 6350);
});

test('已写入本地的未归属区间，确认进程后只计一次', () => {
    const storage = memoryStorage();
    const t = Date.UTC(2026, 9, 7);
    const store = new SessionStore({ storage, storageKey: 'binding', now: () => t });
    const play = { state: { name: 'play' } };
    store.push(play, t);
    store.push(play, t + 100);
    store.flush();
    store.setRunIdentity({ runId: 'run1', startedAt: t });
    store.flush();
    const saved = JSON.parse(storage.getItem('binding'));
    assert.deepEqual(saved.intervals, [[t, t + 100, 'run1']]);
    assert.equal(saved.playMs, 100);
});

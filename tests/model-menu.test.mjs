import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {relayFixture,catalogRow,frame,toolPart,finish} from './helpers.mjs';
import {modelMenu,modelPreferences,selectableModels,CATALOG_TTL_MS,decodeModelCatalog} from '../src/server/capabilities.mjs';
import {readConfig,saveModelPreferences} from '../src/server/config.mjs';

function next(f,type) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{f.ws.off('message',listen);reject(Error('Waiting for '+type));},3000);
    function listen(raw) {
      const message=JSON.parse(raw);
      if(message.type!==type)return;
      clearTimeout(timer);
      f.ws.off('message',listen);
      resolve(message);
    }
    f.ws.on('message',listen);
  });
}
async function save(f,preferences) {
  const result=next(f,'model-menu');
  f.send({},{type:'model-menu:set',preferences});
  return result;
}

test('favorites keep their order, hide selected variants and fall back on catalog expiry',()=>{
  const defaults=['test','gemini-4-neon'];
  const owner={catalog:decodeModelCatalog(JSON.stringify([[catalogRow({id:'other',flags:[1,10]})]])),catalogAt:1234};
  const settings={favorites:['other','gemini-4-neon','other'],extended:false,hiddenEfforts:['low','high','medium']};
  const {entries,menu}=modelMenu(owner,defaults,false,settings,1500);
  assert.deepEqual(entries,['pg-other','pg-gemini-4-neon','pg-gemini-4-neon(xhigh)','pg-test']);
  assert.equal(menu.visibleCount,entries.length);
  assert.equal(menu.updatedAt,1234);
  const fallback=modelMenu(owner,defaults,false,{favorites:['other'],favoritesOnly:true,regular:false},1234+CATALOG_TTL_MS);
  assert.equal(fallback.menu.state,'stale');
  assert.equal(fallback.menu.fallback,true);
  assert.deepEqual(fallback.entries,['pg-test-抗截断','pg-gemini-4-neon-抗截断']);
  assert.deepEqual(selectableModels(null,defaults,true,settings),selectableModels(null,defaults,true));
  for (const bad of [{favoritesOnly:true},{regular:false,extended:false},{apiKey:'hidden'},{favorites:['a/b']},{hiddenEfforts:['fake']},null]) {
    assert.throws(()=>modelPreferences(bad),/设置无效/);
  }
});

test('panel saves filtered models for both APIs, keeps presets callable and preserves unrelated settings',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'meow-models-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'config.json');
  writeFileSync(file,JSON.stringify({apiKey:'private',untouched:true}));
  const f=await relayFixture(t,{persistModelPreferences:p=>saveModelPreferences(p,file)},2,1);
  assert.equal(f.registered.panelVersion,1);
  assert.equal(f.registered.modelMenu.state,'unavailable');
  const refresh=next(f,'model-menu');
  await f.catalog([catalogRow({id:'new',flags:[1]})]);
  const synced=(await refresh).modelMenu;
  assert.equal(synced.updatedAt,(await f.status()).catalog.updatedAt);
  assert.deepEqual(synced.models,['test','new']);
  const prefs={favorites:['new'],favoritesOnly:true};
  assert.equal((await save(f,{...prefs,regular:false})).saved,false);
  assert.equal((await save(f,prefs)).saved,true);
  const data=JSON.parse(readFileSync(file));
  assert.equal(data.untouched,true);
  assert.equal(data.apiKey,'private');
  assert.deepEqual(readConfig(file,{}).modelPreferences,modelPreferences(prefs));
  const get=async path=>(await fetch(f.base+path,{headers:f.headers})).json();
  assert.deepEqual((await get('/v1/models')).data.map(x=>x.id),['pg-new']);
  assert.deepEqual((await get('/v1beta/models')).models.map(x=>x.name),['models/pg-new']);
  const request=f.nextRequest(), response=f.call();
  f.deliver(await request,[frame([toolPart('answer')]),finish()]);
  assert.equal((await response).status,200);
});

test('validation or write failures leave saved preferences untouched and redact error details',async t=>{
  let writes=0;
  const f=await relayFixture(t,{persistModelPreferences(){writes++;throw Error('secret-value');}},2,1);
  f.send({},{type:'model-menu:set',connectionId:'stale',preferences:{}});
  assert.equal((await save(f,{favoritesOnly:true})).saved,false);
  const result=await save(f,{regular:false});
  assert.equal(writes,1);
  assert.equal(result.saved,false);
  assert.equal(result.modelMenu.preferences.regular,true);
  assert.doesNotMatch(JSON.stringify(result),/secret-value/);
});

test('progress exposes counts only and cancel requires the exact current connection and request',async t=>{
  const f=await relayFixture(t,{},2,1);
  const request=f.nextRequest(), response=f.call();
  const message=await request;
  assert.equal(message.maxContinuations,2);
  const progress=next(f,'generation-progress');
  const thought=Array(13).fill(null);
  thought[1]='private thought';thought[12]=true;
  f.send(message,{type:'stream-chunk',chunkBody:JSON.stringify([[frame([thought,toolPart('private text')])]])});
  const update=await progress;
  assert.doesNotMatch(JSON.stringify(update),/private|synthetic/);
  assert.equal(update.bodyChars,12);
  assert.equal(update.thoughtChars,15);
  assert.equal(update.round,0);
  assert.ok(update.lastUpstreamMs<=update.elapsedMs);
  for(const field of ['logicalRequestId','connectionId','requestId'])f.send(message,{type:'generation:cancel',[field]:'old'});
  const barrier=await save(f,{});
  assert.equal(barrier.saved,true);
  assert.equal((await f.status()).pending,1);
  const cancelled=next(f,'cancel');
  f.send(message,{type:'generation:cancel'});
  assert.equal((await cancelled).requestId,message.requestId);
  const result=await response;
  assert.equal(result.status,499);
  assert.equal((await result.json()).error.code,'panel_cancelled');
  assert.equal((await f.status()).pending,0);
});

test('a late stop from the previous round leaves the continuation and its cumulative counters intact',async t=>{
  const f=await relayFixture(t,{timeoutMs:5000},2,1);
  const initial=f.nextRequest(), response=f.call();
  const first=await initial, continued=f.nextRequest();
  f.deliver(first,[frame([toolPart('first')]),finish(2)]);
  const second=await continued;
  assert.equal(second.logicalRequestId,first.logicalRequestId);
  assert.notEqual(second.requestId,first.requestId);
  f.send(first,{type:'generation:cancel'});
  const progress=next(f,'generation-progress');
  f.send(second,{type:'stream-chunk',chunkBody:JSON.stringify([[frame([toolPart(' second')]),finish()]])});
  const update=await progress;
  assert.equal(update.round,1);
  assert.equal(update.bodyChars,12);
  f.send(second,{type:'stream-end'});
  const result=await response;
  assert.equal(result.status,200);
  assert.equal((await result.json()).choices[0].message.content,'first second');
});

test('older executors keep their existing frame contract',async t=>{
  const f=await relayFixture(t);
  assert.equal(f.registered.modelMenu,undefined);
  const extra=[];
  f.ws.on('message',data=>extra.push(JSON.parse(data).type));
  const request=f.nextRequest(), response=f.call();
  const message=await request;
  assert.equal(message.maxContinuations,undefined);
  f.send(message,{type:'generation:cancel'});
  f.send({},{type:'model-menu:set',preferences:{extended:false}});
  f.deliver(message,[frame([toolPart('answer')]),finish()]);
  assert.equal((await response).status,200);
  assert.ok(!extra.includes('model-menu')&&!extra.includes('generation-progress'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {Readable} from 'node:stream';
import {mkdtempSync,existsSync,writeFileSync,readFileSync,readdirSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createManager} from '../tools/portable-manager.mjs';
import {withManagerLock,managerLockState} from '../tools/manager-lock.mjs';
import {diagnose} from '../tools/doctor.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'private-path-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const write=(name,value)=>writeFileSync(join(root,name),value);
  write('package.json',JSON.stringify({name:'mmdb-pg',version:'2.1.1'}));
  const manager=options=>createManager({root,env:{},inspect:()=>null,signal:()=>assert.fail('must not signal'),...options});
  return {root,write,manager,lock:join(root,'.manager.lock')};
}
function mockGone(t){
  const kill=process.kill;
  t.mock.method(process,'kill',(pid,signal)=>{
    if(pid!==987654)return kill(pid,signal);
    assert.equal(signal,0);
    throw Object.assign(Error('gone'),{code:'ESRCH'});
  });
}

test('dead menu owner is recoverable, a live, unreadable or replaced lock is preserved',async t=>{
  const {root,lock,write}=fixture(t);
  mockGone(t);
  for(const value of ['owner',String(process.pid),'0','{}']){
    write('.manager.lock',value);
    await assert.rejects(withManagerLock(root,()=>assert.fail()),/已有菜单操作/);
    assert.equal(readFileSync(lock,'utf8'),value);
  }
  write('.manager.lock','987654');
  assert.equal(managerLockState(root).state,'stale');
  await withManagerLock(root,async()=>{
    assert.equal(managerLockState(root).state,'held');
    await assert.rejects(withManagerLock(root,()=>assert.fail()),/已有菜单操作/);
  });
  assert.equal(existsSync(lock),false);
  await withManagerLock(root,()=>write('.manager.lock','new-owner'));
  assert.equal(readFileSync(lock,'utf8'),'new-owner');
});

test('an interrupted update without a lock still blocks startup and repair',async t=>{
  const {root,write,manager}=fixture(t);
  mockGone(t);
  mkdirSync(join(root,'.updates','STAGE-recovery'),{recursive:true});
  await assert.rejects(withManagerLock(root,()=>assert.fail()),/未完成/);
  const report=await manager().doctor({print(){}});
  assert.match(report,/中断的更新/);
  assert.doesNotMatch(report,/菜单可用|选 1 启动/);
  write('.manager.lock','987654');
  assert.equal(managerLockState(root).state,'interrupted');
  await assert.rejects(manager().doctor({repair:true,print(){}}),/中断/);
  assert.equal(managerLockState(root).state,'interrupted');
});

test('doctor archives stale receipts only when the local port is free and ownership stays unchanged',async t=>{
  const {root,write,manager}=fixture(t);
  const busy=createServer();
  busy.listen(0,'127.0.0.1');
  await once(busy,'listening');
  t.after(()=>{if(busy.listening)busy.close();});
  write('config.json',JSON.stringify({apiKey:'private-value',port:busy.address().port}));
  write('runtime.pid','123456');
  const run=options=>manager(options).doctor({repair:true,print(){}});
  await assert.rejects(run(),/端口不可用/);
  assert.equal(readFileSync(join(root,'runtime.pid'),'utf8'),'123456');
  await new Promise(resolve=>busy.close(resolve));
  let inspections=0;
  await assert.rejects(run({inspect:()=>{if(++inspections===3)write('runtime.pid','123457');return null;}}),/状态已变化/);
  assert.equal(readFileSync(join(root,'runtime.pid'),'utf8'),'123457');
  await run();
  assert.equal(existsSync(join(root,'runtime.pid')),false);
  const files=readdirSync(join(root,'.updates'));
  assert.equal(files.length,1);
  assert.equal(readFileSync(join(root,'.updates',files[0]),'utf8'),'123457');
});

test('copy command only sees allowlisted diagnostics, with no paths, keys, PID or raw exception',async t=>{
  const {write,manager}=fixture(t);
  write('config.json',JSON.stringify({apiKey:'private-value'}));
  write('diagnostics.log',JSON.stringify([{status:'failed',errorCode:'tool_not_used',text:'private-reply'}]));
  write('runtime.pid','123456');
  let copied;
  const report=await manager({inspect:()=>{throw Error('private-error');}}).doctor({
    interactive:true,input:Readable.from(['2\n']),print(){},copy:text=>{copied=text;return true;},
  });
  assert.equal(copied,report);
  assert.match(report,/tool_not_used/);
  assert.doesNotMatch(copied,/private|123456/);
  write('config.json',JSON.stringify({timeoutMs:-1,apiKey:'private-key'}));
  assert.match(await manager().doctor({print(){}}),/配置不可读/);
  write('config.json','bad-json-private');
  const invalid=await manager().doctor({print(){}});
  assert.match(invalid,/配置不可读/);
  assert.doesNotMatch(invalid,/private/);
});

test('reported browser and catalog issues do not echo user provided values',async t=>{
  const {root}=fixture(t);
  const lines=await diagnose({root,manifest:()=>({version:'2.1.1'}),dependencyState:()=>({ready:true}),
    settings:()=>({apiKey:'mmdb',port:8765}),status:async()=>({running:true,serviceVersion:'2.1.0',executorOnline:true,
      executorVersion:'private-version',executionBackend:'browser',catalogState:'invalid',
      connections:{available:true,address:'private-ip'},page:{state:'unresponsive'}})});
  const report=lines.join('\n');
  assert.match(report,/后台版本 2.1.0/);
  assert.match(report,/页面未响应/);
  assert.match(report,/模型目录暂不可用/);
  assert.match(report,/默认密钥/);
  assert.doesNotMatch(report,/private/);
});

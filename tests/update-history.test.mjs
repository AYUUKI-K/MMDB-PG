import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {Readable} from 'node:stream';
import {crc32,rollbackPortable,SOURCE_RECEIPT,updatePortable} from '../tools/release-update.mjs';
import {cleanHistory,historyMenu,listHistory,setRetention} from '../tools/update-history.mjs';

// A tiny, stored ZIP makes the full portable path testable offline. Its scripts
// are intentionally not runnable. All service operations are test doubles.
function archive(files){
  const local=[],central=[];let offset=0;
  for(const [name,text] of Object.entries(files)){
    const path=Buffer.from('mmdb-pg/'+name),data=Buffer.from(text);
    const header=Buffer.alloc(30),entry=Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);entry.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(path.length,26);entry.writeUInt16LE(path.length,28);
    entry.writeUInt32LE(crc32(data),16);entry.writeUInt32LE(data.length,20);
    entry.writeUInt32LE(data.length,24);entry.writeUInt32LE(offset,42);
    local.push(header,path,data);central.push(entry,path);offset+=30+path.length+data.length;
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(central.length/2,8);end.writeUInt16LE(central.length/2,10);
  end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
function program(version){
  return {
    'package.json':JSON.stringify({name:'mmdb-pg',version}),'package-lock.json':'{}',
    'build.mjs':'// build','server.mjs':'// server','launch.mjs':'// launch',
    'tools/portable-manager.mjs':'// '+version,'runtime-manager/package.json':'{}',
    'tools/terminal-view.mjs':'throw Error("never execute")\nMEOW-FM · '+version+'\n\n• 新功能\x1b[31m\n\n1.0.0：\n• 很旧的内容',
    [version==='1.0.0'?'tools/obsolete.mjs':'tools/new/sub.mjs']:'// '+version,
  };
}
function fixture(t){
  const base=mkdtempSync(join(tmpdir(),'MMDB 版本历史 ')),root=join(base,'app');
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const history=join(root,'.updates'),file=name=>join(root,name);
  const put=(name,value)=>{mkdirSync(dirname(file(name)),{recursive:true});writeFileSync(file(name),value);};
  const read=name=>readFileSync(file(name),'utf8');
  for(const [name,value] of Object.entries(program('1.0.0')))put(name,value);
  const privatePaths=['config.json','lan-config.json','.headless/data','runtime-manager/manager.config.json','runtime-manager/.runtime/private','notes.txt'];
  for(const name of privatePaths)put(name,'original');
  let running=true;
  const events=[],version=()=>JSON.parse(read('package.json')).version;
  const ops={root,status:async()=>({running,pending:0,mode:'lan',version:version(),serviceVersion:running?version():undefined}),
    stop:async()=>{events.push('stop');running=false;},
    start:async lan=>{assert.equal(lan,true);events.push('start '+version());running=true;},
  };
  async function update(to){
    const source=join(base,'update.zip');writeFileSync(source,archive(program(to)));
    await updatePortable({...ops,source,prepareApp:()=>events.push('prepare'),prepareScript:async()=>events.push('script')});
    return listHistory(root).previous.id;
  }
  const menu=(answers,extra={})=>historyMenu({root,locked:fn=>fn(),rollback:id=>rollbackPortable({...ops,id}),
    input:Readable.from([answers]),print:()=>{},...extra});
  return {root,read,put,history,update,ops,menu,privatePaths,file,events};
}

test('notes are plain text before preparation; rollback restores removed files and the receipt, and backs up the replaced version',async t=>{
  const f=fixture(t);
  t.mock.method(console,'log',message=>f.events.push(message));
  const id=await f.update('1.0.1');
  const notes=f.events.find(event=>event.includes('新功能'));
  assert.ok(notes&&f.events.indexOf(notes)<f.events.indexOf('prepare'));
  assert.doesNotMatch(notes,/很旧|\x1b|\[31m/);
  const receipt=f.read(SOURCE_RECEIPT);
  assert.ok(listHistory(f.root).previous.size>0);
  for(const name of f.privatePaths)f.put(name,'modified after update');
  await rollbackPortable({...f.ops,id});
  assert.equal(f.read('tools/obsolete.mjs'),'// 1.0.0');
  assert.equal(existsSync(f.file('tools/new/sub.mjs')),false);
  assert.equal(existsSync(f.file(SOURCE_RECEIPT)),false);
  for(const name of f.privatePaths)assert.equal(f.read(name),'modified after update');
  const undo=listHistory(f.root).previous;
  assert.equal(undo.from,'1.0.1');
  await rollbackPortable({...f.ops,id:undo.id});
  assert.equal(f.read(SOURCE_RECEIPT),receipt);
  assert.equal(f.read('tools/new/sub.mjs'),'// 1.0.1');
});

test('busy service, live edits, interrupted updates, Git clones and unrecognized backups never trigger a stop',async t=>{
  const f=fixture(t),id=await f.update('1.0.1');
  f.events.length=0;
  const rollback=extra=>rollbackPortable({...f.ops,id,...extra});
  await assert.rejects(rollback({status:async()=>({pending:1})}),/生成/);
  await assert.rejects(rollback({status:async()=>({statusError:'offline'})}),/offline/);
  await assert.rejects(rollback({id:'../other'}),/完整备份/);
  f.put('.git','gitdir: elsewhere');
  await assert.rejects(rollback(),/Git/);rmSync(f.file('.git'));
  f.put('tools/new/sub.mjs','changed');
  await assert.rejects(rollback(),/本地改动/);
  f.put('.updates/stage-interrupted/recovery','keep');
  await assert.rejects(rollback(),/未完成/);
  assert.throws(()=>cleanHistory(f.root),/未完成/);
  assert.throws(()=>setRetention(f.root,1),/未完成/);
  assert.deepEqual(f.events,[]);
});

test('missing, damaged and unexpected files or an unsafe manifest disqualify a backup from rollback and cleanup',async t=>{
  const f=fixture(t),id=await f.update('1.0.1'),dir=join(f.history,id);
  const manifest=join(dir,'.mmdb-backup.json'),orig=readFileSync(manifest);
  f.events.length=0;
  const refused=async()=>{
    assert.equal(listHistory(f.root).previous,undefined);
    await assert.rejects(rollbackPortable({...f.ops,id}),/完整备份/);
    assert.deepEqual(f.events,[]);
  };
  rmSync(manifest);await refused();writeFileSync(manifest,orig);
  writeFileSync(join(dir,'server.mjs'),'changed');await refused();
  writeFileSync(join(dir,'server.mjs'),'// server');
  writeFileSync(join(dir,'unknown.txt'),'keep');await refused();rmSync(join(dir,'unknown.txt'));
  for(const path of ['../config.json','config.json','runtime-manager/manager.config.json','runtime-manager/.runtime/private']){
    const {record}=JSON.parse(orig);
    record.changes.push([path,null,'a'.repeat(64)]);
    const checksum=createHash('sha256').update(JSON.stringify(record)).digest('hex');
    writeFileSync(manifest,JSON.stringify({record,checksum}));await refused();
  }
  await f.update('1.0.2');setRetention(f.root,1);
  assert.equal(cleanHistory(f.root),0);assert.ok(existsSync(dir));
});

test('recovery handles file move and service failures and keeps the source backup intact',async t=>{
  const f=fixture(t),id=await f.update('1.0.1');
  for(const failure of ['move','start']){
    let failed=false;
    await assert.rejects(rollbackPortable({...f.ops,id,
      move:(source,target)=>{
        if(failure==='move'&&!failed&&target===f.file('tools/obsolete.mjs')){failed=true;throw Error('fixture locked');}
        renameSync(source,target);
      },
      start:async lan=>{
        if(failure==='start'&&!failed){failed=true;throw Error('fixture startup failed');}
        await f.ops.start(lan);
      },
    }),/fixture/);
    assert.equal((await f.ops.status()).serviceVersion,'1.0.1');
    assert.equal(listHistory(f.root).previous.id,id);
    assert.equal(f.read('tools/new/sub.mjs'),'// 1.0.1');
    assert.equal(existsSync(f.file('tools/obsolete.mjs')),false);
    assert.ok(!readdirSync(f.history).some(name=>name.startsWith('stage-')));
  }
});

test('a second failure during recovery retains the stage and all backups for manual recovery',async t=>{
  const f=fixture(t),id=await f.update('1.0.1');
  setRetention(f.root,1);
  let stops=0;
  await assert.rejects(rollbackPortable({...f.ops,id,
    stop:async()=>{if(++stops===2)throw Error('busy');await f.ops.stop();},
    start:async()=>{throw Error('startup failure');},
  }),/恢复文件保留/);
  const state=listHistory(f.root);
  assert.equal(state.pending,true);
  assert.equal(state.rows.length,2);
  assert.ok(state.rows.some(row=>row.valid&&row.id===id));
  assert.throws(()=>cleanHistory(f.root),/未完成/);
  await assert.rejects(f.update('1.0.2'),/未完成/);
});

test('history confirms changes, only prunes verified excess backups and enforces retention after success',async t=>{
  const f=fixture(t),first=await f.update('1.0.1'),second=await f.update('1.0.2');
  f.put('.updates/backup-legacy/data','private');
  await f.menu('3\n0\n');assert.equal((await f.ops.status()).version,'1.0.2');
  assert.throws(()=>setRetention(f.root,51),/0 到 50/);
  await f.menu('1\n1\n');assert.equal(listHistory(f.root).keep,1);
  await f.menu('2\n\n');assert.ok(existsSync(join(f.history,first)));
  await f.menu('2\n1\n');assert.equal(existsSync(join(f.history,first)),false);
  assert.ok(existsSync(join(f.history,second)));
  await f.menu('3\n1\n');
  assert.equal((await f.ops.status()).version,'1.0.1');
  assert.equal(existsSync(join(f.history,second)),false);
  assert.equal(f.read('.updates/backup-legacy/data'),'private');
  assert.equal(listHistory(f.root).rows.length,2);
  await f.menu('1\n0\n');assert.equal(listHistory(f.root).keep,0);
});

test('linked backup paths never follow a junction or remove files outside the backup',async t=>{
  const f=fixture(t),id=await f.update('1.0.1'),target=join(f.history,id,'tools');
  const external=join(dirname(f.root),'outside');
  renameSync(target,external);symlinkSync(external,target,process.platform==='win32'?'junction':'dir');
  await assert.rejects(rollbackPortable({...f.ops,id}),/完整备份/);
  await f.update('1.0.2');setRetention(f.root,1);assert.equal(cleanHistory(f.root),0);
  assert.equal(readFileSync(join(external,'obsolete.mjs'),'utf8'),'// 1.0.0');
});

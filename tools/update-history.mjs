// A backup is usable only after a healthy launch and a complete file inventory.
// The manifest describes both sides of each move, including additions and removals.
import {copyFileSync,constants,existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';

export const programFiles=new Set('package.json package-lock.json README.md LICENSE .gitignore .gitattributes build.mjs launch.mjs server.mjs lan-gateway.mjs lan-config.example.json MMDB.cmd MMDB.ps1 mmdb.sh mmdb-manager.ps1'.split(' '));
export const programDirectories=new Set(['src','scripts','tools','tests','docs','licenses','dist','browser-extension','runtime-manager']);
export const requiredFiles=['package.json','package-lock.json','build.mjs','launch.mjs','server.mjs','tools/portable-manager.mjs'];
export const SOURCE_RECEIPT='.source-revision.json';
const managerEntries=new Set('src licenses tests package.json README.md LICENSE cli.mjs Manager.cmd start.sh manager.config.example.json'.split(' '));
const manifestName='.mmdb-backup.json';
const versionPattern=/^\d+\.\d+\.\d+$/;
const backupPattern=/^backup-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash=data=>createHash('sha256').update(data).digest('hex');
const stat=file=>lstatSync(file,{throwIfNoEntry:false});
const json=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const regular=entry=>entry?.isFile()&&entry.nlink===1;
const invalid=()=>Error('备份不完整或校验失败');

export function updatesDirectory(root,{create=false,requireIdle=false}={}){
  const folder=join(root,'.updates'),entry=stat(folder);
  if(entry&&!entry.isDirectory())throw Error('更新目录不能是链接或普通文件。');
  if(!entry&&create)mkdirSync(folder);
  if(entry&&requireIdle&&readdirSync(folder).some(name=>/^stage-/i.test(name)))throw Error('检测到未完成的更新，请先检查 .updates/stage-* 中的恢复文件。');
  return folder;
}

// A manifest is data, never an authority to write outside public program paths.
// Check every ancestor even for paths that no longer exist in the live version.
export function programPath(base,name){
  if(typeof name!=='string'||/[\\:\x00-\x1f<>"|?*]/.test(name))throw invalid();
  const parts=name.split('/'),[top,second]=parts;
  if(!programFiles.has(name)&&name!==SOURCE_RECEIPT&&!(second&&(programDirectories.has(top)||top==='node_modules')))throw invalid();
  if(top==='runtime-manager'&&(!managerEntries.has(second)||parts.some(part=>part.startsWith('.')||/^(manager\.config\.json|node_modules)$/i.test(part))))throw invalid();
  let path=base;
  for(const part of parts){
    if(!part||/[ .]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))throw invalid();
    path=join(path,part);
    if(stat(path)?.isSymbolicLink())throw Error('程序路径包含链接，未替换当前目录。');
  }
  return path;
}

function fingerprint(base,name){
  const file=programPath(base,name),entry=stat(file);
  if(!entry)return null;
  if(!regular(entry)||entry.size>100*1024*1024)throw invalid();
  return hash(readFileSync(file));
}

function verifyChanges(record){
  if(record?.format!==1||typeof record.from!=='string'||typeof record.to!=='string'||!versionPattern.test(record.from)||!versionPattern.test(record.to)||!Number.isSafeInteger(record.createdAt)||
     !Number.isFinite(new Date(record.createdAt).getTime())||typeof record.git!=='boolean'||!Array.isArray(record.changes))throw invalid();
  const names=new Set();
  for(const item of record.changes){
    if(!Array.isArray(item)||item.length!==3)throw invalid();
    const [name,old,fresh]=item;
    if(typeof name!=='string'||names.has(name.toLowerCase())||(!old&&!fresh)||[old,fresh].some(v=>v!==null&&(typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))))throw invalid();
    if(record.git&&!/^(dist|node_modules)\//.test(name))throw invalid();
    names.add(name.toLowerCase());
  }
  if(!record.git&&requiredFiles.some(file=>!record.changes.some(([name,old,fresh])=>file===name&&old&&fresh)))throw invalid();
}

export function completeBackup({root,backup,from,to,git,names}){
  const changes=names.map(name=>[name,fingerprint(backup,name),fingerprint(root,name)]);
  const record={format:1,createdAt:Date.now(),from,to,git,changes};
  verifyChanges(record);
  const checksum=hash(JSON.stringify(record));
  writeFileSync(join(backup,manifestName),JSON.stringify({record,checksum})+'\n',{flag:'wx',mode:0o600});
}

function inspectBackup(folder,id){
  const dir=join(folder,id),row={id,size:0,valid:false};
  try{
    if(!stat(dir)?.isDirectory())throw invalid();
    const files=new Set();
    function visit(base,prefix=''){
      const entries=readdirSync(base);
      if(prefix&&!entries.length)throw invalid();
      for(const part of entries){
        const path=join(base,part),name=prefix+part,entry=stat(path);
        if(entry?.isDirectory())visit(path,name+'/');
        else if(regular(entry)){row.size+=entry.size;files.add(name);}
        else throw invalid();
      }
    }
    visit(dir);
    if(!files.delete(manifestName)){row.issue='旧备份或缺少清单';return row;}
    if(!backupPattern.test(id))throw invalid();
    const file=join(dir,manifestName);
    if(stat(file).size>8*1024*1024)throw invalid();
    const {record,checksum}=json(file);
    if(checksum!==hash(JSON.stringify(record)))throw invalid();
    verifyChanges(record);
    for(const [name,old] of record.changes){
      if(fingerprint(dir,name)!==old)throw invalid();
      if(old&&!files.delete(name))throw invalid();
    }
    if(files.size)throw invalid();
    if(!record.git){
      const pkg=json(join(dir,'package.json'));
      if(pkg.name!=='mmdb-pg'||pkg.version!==record.from)throw invalid();
    }
    return {...record,...row,valid:true,checksum};
  }catch{return {...row,issue:'不完整、校验失败或含链接'};}
}

const validCount=keep=>Number.isInteger(keep)&&keep>=0&&keep<=50;
function retention(folder){
  const file=join(folder,'retention.json');
  if(!regular(stat(file)))return 0;
  try{const {keep}=json(file);return validCount(keep)?keep:0;}catch{return 0;}
}
export function setRetention(root,keep){
  if(!validCount(keep))throw Error('请输入 0 到 50 之间的整数。');
  const folder=updatesDirectory(root,{create:true,requireIdle:true});
  const file=join(folder,'retention.json'),temp=join(folder,randomUUID()+'.tmp');
  if(stat(file)&&!regular(stat(file)))throw Error('保留设置不是普通文件。');
  writeFileSync(temp,JSON.stringify({keep})+'\n',{flag:'wx',mode:0o600});
  renameSync(temp,file);
}

export function listHistory(root){
  const folder=updatesDirectory(root),names=existsSync(folder)?readdirSync(folder):[];
  const rows=names.filter(name=>name.startsWith('backup-')).map(name=>inspectBackup(folder,name))
    .sort((a,b)=>(b.createdAt??0)-(a.createdAt??0));
  const keep=retention(folder),git=!!stat(join(root,'.git')),pending=names.some(name=>/^stage-/i.test(name));
  const valid=rows.filter(row=>row.valid);
  return {rows,keep,git,pending,cleanup:keep?valid.slice(keep):[],previous:git||pending?undefined:valid.find(row=>!row.git)};
}

// Only unlink verified files, never recursively delete a directory selected by a
// manifest. Any unknown file, link, incomplete update or changed preview blocks it.
export function cleanHistory(root,preview){
  const folder=updatesDirectory(root,{requireIdle:true});
  if(!retention(folder))return 0;
  const {cleanup}=listHistory(root);
  if(preview&&(cleanup.length!==preview.length||cleanup.some((row,i)=>row.id!==preview[i].id||row.checksum!==preview[i].checksum)))throw Error('备份列表已变化，请重新确认。');
  for(const row of cleanup){
    const dir=join(folder,row.id),directories=new Set();
    if(inspectBackup(folder,row.id).checksum!==row.checksum)throw invalid();
    for(const [name,old] of row.changes){
      if(!old)continue;
      const path=programPath(dir,name);
      unlinkSync(path);
      for(let part=dirname(path);part!==dir;part=dirname(part))directories.add(part);
    }
    for(const path of [...directories].sort((a,b)=>b.length-a.length))rmdirSync(path);
    unlinkSync(join(dir,manifestName));rmdirSync(dir);
  }
  return cleanup.length;
}

export function rollbackPlan(root,id){
  const folder=updatesDirectory(root,{requireIdle:true});
  if(stat(join(root,'.git')))throw Error('Git 克隆安装请用 Git 管理源码版本，菜单不会回退源码。');
  const {previous}=listHistory(root);
  if(!previous||previous.id!==id)throw Error('没有匹配的完整备份，或备份已变化，无法回退。');
  const backup=join(folder,id);
  function verify(){
    for(const [name,,fresh] of previous.changes){
      if(fingerprint(root,name)!==fresh)throw Error('当前程序文件已改变，已取消回退以保护本地改动。');
    }
  }
  function stage(next){
    for(const [name,old] of previous.changes){
      if(!old)continue;
      const dest=programPath(next,name);
      mkdirSync(dirname(dest),{recursive:true});
      copyFileSync(programPath(backup,name),dest,constants.COPYFILE_EXCL);
      if(fingerprint(next,name)!==old)throw invalid();
    }
  }
  verify();
  return {version:previous.from,names:previous.changes.map(([name])=>name),stage,verify};
}

function sizeText(rows){
  const bytes=rows.reduce((sum,row)=>sum+row.size,0);
  if(bytes<1024)return bytes+' B';
  if(bytes<1048576)return (bytes/1024).toFixed(1)+' KiB';
  return (bytes/1048576).toFixed(2)+' MiB';
}
export async function historyMenu({root,locked,rollback,input=process.stdin,print=console.log}){
  const {rows,keep,git,pending,previous,cleanup}=listHistory(root);
  let version;
  try{version=json(programPath(root,'package.json')).version;}catch{}
  print(`当前版本 ${typeof version==='string'&&versionPattern.test(version)?version:'未知'} · 共 ${rows.length} 份备份 · ${sizeText(rows)}`);
  for(const row of rows){
    const label=row.valid?`${new Date(row.createdAt).toLocaleString()}  ${row.from} → ${row.to}${row.git?'（Git 构建文件）':''}`:row.issue+'，已保留';
    print(`  ${label} · ${sizeText([row])} · ${row.id.slice(7,15).replace(/[^a-f0-9]/g,'?')}`);
  }
  if(pending){print('检测到未完成的更新。请先检查 .updates/stage-* 中的恢复文件。');return;}
  if(git)print('Git 克隆安装请用 Git 管理源码版本。');
  else if(!previous)print('暂无可回退的完整备份。更新成功后可在此查看。');
  print(keep?`更新成功后保留最近 ${keep} 份完整备份。`:'保留所有备份。');
  print('1  设置保留数量   2  清理超出的完整备份'+(previous?`   3  回退到 ${previous.from}`:'')+'   0  返回');
  const lines=createInterface({input,terminal:false,crlfDelay:Infinity});
  const answers=lines[Symbol.asyncIterator]();
  const ask=async message=>{print(message);return (await answers.next()).value?.trim()??'';};
  try{
    const action=await ask('请选择，按回车返回。');
    if(action==='1'){
      const value=await ask('输入 1–50，后续更新或回退成功时自动清理超出的完整备份。输入 0 保留全部，按回车取消。');
      if(!value)return;
      if(!/^\d{1,2}$/.test(value))throw Error('请输入 0 到 50 之间的整数。');
      await locked(()=>setRetention(root,Number(value)));
      print('保留设置已保存，本次未删除备份。');
    }else if(action==='2'){
      if(!cleanup.length){print(keep?'没有超出保留数量的完整备份。':'请先设置保留数量。');return;}
      print('待清理的备份编号为 '+cleanup.map(row=>row.id.slice(7,15)).join('、'));
      const prompt=`将清理 ${cleanup.length} 份备份（${sizeText(cleanup)}），保留最近 ${keep} 份。输入 1 确认，其他键取消。`;
      if(await ask(prompt)!=='1')return;
      const count=await locked(()=>cleanHistory(root,cleanup));
      print(`已清理 ${count} 份备份。`);
    }else if(action==='3'&&previous){
      if(await ask(`将备份当前程序，回退到 ${previous.from} 并启动，保留配置和个人数据。输入 1 确认，其他键取消。`)!=='1')return;
      await locked(()=>rollback(previous.id));
    }
  }finally{lines.close();}
}

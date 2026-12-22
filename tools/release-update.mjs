import {existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,rmSync,readdirSync,lstatSync,realpathSync} from 'node:fs';
import {join,resolve,relative,isAbsolute,dirname} from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';
import {planGitUpdate} from './git-update.mjs';
import {programFiles as files,programDirectories as directories,requiredFiles as required,SOURCE_RECEIPT,
  updatesDirectory,programPath,completeBackup,cleanHistory,rollbackPlan} from './update-history.mjs';

export const RELEASE_SOURCE='https://raw.githubusercontent.com/AYUUKI-K/MMDB-PG/main/downloads/mmdb-pg-latest.zip';
export const SOURCE_REPOSITORY='AYUUKI-K/MMDB-PG';
export const SOURCE_ARCHIVE_URL=`https://codeload.github.com/${SOURCE_REPOSITORY}/zip/refs/heads/main`;
export {SOURCE_RECEIPT};
const githubHeaders={'User-Agent':'MMDB-Updater','Cache-Control':'no-cache'};
const json=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
export function crc32(data) {
  let value=0xffffffff;
  for(const byte of data){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}
  return (value^0xffffffff)>>>0;
}
function child(base,path) {
  const offset=relative(resolve(base),resolve(path));
  if(!offset||offset==='..'||offset.startsWith('..'+(process.platform==='win32'?'\\':'/'))||isAbsolute(offset))throw Error('更新路径不在预期目录内。');
  return path;
}
function zipFooter(bytes) {
  if(bytes.length>50*1024*1024||bytes.length<22)throw Error('更新包大小无效。');
  let end=-1;
  for(let pos=bytes.length-22;pos>=Math.max(0,bytes.length-65557);pos--){
    if(bytes.readUInt32LE(pos)===0x06054b50&&pos+22+bytes.readUInt16LE(pos+20)===bytes.length){end=pos;break;}
  }
  if(end<0||bytes.readUInt16LE(end+4)||bytes.readUInt16LE(end+6)||bytes.readUInt16LE(end+8)!==bytes.readUInt16LE(end+10))throw Error('不支持的 ZIP 格式。');
  const count=bytes.readUInt16LE(end+10),size=bytes.readUInt32LE(end+12),start=bytes.readUInt32LE(end+16);
  if(!count||count>4000||start+size!==end)throw Error('ZIP 目录无效。');
  return {end,count,start,comment:bytes.subarray(end+22).toString('utf8')};
}
export function sourceRevision(bytes) {
  // GitHub uses git archive, which stores the commit ID in the ZIP comment.
  // Read it from this exact archive; never query a separate moving branch ref.
  const {comment}=zipFooter(bytes);
  if(!/^[0-9a-f]{40}$/.test(comment))throw Error('源码包缺少有效提交标识，原程序未更改。');
  return comment;
}
export function unpackRelease(bytes,destination,{revision=null,branch=false}={}) {
  if(revision!==null&&!/^[0-9a-f]{40}$/.test(revision))throw Error('源码提交标识无效。');
  if(branch&&(!revision||sourceRevision(bytes)!==revision))throw Error('源码包提交标识不一致。');
  const prefix=revision?(branch?'MMDB-PG-main/':`MMDB-PG-${revision}/`):'mmdb-pg/';
  const {end,count,start}=zipFooter(bytes);
  const names=new Set(),rows=[];let offset=start,total=0;
  for(let i=0;i<count;i++){
    if(offset+46>end||bytes.readUInt32LE(offset)!==0x02014b50)throw Error('ZIP 目录损坏。');
    const flags=bytes.readUInt16LE(offset+8),method=bytes.readUInt16LE(offset+10),crc=bytes.readUInt32LE(offset+16),compressed=bytes.readUInt32LE(offset+20),length=bytes.readUInt32LE(offset+24);
    const nameLength=bytes.readUInt16LE(offset+28),extra=bytes.readUInt16LE(offset+30),comment=bytes.readUInt16LE(offset+32),local=bytes.readUInt32LE(offset+42),mode=(bytes.readUInt32LE(offset+38)>>>16)&0xf000;
    if(offset+46+nameLength+extra+comment>end||flags&1||![0,8].includes(method)||![0,0x8000,0x4000].includes(mode))throw Error('不支持的 ZIP 条目。');
    const name=bytes.subarray(offset+46,offset+46+nameLength).toString('utf8');
    const path=name.slice(prefix.length),parts=path.replace(/\/$/,'').split('/'),top=parts[0],rootEntry=name===prefix;
    const repositoryMetadata=path==='runtime-manager/.gitignore';
    const selected=!repositoryMetadata&&(directories.has(top)||files.has(path));
    if(top==='runtime-manager'&&!repositoryMetadata&&parts.some(part=>part.startsWith('.')||/^(manager\.config\.json|node_modules)$/i.test(part)))throw Error('更新包包含独立管理器的本机配置或私有数据。');
    if(!name.startsWith(prefix)||(!rootEntry&&(/[\\:\x00-\x1f<>"|?*\uFFFD]/.test(path)||parts.some(part=>!part||part==='.'||part==='..'||/[ .]$/.test(part)||/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))||(!revision&&!selected&&!rootEntry)||names.has(path.toLowerCase()))throw Error('安装包包含不安全、重复或非程序文件。');
    names.add(path.toLowerCase());total+=length;
    if(total>100*1024*1024||local+30>start||bytes.readUInt32LE(local)!==0x04034b50)throw Error('安装包大小或条目位置无效。');
    const localNameLength=bytes.readUInt16LE(local+26),dataStart=local+30+localNameLength+bytes.readUInt16LE(local+28);
    if(dataStart+compressed>start||bytes.readUInt16LE(local+8)!==method||bytes.subarray(local+30,local+30+localNameLength).toString('utf8')!==name)throw Error('ZIP 条目不一致。');
    if(selected&&!rootEntry)rows.push({path,method,crc,length,dataStart,compressed,directory:name.endsWith('/')});
    offset+=46+nameLength+extra+comment;
  }
  if(offset!==end||required.some(name=>!names.has(name)))throw Error('不是完整的 MMDB 更新包。');
  mkdirSync(destination,{recursive:true});
  for(const row of rows){
    const target=child(destination,join(destination,row.path));
    if(row.directory){if(row.length)throw Error('ZIP 目录内容无效。');mkdirSync(target,{recursive:true});continue;}
    const compressed=bytes.subarray(row.dataStart,row.dataStart+row.compressed);
    const data=row.method===0?compressed:inflateRawSync(compressed,{maxOutputLength:Math.max(1,row.length)});
    if(data.length!==row.length||crc32(data)!==row.crc)throw Error('更新包内容校验失败。');
    mkdirSync(dirname(target),{recursive:true});writeFileSync(target,data,{flag:'wx',mode:row.path.endsWith('.sh')?0o755:0o644});
  }
}
async function download(url,limit,fetchImpl) {
  const response=await fetchImpl(url,{headers:githubHeaders,signal:AbortSignal.timeout(120000)});
  if(!response.ok||!response.body||!response.url.startsWith('https://'))throw Error(`下载失败：HTTP ${response.status}。`);
  const chunks=[];let size=0;
  for await(const chunk of response.body){size+=chunk.length;if(size>limit)throw Error('下载文件超过大小限制。');chunks.push(chunk);}
  return Buffer.concat(chunks);
}
export async function resolveSource(fetchImpl=fetch) {
  const url=new URL(SOURCE_ARCHIVE_URL);url.searchParams.set('_mmdb',String(Date.now()));
  const bytes=await download(url.href,50*1024*1024,fetchImpl);
  return {revision:sourceRevision(bytes),bytes};
}
function readReceipt(root){
  try{return json(join(root,SOURCE_RECEIPT));}catch{return null;}
}
export async function readRelease(source,fetchImpl=fetch) {
  if(!/^https?:/i.test(source))return readFileSync(source);
  if(!source.startsWith('https://'))throw Error('更新地址必须使用 HTTPS。');
  const url=new URL(source),sumURL=new URL(source);sumURL.pathname+='.sha256';
  const stamp=String(Date.now());url.searchParams.set('_mmdb',stamp);sumURL.searchParams.set('_mmdb',stamp);
  const [bytes,sums]=await Promise.all([download(url.href,50*1024*1024,fetchImpl),download(sumURL.href,4096,fetchImpl)]);
  const expected=sums.toString('utf8').trim().match(/^([0-9a-f]{64})\s+/i)?.[1];
  if(!expected||createHash('sha256').update(bytes).digest('hex')!==expected.toLowerCase())throw Error('更新包 SHA-256 校验失败，请稍后重试；原程序未更改。');
  return bytes;
}
function prepare(folder,env) {
  const npmArgs=['ci','--omit=dev','--omit=optional','--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org/'];
  const command=process.platform==='win32'?'powershell.exe':'npm';
  const args=process.platform==='win32'?['-NoProfile','-NonInteractive','-Command',"& npm.cmd "+npmArgs.join(' ')+"; exit $LASTEXITCODE"]:npmArgs;
  for(const [file,argv] of [[command,args],[process.execPath,[join(folder,'build.mjs')]]]){
    const result=spawnSync(file,argv,{cwd:folder,env,stdio:'inherit',windowsHide:true});
    if(result.error||result.status!==0)throw Error('新版依赖或构建失败；原程序未更改。');
  }
}
function replacementEntries(root,next,entries) {
  const result=[];
  function visit(name) {
    const old=child(root,join(root,name)),fresh=child(next,join(next,name));
    const previous=lstatSync(old,{throwIfNoEntry:false}),updated=lstatSync(fresh,{throwIfNoEntry:false});
    if(previous?.isSymbolicLink()||updated?.isSymbolicLink())throw Error('程序路径包含链接，未替换当前目录。');
    // Keep existing directories in place: Windows processes can hold any of
    // them as their cwd, including scripts/. Back up obsolete files too so a
    // failed update restores the full old tree, not just overwritten files.
    if(previous?.isDirectory()||updated?.isDirectory()){
      if(previous&&updated&&previous.isDirectory()!==updated.isDirectory())throw Error('新旧版本文件和目录冲突，未替换当前目录。');
      const children=new Set([...(previous?readdirSync(old):[]),...(updated?readdirSync(fresh):[])]);
      for(const entry of children)visit(name+'/'+entry);
    }else{
      programPath(root,name);
      if([previous,updated].some(entry=>entry&&(!entry.isFile()||entry.nlink!==1)))throw Error('程序目录包含非普通文件或硬链接。');
      result.push(name);
    }
  }
  for(const name of entries)visit(name);
  return result;
}

// Read a bounded bullet list as plain text. Never import a downloaded script to
// obtain release notes and never pass through terminal escape sequences.
export function targetNotes(next,version){
  for(const name of ['tools/terminal-view.mjs','docs/HISTORY.md']){
    const path=programPath(next,name),entry=lstatSync(path,{throwIfNoEntry:false});
    if(!entry?.isFile()||entry.size>512*1024)continue;
    const lines=readFileSync(path,'utf8').split(/\r?\n/);
    const index=lines.findIndex(line=>line.match(/(?:MEOW-FM\s*·\s*|^#{1,3}\s+v?|^)(\d+\.\d+\.\d+)(?=\s|$|[：:])/i)?.[1]===version);
    if(index<0)continue;
    const bullets=[];
    for(const line of lines.slice(index+1,index+25)){
      if(!line.trim())continue;
      if(!/^\s*[•*-]\s+/.test(line)||bullets.length===6)break;
      bullets.push(stripVTControlCharacters(line.trim()).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,'').slice(0,280));
    }
    if(bullets.length)return bullets;
  }
  return [];
}

function prepareFiles(root,next,snapshot,git,version){
  // Only public manager entries participate. Local settings and runtime state
  // remain in place, even while Windows has a program directory open.
  if(lstatSync(join(root,'runtime-manager'),{throwIfNoEntry:false})?.isSymbolicLink())throw Error('独立管理器路径不能是链接。');
  const entries=git ? ['dist','node_modules'].filter(name=>existsSync(join(next,name)))
    : readdirSync(next).flatMap(name=>name==='runtime-manager'?readdirSync(join(next,name)).map(child=>name+'/'+child):[name]);
  for(const name of entries){
    if(!files.has(name)&&!directories.has(name.split('/')[0])&&name!=='node_modules')throw Error('新版构建产生了非程序文件，未替换当前目录。');
  }
  if(!git){
    writeFileSync(join(next,SOURCE_RECEIPT),JSON.stringify({repository:SOURCE_REPOSITORY,branch:'main',commit:snapshot?.revision??null,version})+'\n',{flag:'wx'});
    entries.push(SOURCE_RECEIPT);
  }
  return replacementEntries(root,next,entries);
}

function checkIdle(before){
  if(before.statusError)throw Error(before.statusError);
  if(before.pending>0)throw Error('当前仍有生成请求，请结束生成后再操作。');
}

export async function updatePortable({root,env=process.env,source='source',status,stop,start,prepareScript,fetchImpl=fetch,prepareApp=prepare,move=renameSync}) {
  root=realpathSync(root);
  const checkout=existsSync(join(root,'.git'));
  if(checkout && source!=='source')throw Error('Git 源码目录请直接选菜单 2 从上游分支更新。ZIP 更新仅适用于解压安装。');
  const before=await status();
  checkIdle(before);
  updatesDirectory(root,{requireIdle:true});
  console.log('[1/3] 检查并下载新版 MMDB…');
  const git=checkout?planGitUpdate(root,env):null;
  const snapshot=git??(source==='source'?await resolveSource(fetchImpl):null);
  const receipt=readReceipt(root);
  const current=git ? git.previous===git.revision : snapshot&&receipt?.repository===SOURCE_REPOSITORY&&receipt.commit===snapshot.revision&&receipt.version===before.version;
  if(current&&(!git||!before.running||before.serviceVersion===before.version)){
    git?.verify();
    console.log(`已是最新源码 ${snapshot.revision.slice(0,12)}，继续检查当前执行后端。`);return prepareScript();
  }
  if(snapshot)console.log(`源码提交：${snapshot.revision.slice(0,12)}`);
  const bytes=git?git.archive():snapshot?snapshot.bytes:await readRelease(source,fetchImpl);
  const applied=await replaceProgram({root,before,status,stop,start,move,git},next=>{
    unpackRelease(bytes,next,{revision:snapshot?.revision??null,branch:!!snapshot&&!git});
    const manifest=json(join(next,'package.json'));
    if(manifest.name!=='mmdb-pg'||!/^\d+\.\d+\.\d+$/.test(manifest.version))throw Error('更新包标识或版本无效。');
    if((before.executionBackend==='headless'||before.configuredBackend==='headless')&&!existsSync(join(next,'src/server/headless-runtime.mjs')))throw Error('更新包不包含独立后端支持，已保留当前程序和凭证。');
    const target=manifest.version.split('.').map(Number),current=before.version.split('.').map(Number);
    let comparison=0;for(let i=0;i<3&&!comparison;i++)comparison=Math.sign(target[i]-current[i]);
    if(comparison<0)throw Error(`发布版本 ${manifest.version} 早于本地 ${before.version}，已拒绝降级。`);
    if(comparison===0&&!snapshot){console.log(`程序已是 ${before.version}，继续检查当前执行后端。`);return null;}
    const notes=targetNotes(next,manifest.version);
    console.log(`版本 ${before.version} → ${manifest.version}\n${notes.join('\n')||'目标版本未附更新说明。'}\n正在准备依赖。`);
    prepareApp(next,env);
    return {version:manifest.version,names:prepareFiles(root,next,snapshot,git,manifest.version)};
  });
  if(applied)console.log('[3/3] 检查当前执行后端，按需准备浏览器脚本…');
  // A browser step failing does not roll back a successfully updated backend.
  return prepareScript();
}

export async function rollbackPortable({root,id,status,stop,start,move=renameSync}){
  root=realpathSync(root);
  const before=await status();
  checkIdle(before);
  const plan=rollbackPlan(root,id);
  console.log(`[1/3] 备份已校验，准备从 ${before.version} 回退到 ${plan.version}。`);
  await replaceProgram({root,before,status,stop,start,move},next=>{
    plan.stage(next);
    if((before.executionBackend==='headless'||before.configuredBackend==='headless')&&!existsSync(join(next,'src/server/headless-runtime.mjs')))throw Error('旧版不支持当前执行后端，已取消回退。');
    return plan;
  });
  console.log('[3/3] 回退完成，请重新打开菜单。网页模式请选 3 安装对应版本的脚本并刷新 AI Studio。');
}

async function replaceProgram({root,before,status,stop,start,move,git},stageFiles){
  const updates=updatesDirectory(root,{create:true,requireIdle:true});
  const id=randomUUID(),stage=join(updates,'stage-'+id),next=join(stage,'next'),backup=join(updates,'backup-'+id);
  mkdirSync(stage);let stopped=false,retain=false,gitActivated=false,completed=false;const installed=[],saved=[];
  try{
    const plan=stageFiles(next);
    if(!plan)return false;
    console.log('[2/3] 保存旧版并重启后台（配置保持不变）…');
    // A stop callback can stop PG and then fail while stopping a manager worker.
    // Restore the previous running service even if that callback only completes partly.
    git?.verify();
    stopped=true;await stop();
    plan.verify?.();
    mkdirSync(backup);
    // Never rename existing shared directories, including the app root.
    for(const name of plan.names){
      const old=programPath(root,name),fresh=programPath(next,name),savedPath=programPath(backup,name);
      mkdirSync(dirname(old),{recursive:true});
      if(existsSync(old)){mkdirSync(dirname(savedPath),{recursive:true});move(old,savedPath);saved.push(name);}
      if(existsSync(fresh)){move(fresh,old);installed.push(name);}
    }
    if(git){git.advance();gitActivated=true;}
    await start(before.mode==='lan');
    const live=await status();
    if(live.statusError||live.serviceVersion!==plan.version)throw Error('新版后台未按预期版本就绪。');
    try{
      completeBackup({root,backup,from:before.version,to:plan.version,git:!!git,names:plan.names});
      completed=true;
    }catch{console.log('旧程序文件已保留，但无法生成完整备份清单。此备份不参与回退或自动清理。');}
    console.log(git ? `MMDB ${plan.version} 已启动，当前 Git 提交为 ${git.revision.slice(0,12)}。` : `MMDB ${plan.version} 已启动，旧版保存在 ${backup}`);
  }catch(error){
    // After a successful fast-forward the new code and its built assets agree.
    // Keep that checkout retryable instead of rewinding the user's branch.
    if(gitActivated)throw Error(`源码已更新至 ${git.revision.slice(0,12)}，后台启动或检查失败：${error.message} 请处理提示后重新选 2。`);
    if(installed.length||saved.length){
      // Stop only a verified idle service before restoring files. Keep recovery
      // material if stopping or restoring fails; never overwrite a busy service.
      try{
        await stop();
        const failed=child(stage,join(stage,'failed'));mkdirSync(failed);
        for(const name of installed.reverse()){const target=child(failed,join(failed,name));mkdirSync(dirname(target),{recursive:true});move(child(root,join(root,name)),target);}
        for(const name of saved.reverse())move(child(backup,join(backup,name)),child(root,join(root,name)));
        if(before.running)await start(before.mode==='lan');
        console.log('更新未完成，已恢复原程序。');
      }catch(recovery){retain=true;throw Error(`${error.message} 恢复未完成：${recovery.message}；恢复文件保留在 ${stage} 和 ${backup}`);}
    }else if(stopped&&before.running){await start(before.mode==='lan');}
    throw error;
  }finally{if(!retain)rmSync(child(updates,stage),{recursive:true,force:true});}
  if(completed)try{
    const removed=cleanHistory(root);
    if(removed)console.log(`已按保留设置清理 ${removed} 份旧备份。`);
  }catch{console.log('版本已切换，备份清理未完成。请在「版本与备份」检查。');}
  return true;
}

// The displayed report is also the shareable report. Never include raw exception
// messages, command lines, addresses, account IDs, paths, credentials or content.
import {createInterface} from 'node:readline';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {lstatSync, readFileSync, mkdirSync, renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {managerLockState, unfinishedUpdate} from './manager-lock.mjs';
import {parseConfig} from '../src/server/config.mjs';

const version = value => typeof value === 'string' && /^(?:mmdb-)?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value)
  ? value.replace(/^mmdb-/,'') : '未知';
const regular = path => lstatSync(path,{throwIfNoEntry:false});
const lockAdvice = {
  free: '菜单可用',
  held: '另一个菜单操作尚未退出或无法确认状态，请稍后再试',
  unknown: '无法确认菜单锁的归属，已保留记录',
  stale: '发现已退出进程留下的菜单锁，可安全修复',
  interrupted: '检测到中断的更新，请保留原目录和 .updates 备份',
};
const errors = new Map([
  ['queue_timeout','排队超时，减少并发请求'],['queue_full','排队已满，请等待其他请求结束'],
  ['tool_not_used','模型未使用正文工具，请核对抗截断和结果封装选项'],
  ['upstream_first_byte_timeout','等待有效回复超时，请检查页面和网络'],
  ['upstream_connection_failed','上游连接失败，请检查网络和代理'],
  ['upstream_quota_exhausted','上游额度暂不可用'],['executor_disconnected','浏览器断连，请切回 AI Studio'],
  ['timeout','等待上游数据超时'],['request_deadline','达到请求总时限'],
  ['incomplete_tool_output','正文未完整交付，请检查输出预算和续写次数'],
]);

function receipt(context) {
  const path = join(context.root,'runtime.pid');
  const stat = regular(path);
  if (!stat) return {state:'absent'};
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32) return {state:'unknown'};
  const value = readFileSync(path,'utf8');
  const pid = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return {state:'unknown'};
  try {
    const processInfo = context.inspect(pid);
    if (processInfo && context.commandBelongsToRoot(processInfo,context.root)) return {state:'owned'};
    return {state:'stale',value,stat};
  } catch { return {state:'unknown'}; }
}

// Use the launcher's full validation without creating a first-run config or
// writing upgraded defaults to disk. Reject linked or unbounded input.
function validatedSettings(ctx) {
  const file=join(ctx.root,'config.json');
  const stat=regular(file);
  if (stat && (!stat.isFile() || stat.size>1024*1024)) throw Error('无法安全检查配置文件。');
  const config=parseConfig(stat ? readFileSync(file,'utf8') : '{}',ctx.env ?? {});
  const {port,apiKey}=ctx.settings();
  if (port!==config.port || apiKey!==config.apiKey) throw Error('配置已变化，请重新自检。');
  return config;
}

function recentFailure(root) {
  try {
    const file = join(root,'diagnostics.log');
    const stat = regular(file);
    if (!stat?.isFile() || stat.size > 512*1024) return;
    const [last] = JSON.parse(readFileSync(file,'utf8'));
    if (last.status === 'failed' && errors.has(last.errorCode)) {
      return '最近一次失败 · '+last.errorCode+' · '+errors.get(last.errorCode);
    }
  } catch {}
}

export async function diagnose(ctx) {
  const rows = [];
  const note = (ok,text) => rows.push((ok?'[通过] ':'[注意] ')+text);
  let fileVersion='未知';
  try { fileVersion=version(ctx.manifest().version); } catch {}
  note(fileVersion!=='未知','MEOW-FM '+fileVersion+' · Node.js '+process.versions.node+' · '+process.platform);
  const dependency = ctx.dependencyState(ctx.root);
  note(dependency.ready,dependency.ready ? '项目依赖已就绪' : '缺少匹配的依赖，请选「更多 → 6 → 1」修复');
  const lock = managerLockState(ctx.root);
  const staged=unfinishedUpdate(ctx.root);
  if (staged) note(false,lock.state==='held'||lock.state==='unknown'
    ?'更新进行中或无法确认状态，请等待操作完成':lockAdvice.interrupted);
  else note(lock.state==='free',lockAdvice[lock.state]);
  let config;
  try { config=validatedSettings(ctx); }
  catch { note(false,'本机配置不可读，请检查 config.json 的格式、端口、密钥、模型或超时设置'); return rows; }
  note(true,'本机配置可读 · '+(config.executionBackend==='headless'?'独立模式':'网页模式'));
  let info;
  try { info=await ctx.status(); } catch {}
  if (info?.running) {
    if (info.statusError) note(false,'进程存在，后台无响应或密钥不匹配，请先核对原启动窗口');
    else {
      const backendVersion=version(info.serviceVersion);
      note(backendVersion===fileVersion,'后台版本 '+backendVersion+(backendVersion!==fileVersion?' · 空闲时请重启后台':''));
      if (info.pending>0) note(false,'仍有请求进行中，请结束生成后再维护');
      if (info.executionBackend==='browser') {
        const script=version(info.executorVersion);
        if (!info.executorOnline) note(false,'网页脚本未连接，请在 AI Studio 点击 Meow。首次安装选 3');
        else {
          note(script===fileVersion,'网页脚本版本 '+script+(script!==fileVersion?' · 选 3 更新，再刷新 AI Studio':''));
          note(info.page?.state!=='unresponsive',info.page?.state==='unresponsive'?'页面未响应，请切回 AI Studio':'网页执行器已连接');
          note(info.catalogState==='ready',info.catalogState==='ready'?'模型目录已同步':'模型目录暂不可用，请在 Meow 面板刷新');
        }
      }
      const lan=info.connections;
      if (lan?.localOnly) note(true,'已选择仅本机使用');
      else if (lan?.available) {
        note(true,'局域网入口已启动');
        if (config.apiKey==='mmdb') note(false,'局域网仍使用默认密钥，建议在「更多 → 9」更换');
      } else note(false,'局域网入口未开启，如需手机连接请到「更多 → 9」选择网卡');
    }
  } else {
    let free;
    try { free=await ctx.loopbackPortFree(config.port); } catch {}
    const canStart=!staged && ['free','stale'].includes(lock.state);
    note(free===true,free===true?'本机端口空闲'+(canStart?'，选 1 启动':''):free===false?'端口已占用，请在原启动目录核对后台':'无法确认本机端口状态');
    let state;
    try { state=receipt(ctx).state; } catch { state='unknown'; }
    if (state==='stale' && free && canStart) note(false,'发现过期运行记录，可安全归档或直接选 1 启动');
    else if (state!=='absent') note(false,'暂时无法确认运行记录，已保留原文件');
  }
  const failure=recentFailure(ctx.root);
  if (failure) note(false,failure);
  return rows;
}

export async function repairLocal(ctx) {
  if (unfinishedUpdate(ctx.root)) throw Error(lockAdvice.interrupted);
  return ctx.locked(async()=>{
    const before=receipt(ctx);
    if (before.state!=='stale') return false;
    const server=createServer(socket=>socket.destroy());
    let port;
    try { ({port}=validatedSettings(ctx)); } catch { throw Error('配置不可读，已保留原运行记录。'); }
    await new Promise((resolve,reject)=>{
      server.once('error',()=>reject(Error('本机端口不可用，保留原运行记录。')));
      server.listen(port,'127.0.0.1',resolve);
    });
    try {
      const backups=join(ctx.root,'.updates');
      if (unfinishedUpdate(ctx.root)) throw Error(lockAdvice.interrupted);
      mkdirSync(backups,{recursive:true});
      const after=receipt(ctx);
      if (ctx.settings().port!==port || after.state!=='stale'||before.value!==after.value||before.stat.ino!==after.stat.ino||
          before.stat.dev!==after.stat.dev||before.stat.mtimeMs!==after.stat.mtimeMs) {
        throw Error('运行状态已变化，未移动记录。');
      }
      renameSync(join(ctx.root,'runtime.pid'),join(backups,'runtime-pid-'+randomUUID()+'.txt'));
      return true;
    } finally { await new Promise(resolve=>server.close(resolve)); }
  });
}

function copyReport(text) {
  const commands = process.platform==='win32' ? [['clip.exe']] :
    process.platform==='darwin' ? [['pbcopy']] :
      [['termux-clipboard-set'],['wl-copy'],['xclip','-selection','clipboard'],['xsel','--clipboard','--input']];
  return commands.some(([command,...args])=>{
    const input=Buffer.from(text,process.platform==='win32'?'utf16le':'utf8');
    const result=spawnSync(command,args,{input,windowsHide:true,timeout:3000,stdio:['pipe','ignore','ignore']});
    return result.status===0;
  });
}

export async function doctorMenu(ctx,{interactive=false,repair=false,input=process.stdin,print=console.log,copy=copyReport}={}) {
  const report=async()=>['MEOW-FM · 脱敏自检报告',...await diagnose(ctx)].join('\n');
  const summary=await report();
  print(summary);
  let choice=repair?'1':'';
  if (interactive && !repair) {
    print('1 修复遗留菜单锁并归档过期运行记录   2 复制脱敏报告   0 返回');
    const lines=createInterface({input,terminal:false});
    try { for await (const line of lines) { choice=line.trim(); break; } }
    finally { lines.close(); }
  }
  if (choice==='2') print(copy(summary)?'已复制自检报告。':'系统剪贴板不可用，请直接复制上方脱敏报告。');
  if (choice==='1') {
    const archived=await repairLocal(ctx);
    print(archived?'过期运行记录已备份至 .updates。':'菜单锁已检查，无需归档运行记录。');
    print(await report());
  }
  return summary;
}

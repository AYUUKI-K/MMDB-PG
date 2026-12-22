import {EXPERIMENT_DEFAULTS,EXPERIMENT_AVAILABILITY} from '../src/shared/experiments.js';
export function panelPreview(version, panel, floating, theme) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="require-trusted-types-for 'script'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>喵喵电波 · 面板预览</title>
  <style>
    @media(min-width:740px){body{padding-right:360px}}
    *{box-sizing:border-box}body{margin:0;background:#e9ede8;color:#29382e;font:15px/1.8 "Segoe UI","Microsoft YaHei",sans-serif}nav{padding:24px 32px;border-bottom:1px solid #d0d8cf;display:flex;gap:16px;align-items:center;flex-wrap:wrap}nav strong{margin-right:auto;font-size:14px}button{font:inherit;font-size:12px;color:#44584a;border:1px solid #c4cec3;padding:8px 16px;background:transparent;border-radius:6px;min-height:44px;cursor:pointer}button:hover{background:#dce5db}main{max-width:680px;padding:72px 32px;margin:auto}small{font-size:11px;letter-spacing:2px;color:#6d7c70}h1{font-family:Georgia,"Songti SC","SimSun",serif;font-weight:500;font-size:36px;line-height:1.5;margin:12px 0 40px}p{color:#66766a;margin:20px 0}.message{padding:24px;background:#f4f6f0;border-radius:12px}.message p{margin:12px 0 0}.composer{border:1px solid #c4cec3;border-radius:12px;color:#748076;margin-top:32px;padding:16px;font-size:13px}.caption{font-size:12px;max-width:480px} @media(max-width:600px){nav{padding:16px;gap:8px}nav strong{width:100%}main{padding:32px 24px}h1{font-size:28px}}
  </style><nav><strong>MMDB / 交互预览</strong><button id="idle">未激活</button><button id="ready">已就绪</button><button id="simulate">生成中</button><button id="failure">连接异常</button></nav><main><small>RP · READING SPACE</small><h1>连接在一旁，<br>故事在眼前。</h1><div class="message"><small>茶馆 · 演示对话</small><p>窗外的雨还没停。她将温热的茶盏推到你面前，顺手拨亮了桌边那一盏灯。</p><p>“不着急，慢慢说。”</p></div><div class="composer">写下你的下一句…</div><p class="caption">右侧面板可拖动、收起或移到独立悬浮窗。此页使用演示数据，不连接 Google，也不修改本地反代设置。</p></main>
  <script type="module">const MMDB_VERSION=${JSON.stringify(version)};${theme}\n${floating}\n${panel}
  let demoSettings=${JSON.stringify(EXPERIMENT_DEFAULTS)},wake=false;
  const features=()=>({settings:demoSettings,availability:${JSON.stringify(EXPERIMENT_AVAILABILITY)},busy:false});
  const models=['gemini-4-argon','gemini-4-neon','gemini-4-carbon','gemini-4-hydrogen','gemini-3.1-pro-preview'];
  let preferences={favorites:models.slice(0,2),favoritesOnly:false,regular:true,extended:true,hiddenEfforts:[]};
  let updatedAt=Date.now();
  function demoMenu(){
    const shown=preferences.favoritesOnly?preferences.favorites:models;
    const visibleCount=shown.reduce((count,id)=>{
      const levels=['low','medium','high'];
      if(/neon|hydrogen/.test(id))levels.push('xhigh');
      return count+1+levels.filter(level=>!preferences.hiddenEfforts.includes(level)).length;
    },0)*(Number(preferences.regular)+Number(preferences.extended));
    return {state:'ready',updatedAt,models,visibleCount,preferences};
  }
  const sampleTheme={version:1,scheme:'dark',values:{'--panel':'rgb(41,46,50)','--ink':'rgb(226,231,233)','--secondary':'rgb(162,175,184)','--muted':'rgb(162,175,184)','--line':'rgb(72,81,89)','--inset':'rgb(41,46,50)','--accent':'rgb(237,183,130)','--on-accent':'#202428','--panel-font':'"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif','--panel-radius':'26px','--control-radius':'12px'}};
  const ui=mountBridgePanel({
    activate:()=>{ui.update({activating:true,error:''});setTimeout(()=>{ui.update({activating:false,session:true,link:'connected',experiments:features(),modelMenu:demoMenu(),error:''});ui.addEvent('Meow · 会话已激活');},700);},
    reconnect:()=>{ui.update({link:'connected',error:'',experiments:features(),modelMenu:demoMenu()});ui.addEvent('已连接本地服务');},
    refreshCatalog:()=>{updatedAt=Date.now();ui.update({modelMenu:demoMenu()});ui.addEvent('预览：已刷新模型目录');},
    saveModelMenu:value=>{preferences=value;ui.update({modelMenu:demoMenu(),menuSaved:true});ui.addEvent('预览：模型列表仅保存在本页');},
    cancelGeneration:()=>{ui.update({busy:false,generation:null});ui.addEvent('预览：已停止本次生成');},
    saveKey:()=>{ui.update({error:''});ui.addEvent('预览：密钥未保存');},
    saveExperiments:settings=>{demoSettings={...demoSettings,...settings};ui.update({experiments:features()});},
    toggleWake:()=>ui.update({wake: wake=!wake}),
    setKeepAlive:enabled=>ui.update({keepAliveEnabled:enabled,keepAliveState:enabled?'active':'off'}),
    setAudioKeepAlive:enabled=>{ui.update({audioKeepAliveEnabled:enabled,audioKeepAliveState:enabled?'active':'off'});ui.addEvent('预览：仅演示静音播放状态');},
    resumeAudio:()=>ui.update({audioKeepAliveState:'active'})
  },{demo:true,themeMode:'tavern',tavernTheme:sampleTheme,experiments:features(),modelMenu:demoMenu(),link:'connected',session:true,requestCounts:{total:1,inputRead:0,answer:1,continuation:0,retry:0},requestTotals:{total:17},completed:12,elapsed:28,model:'pg-gemini-4-argon-抗截断',apiKey:'mmdb',keepAliveEnabled:true,keepAliveState:'active'});
  ui.addEvent('已连接本地服务');ui.addEvent('回复已送达 · 输入 320 / 输出 860 token');
  document.getElementById('idle').onclick=()=>ui.update({busy:false,session:false,link:'disconnected',modelMenu:null,model:null,elapsed:null,experiments:null,error:''});
  document.getElementById('ready').onclick=()=>ui.update({busy:false,session:true,link:'connected',modelMenu:demoMenu(),experiments:features(),error:''});
  document.getElementById('simulate').onclick=()=>ui.update({busy:true,session:true,link:'connected',phase:'streaming',elapsed:24,modelMenu:demoMenu(),generation:{bodyChars:682,thoughtChars:304,round:1,maxContinuations:2,lastUpstreamMs:22000},requestCounts:{total:2},experiments:features(),error:''});
  document.getElementById('failure').onclick=()=>{ui.update({busy:false,link:'disconnected',modelMenu:null,error:'无法连接本地服务，请确认启动窗口仍在运行。'});ui.addEvent('本地连接中断');};
  </script></html>`;
}

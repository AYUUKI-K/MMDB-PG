import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootBridge} from '../src/browser/bootstrap.js';

test('page hooks start while the document is loading, before DOMContentLoaded',()=>{
  let started=0;
  bootBridge(()=>started++,{readyState:'loading',documentElement:{}},()=>assert.fail('must not defer hooks'));
  assert.equal(started,1);
});

test('document-start without a root waits only for the root and starts once',()=>{
  const documentNode={readyState:'loading',documentElement:null};let started=0;const pending=[];
  bootBridge(()=>started++,documentNode,callback=>pending.push(callback));
  assert.equal(started,0);assert.equal(pending.length,1);
  documentNode.documentElement={};pending.shift()();
  assert.equal(started,1);assert.equal(pending.length,0);
});

// Only the DOM surface used during startup; run the built browser code itself.
function browser({mobile=false}={}) {
  class Element extends EventTarget {
    constructor(tag,ownerDocument){
      super();Object.assign(this,{tag,ownerDocument,children:[],attributes:{},dataset:{},style:{setProperty(){},removeProperty(){}},classList:{toggle(){}}});
    }
    setAttribute(name,value){this.attributes[name]=value;}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(...nodes){this.children=nodes;}
    focus(){this.ownerDocument.activeElement=this;}
    attachShadow(){return this.shadowRoot=new Element('shadow',this.ownerDocument);}
    find(match){for(const child of this.children){if(match(child))return child;const found=child.find(match);if(found)return found;}return null;}
    getElementById(id){return this.find(node=>node.attributes.id===id);}
    querySelector(selector){return this.find(node=>selector.startsWith('.')?node.attributes.class?.split(' ').includes(selector.slice(1)):selector==='button[type=submit]'?node.tag==='button'&&node.attributes.type==='submit':node.tag===selector);}
    getBoundingClientRect(){return {width:336,height:580,left:0,top:0};}
  }
  const document=Object.assign(new EventTarget(),{visibilityState:'visible'});
  document.createElement=tag=>new Element(tag,document);
  document.createElementNS=(namespaceURI,tag)=>Object.assign(document.createElement(tag),{namespaceURI});
  document.createTextNode=text=>Object.assign(document.createElement('#text'),{textContent:text});
  document.documentElement=document.createElement('html');
  document.querySelector=selector=>document.documentElement.querySelector(selector);
  const controls=new Map(['idle','ready','simulate','failure'].map(id=>[id,document.createElement('button')]));
  document.getElementById=id=>controls.get(id);
  const location={hostname:'aistudio.google.com',href:'https://aistudio.google.com/prompts/new_chat'};
  const navigator={userAgent:mobile?'Android Mobile':'Windows',maxTouchPoints:mobile?1:0};
  const window=Object.assign(new EventTarget(),{document,location,navigator,innerWidth:mobile?390:1280,innerHeight:800,matchMedia:()=>({matches:mobile}),fetch:()=>assert.fail('startup must not contact Google')});
  document.defaultView=window;
  const errors=[];
  class WebSocket { readyState=0; }
  const context=vm.createContext({document,window,location,navigator,URL,WebSocket,CSS:{supports:()=>true},console:{error:(...args)=>errors.push(args.map(String).join(' '))},setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,clearInterval(){}});
  return {document,controls,context,errors};
}

for(const mobile of [false,true])test(`built userscript starts with default settings on ${mobile?'mobile':'desktop'}`,()=>{
  const f=browser({mobile});
  vm.runInContext(readFileSync(new URL('../dist/local-pg.user.js',import.meta.url),'utf8'),f.context);
  assert.deepEqual(f.errors,[],'bootstrap must not report a startup failure');
  const panel=f.document.querySelector('mmdb-local-bridge').shadowRoot;
  assert.equal(panel.getElementById('headline').textContent,'等待激活');
  assert.equal(panel.getElementById('inputReadScope').value,'turn');
  assert.equal(panel.getElementById('completeToolOutput').checked,true);
  assert.equal(panel.getElementById('inputRead').checked,false);
  assert.equal(panel.getElementById('outputEnvelope').value,'off');
});

for(const mode of ['throw','reject'])test(`mobile userscript mounts when legacy storage cleanup fails (${mode})`,async()=>{
  const f=browser({mobile:true}),removed=[];
  f.context.GM_deleteValue=key=>{
    removed.push(key);
    const error=Error('Error invoking GM_deleteValue: Java exception was raised during method invocation');
    if(mode==='throw')throw error;
    return Promise.reject(error);
  };
  vm.runInContext(readFileSync(new URL('../dist/local-pg.user.js',import.meta.url),'utf8'),f.context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(removed,['mmdb.accountEmails']);
  assert.deepEqual(f.errors,[]);
  assert.equal(f.document.querySelector('mmdb-local-bridge').shadowRoot.getElementById('headline').textContent,'等待激活');
});

function preview(mobile=false){
  const f=browser({mobile});
  const html=readFileSync(new URL('../dist/preview.html',import.meta.url),'utf8');
  const script=html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  vm.runInContext(script.replace(/^export /gm,''),f.context);
  const panel=f.document.querySelector('mmdb-local-bridge').shadowRoot;
  return {...f,panel,el:id=>panel.getElementById(id)};
}

test('built preview runs without source imports and renders disconnected defaults',()=>{
  const f=preview(),panel=f.panel;
  assert.equal(panel.getElementById('headline').textContent,'可以开始 RP');
  f.controls.get('idle').onclick();
  assert.equal(panel.getElementById('headline').textContent,'等待激活');
  assert.equal(panel.getElementById('inputReadScope').value,'turn');
  assert.equal(panel.getElementById('completeToolOutput').checked,true);
  assert.equal(panel.getElementById('completeToolOutput').disabled,true);
});

for(const mobile of [false,true])test(`preview edits favorites, order and visibility, then shows stoppable progress on ${mobile?'mobile':'desktop'}`,()=>{
  const f=preview(mobile),el=f.el;
  const click=id=>el(id).onclick();
  const rows=()=>el('modelRows').children;
  el('modelMenu').open=true;el('modelMenu').ontoggle();
  assert.match(el('menuSummary').textContent,/已同步/);
  assert.match(el('catalogFeedback').textContent,/上次成功/);
  assert.equal(rows().length,5);
  assert.equal(rows()[0].dataset.model,'gemini-4-argon');
  rows()[1].children[1].onclick();
  assert.equal(rows()[0].dataset.model,'gemini-4-neon');
  el('modelSearch').value='carbon';el('modelSearch').oninput();
  assert.equal(rows().length,1);
  rows()[0].children[0].onclick();
  assert.match(el('favoriteCount').textContent,/3/);
  el('modelSearch').value='';el('modelSearch').oninput();
  click('favoritesOnly');click('regular');click('extended');
  assert.equal(el('saveMenu').disabled,true);
  assert.match(el('menuFeedback').textContent,/至少/);
  click('regular');click('toggleEfforts');
  assert.equal(el('high').attributes['aria-pressed'],'false');
  click('high');
  assert.equal(el('high').attributes['aria-pressed'],'true');
  assert.equal(el('saveMenu').disabled,false);
  click('refreshCatalog'); // Refresh must preserve an unsaved draft.
  assert.equal(rows()[0].dataset.model,'gemini-4-neon');
  click('saveMenu');
  assert.equal(el('saveMenu').disabled,true);
  assert.match(el('menuSummary').textContent,/6 项/);
  click('defaultMenu');click('undoMenu');
  assert.equal(rows()[0].dataset.model,'gemini-4-neon');
  assert.equal(el('extended').attributes['aria-pressed'],'false');
  f.controls.get('simulate').onclick();
  assert.equal(el('live').hidden,false);
  assert.equal(el('bodyChars').textContent,'682');
  assert.equal(el('thoughtChars').textContent,'304');
  assert.equal(el('rounds').textContent,'1 / 2');
  assert.equal(el('requestCount').textContent,'2');
  assert.match(el('upstreamAge').textContent,/2 秒前/);
  click('cancelGeneration');
  assert.equal(el('live').hidden,true);
  f.controls.get('idle').onclick();
  assert.equal(el('modelControls').hidden,true);
  assert.equal(rows().length,0);
});

test('a rejected menu save preserves the draft and stale favorites remain removable',()=>{
  const {el,context}=preview();
  el('modelMenu').open=true;el('modelMenu').ontoggle();
  vm.runInContext(`const staleMenu={...demoMenu(),state:'stale',fallback:true,models:Array.from({length:100},(_,i)=>'example-'+i)};
    ui.update({modelMenu:staleMenu,catalogError:'目录解析失败'});`,context);
  assert.match(el('catalogFeedback').textContent,/已过期.*目录解析失败.*备用列表/);
  const rows=()=>el('modelRows').children;
  assert.equal(rows().length,40);
  el('modelMore').onclick();
  assert.equal(rows().length,80);
  assert.match(rows()[0].children[0].children[1].textContent,/暂不可用/);
  rows()[0].children[0].onclick();
  assert.equal(rows()[0].dataset.model,'gemini-4-neon');
  vm.runInContext('ui.update({menuSaving:true});',context);
  assert.equal(el('saveMenu').disabled,true);
  assert.equal(rows()[0].children[0].disabled,true);
  vm.runInContext(`ui.update({modelMenu:{...staleMenu},menuSaved:false,menuSaving:false,menuError:'写入失败'});`,context);
  assert.equal(el('menuFeedback').textContent,'写入失败');
  assert.equal(el('saveMenu').disabled,false);
  assert.equal(rows()[0].dataset.model,'gemini-4-neon');
  el('undoMenu').onclick();
  assert.equal(rows()[0].dataset.model,'gemini-4-argon');
  vm.runInContext("ui.update({link:'connected',modelMenu:null});",context);
  assert.equal(el('modelControls').hidden,true);
  assert.match(el('catalogFeedback').textContent,/更新本地后台/);
});

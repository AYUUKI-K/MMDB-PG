import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {normalizeModel} from './protocol.mjs';
import {modelPreferences} from './capabilities.mjs';
import {appRoot} from './paths.mjs';
import {EXPERIMENT_DEFAULTS,experimentSettings} from '../shared/experiments.js';
const olderDefaultModels=['gemini-4-argon','gemini-3.8-flash','gemini-3.1-pro-preview','gemini-3.5-flash-lite','gemini-3.6-flash','gemini-3.1-flash-lite','gemini-3-flash-preview'];
const hydrogenDefaultModels=['gemini-4-argon','gemini-4-hydrogen',...olderDefaultModels.slice(1)];
export const defaults = Object.freeze({port:8765,apiKey:'mmdb',timeoutMs:180000,toolFirstByteTimeoutMs:1000000,queueTimeoutMs:120000,maxRequestMs:1800000,streamKeepAliveMs:15000,maxContinuations:2,...EXPERIMENT_DEFAULTS,toolPromptStyle:'legacy',models:['gemini-4-argon','gemini-4-hydrogen','gemini-4-neon',...olderDefaultModels.slice(1)]});
export function readConfig(file = new URL('config.json',appRoot), env = process.env) {
  if(!existsSync(file))writeFileSync(file,JSON.stringify(defaults,null,2)+'\n');
  return parseConfig(readFileSync(file,'utf8'),env);
}
export function parseConfig(text,env = process.env) {
  const saved=JSON.parse(text.replace(/^\uFEFF/,''));
  if (!saved || typeof saved!=='object' || Array.isArray(saved))throw Error('config.json 必须是对象');
  const config={...defaults,...saved};
  // Upgrade exact historical defaults in memory, preserving curated lists on disk.
  if(Array.isArray(saved.models)){
    const matchesSaved=previous=>previous.length===saved.models.length&&previous.every((model,index)=>model===saved.models[index]);
    if([olderDefaultModels,hydrogenDefaultModels].some(matchesSaved))config.models=[...defaults.models];
  }
  config.executionBackend??='browser';
  if(!['browser','headless'].includes(config.executionBackend))throw Error('executionBackend 必须为 browser 或 headless');
  delete config.accountCooldownMs; // Retired setting: old configs still load.
  // 1.2.x persisted this name for the user-tail contract. Keep existing installs loadable.
  if(config.toolPromptStyle==='tail-user')config.toolPromptStyle='legacy';
  if(env.MMDB_PORT)config.port=Number(env.MMDB_PORT);
  if(env.MMDB_API_KEY)config.apiKey=env.MMDB_API_KEY;
  if(!Number.isInteger(config.port)||config.port<1||config.port>65535)throw Error('port 必须为 1–65535 的整数');
  if(typeof config.apiKey!=='string'||config.apiKey.trim()!==config.apiKey||config.apiKey.length<4)throw Error('apiKey 至少 4 个字符，且不能含首尾空格');
  if(!Number.isInteger(config.timeoutMs)||config.timeoutMs<100||config.timeoutMs>7200000)throw Error('timeoutMs 必须为 100–7200000 毫秒的整数');
  for(const key of ['queueTimeoutMs','maxRequestMs'])if(!Number.isInteger(config[key])||config[key]<100||config[key]>7200000)throw Error(`${key} 必须为 100–7200000 毫秒`);
  experimentSettings(Object.fromEntries(Object.keys(EXPERIMENT_DEFAULTS).map(key=>[key,config[key]])));
  if(!Number.isInteger(config.toolFirstByteTimeoutMs)||config.toolFirstByteTimeoutMs<100||config.toolFirstByteTimeoutMs>3600000)throw Error('toolFirstByteTimeoutMs 必须为 100–3600000 毫秒');
  if(!Number.isInteger(config.streamKeepAliveMs)||config.streamKeepAliveMs<1000||config.streamKeepAliveMs>60000)throw Error('streamKeepAliveMs 必须为 1000–60000 毫秒');
  if(!Number.isInteger(config.maxContinuations)||config.maxContinuations<0||config.maxContinuations>5)throw Error('maxContinuations 必须为 0–5 的整数');
  if(!['legacy','compact'].includes(config.toolPromptStyle))throw Error('toolPromptStyle 必须为 legacy 或 compact');
  if(!Array.isArray(config.models)||!config.models.length)throw Error('models 不能为空');
  config.models=[...new Set(config.models.map(normalizeModel))];
  if(config.modelPreferences!==undefined)config.modelPreferences=modelPreferences(config.modelPreferences);
  return config;
}
function saveFields(fields,file) {
  const path=file instanceof URL?fileURLToPath(file):file;
  // Read again on every save so unrelated user edits and credentials survive.
  const current=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
  Object.assign(current,fields);
  const temp=path+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify(current,null,2)+'\n',{flag:'wx',mode:0o600});
  try { renameSync(temp,path); } catch(error) { unlinkSync(temp); throw error; }
}
export function saveExperimentalConfig(settings,file=new URL('config.json',appRoot)) {
  experimentSettings(settings);
  saveFields(Object.fromEntries(Object.keys(EXPERIMENT_DEFAULTS).filter(key=>Object.hasOwn(settings,key)).map(key=>[key,settings[key]])),file);
}
export function saveModelPreferences(settings,file=new URL('config.json',appRoot)) {
  saveFields({modelPreferences:modelPreferences(settings)},file);
}

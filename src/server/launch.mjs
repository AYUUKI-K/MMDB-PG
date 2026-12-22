import {readFileSync, writeFileSync, unlinkSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {MMDB_VERSION} from '../shared/version.js';
import {createRelay} from './server.mjs';
import {readConfig, saveExperimentalConfig, saveModelPreferences} from './config.mjs';
import {createLANGateway, privateIPv4, privateCIDR, inCIDR} from './lan-gateway.mjs';
import {ensureRuntime} from './headless-runtime.mjs';
import {lanSettings} from './lan-settings.mjs';
import {appRoot as root} from './paths.mjs';
export {chooseLAN} from './lan-address.mjs';
export {lanSettings};

const localOnly = {available: false, localOnly: true, message: '已设为仅本机使用。需要手机连接时，请在「更多 → 9 局域网与密钥」选择网卡。'};
const addressChanged = '原局域网地址已失效，可能已更换网络。选 1 重新选择本机网卡，或在「更多 → 9 局域网与密钥」改为仅本机。';

export async function startServices(config, lan, {
  optionalLAN = false, resolveLAN = () => lan, saveLAN = () => {}, saveLocalOnly = () => {},
  addressPresent = () => true, onLANError = () => {}, gatewayFactory = createLANGateway,
} = {}) {
  if (config.executionBackend === 'headless' && !config.headless) await ensureRuntime();
  let gateway, gatewayConfig, closing = false, lanState = {available: false};
  let queue = Promise.resolve();
  // Serialize user choices with automatic checks. A disable queued during bind
  // must take effect after the bind, not inherit its successful result.
  function schedule(action) {
    const task = queue.then(() => {
      if (closing) throw Error('后台正在停止');
      return action();
    });
    queue = task.catch(() => {});
    return task;
  }
  function detach() {
    const old = gateway;
    gateway = gatewayConfig = undefined;
    old?.close();
    old?.closeAllConnections();
  }
  function connectionStatus() {
    if (gateway && (!gateway.listening || !addressPresent(lanState.address))) {
      detach();
      lanState = {available: false, needsAddress: true, message: addressChanged};
    }
    return {...lanState};
  }
  const disableLAN = () => schedule(() => {
    saveLocalOnly();
    detach();
    lanState = localOnly;
    return {...lanState};
  });
  const ensureLAN = selection => schedule(async () => {
    const reconfigure = selection !== undefined;
    const current = connectionStatus();
    if (current.available && !reconfigure) return current;
    try {
      const candidate = await resolveLAN(selection, {reconfigure});
      if (closing) throw Error('后台正在停止');
      if (!candidate) return {...lanState};
      if (candidate.localOnly === true) {
        lanState = localOnly;
        return {...lanState};
      }
      const {address, port, allowedCIDR} = candidate;
      const upstreamPort = relay.server.address().port;
      if (!privateIPv4(address) || !privateCIDR(allowedCIDR) || !inCIDR(address, allowedCIDR) ||
          !Number.isInteger(port) || port < 1 || port > 65535 || port === upstreamPort) {
        throw Error('lan-config.json 的私网地址、私有网段或端口无效。');
      }
      if (!addressPresent(address)) throw Object.assign(Error(addressChanged), {code: 'EADDRNOTAVAIL'});
      if (current.available && address === current.address && port === current.port) {
        saveLAN(candidate, {reconfigure});
        gatewayConfig.allowedCIDR = allowedCIDR;
      } else {
        const nextConfig = {...candidate, upstreamPort, apiKey: config.apiKey};
        const next = gatewayFactory(nextConfig);
        try {
          next.listen(port, address);
          await once(next, 'listening');
          if (closing) throw Error('后台正在停止');
          // Leave both the working listener and the previous settings intact
          // until the replacement can listen and its settings have been saved.
          saveLAN(candidate, {reconfigure});
        } catch (error) {
          next.close();
          throw error;
        }
        detach();
        gateway = next;
        gatewayConfig = nextConfig;
      }
      lanState = {available: true, address, port};
    } catch (error) {
      const waiting = error.code === 'LAN_ADDRESS_REQUIRED';
      const wrongAddress = error.code === 'EADDRNOTAVAIL';
      let message = error.message;
      if (wrongAddress) message = reconfigure ? '这个地址不属于当前设备，请核对网络设置中的 IPv4。' : addressChanged;
      else if (!waiting) message = '局域网入口启动失败：' + error.message;
      if (current.available) message += ' 原手机入口保持运行。';
      const failed = {available: false, needsAddress: waiting || wrongAddress, message};
      if (!current.available && !current.localOnly) lanState = failed;
      if (!waiting && !wrongAddress) onLANError(error);
      if (!optionalLAN) throw error;
      return failed;
    }
    return {...lanState};
  });
  const relay = createRelay({...config, ensureLAN, disableLAN, connectionStatus});
  const close = () => {
    closing = true;
    detach();
    relay.server.closeAllConnections();
    relay.close();
  };
  try {
    relay.server.listen(config.port, '127.0.0.1');
    await once(relay.server, 'listening');
    await ensureLAN();
    return {relay, get gateway() { return gateway; }, get connections() { return connectionStatus(); }, ensureLAN, disableLAN, close};
  } catch (error) {
    close();
    throw error;
  }
}
export async function main(){
  const pidFile=new URL('runtime.pid',root);
  let services;
  try {
    const config=readConfig();
    services=await startServices({...config,persistExperiments:saveExperimentalConfig,persistModelPreferences:saveModelPreferences,diagnosticsPath:fileURLToPath(new URL('diagnostics.log',root))},undefined,{optionalLAN:true,...lanSettings(new URL('lan-config.json',root)),onLANError:error=>console.warn(`手机入口暂不可用，本机继续运行：${error.message}`)});
    writeFileSync(pidFile,String(process.pid));
    const keyHint = process.env.MMDB_API_KEY ? '密钥由 MMDB_API_KEY 指定' :
      config.apiKey === 'mmdb' ? '默认密钥：mmdb' : '自定义密钥见 config.json 的 apiKey';
    console.log(`MEOW-FM v${MMDB_VERSION} · 喵喵电波\n${config.executionBackend==='headless'?'账号管理：更多 → 独立模式与账号管理':`安装脚本：http://127.0.0.1:${config.port}/local-pg.user.js`}\n本机酒馆：http://127.0.0.1:${config.port}/v1\n${keyHint}`);
    const lan=services.connections;
    if(lan.available)console.log(`手机酒馆：http://${lan.address}:${lan.port}/v1`);
    else if(lan.needsAddress||lan.localOnly)console.log(lan.message);
    console.log(config.executionBackend==='headless'?'独立运行时模式，无需保持 AI Studio 页面；更多 → 停止后台，独立运行时与凭证保留。':process.argv.includes('--background')?'后台运行中，退出菜单不会停止；更多 → 停止后台。AI Studio 页面仍需保持打开。':'保持此窗口和 AI Studio 页面运行；Ctrl+C 停止。');
    for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>services.close());
    process.once('exit',()=>{try{if(readFileSync(pidFile,'utf8')===String(process.pid))unlinkSync(pidFile);}catch{}});
  } catch(error){services?.close();console.error(`启动失败：${error.message}`);process.exitCode=1;}
}

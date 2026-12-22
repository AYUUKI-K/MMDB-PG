import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {lanSettings} from '../src/server/lan-settings.mjs';
import {guideLAN} from './lan-menu.mjs';
import {phoneURL, renderPhoneQR} from './lan-qr.mjs';

function readConfigText(file) {
  const entry = lstatSync(file, {throwIfNoEntry: false});
  if (!entry) return;
  if (!entry.isFile()) throw Error('config.json 必须是普通文件，未更改密钥。');
  return readFileSync(file, 'utf8');
}

function keySettings(text) {
  const settings = text === undefined ? {} : JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw Error('config.json 的格式无效，未更改密钥。');
  }
  return settings;
}

async function whileStopped(port, save) {
  // A missing PID file does not prove the relay is stopped. Reserve its port
  // during the write to prevent a concurrent launch using the previous key.
  const listener = createServer(socket => socket.destroy());
  try {
    listener.listen(port, '127.0.0.1');
    await once(listener, 'listening');
  } catch {
    throw Error('无法独占本机端口 ' + port + '，请确认原后台已停止。本次未修改设置。');
  }
  try { save(); }
  finally { await new Promise(resolve => listener.close(resolve)); }
}

function replaceKey(file, original) {
  if (readConfigText(file) !== original) throw Error('配置在确认期间已变更，请重新确认。');
  const settings = keySettings(original);
  settings.apiKey = randomBytes(32).toString('base64url');
  // Also ignored by Git if a power loss interrupts the atomic replacement.
  const temp = file + '.manager-tmp';
  writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
  try { renameSync(temp, file); }
  catch (error) { unlinkSync(temp); throw error; }
}

function requireIdle(info) {
  if (info.statusError) throw Error('后台状态暂不可读，未修改设置。请在原启动目录检查后台。');
  if (info.pending > 0) throw Error('当前有生成或验证任务，请结束后再修改设置。');
}

// One action per invocation, matching the parent terminal menu's return prompt.
export async function lanMenu({root, env = process.env, status, enableLAN, disableLAN, locked}, {
  input = process.stdin, print = console.log, interfaces,
} = {}) {
  const file = join(root, 'config.json');
  const saved = lanSettings(join(root, 'lan-config.json'));
  const initial = await status();
  const phone = initial.connections;
  const onlyLocal = initial.running ? phone?.localOnly : saved.isLocalOnly();
  print('局域网与密钥');
  print(onlyLocal ? '当前设置为仅本机使用。' : !initial.running ? '后台未启动。' :
    phone?.available ? '手机地址 ' + phoneURL(phone) : phone?.message ?? '手机入口未就绪。');
  print('只在可信的家庭网络启用手机入口。更换网络后请重新核对地址。');
  print('  1  仅本机使用（记住设置）\n  2  选择或更换网卡，启用手机入口\n  3  手机地址二维码（不含密钥）\n  4  生成并保存随机 API Key\n  0  返回');
  const inputLines = createInterface({input, terminal: false, crlfDelay: Infinity});
  const lines = inputLines[Symbol.asyncIterator]();
  const read = async () => (await lines.next()).value?.trim();
  try {
    const choice = await read();
    if (!choice || choice === '0') return;
    if (choice === '1') {
      await locked(async () => {
        const info = await status();
        requireIdle(info);
        if (info.running) {
          const result = await disableLAN();
          if (!result?.localOnly || result.available) throw Error('未能确认手机入口已关闭，请检查后台版本。');
        } else {
          await whileStopped(info.port, saved.saveLocalOnly);
        }
      });
      print('已设为仅本机使用，重启后仍然生效。要恢复手机入口，回到这里选 2。');
      return;
    }
    if (choice === '2' || choice === '3') {
      if (!initial.running || initial.statusError || !phone) {
        throw Error('请先回主菜单选 1 启动后台，确认版本和状态后重试。');
      }
      if (choice === '3') {
        if (!phone.available) throw Error('手机入口尚未启用，请在「局域网与密钥」选 2 设置。');
        print(renderPhoneQR(phone, !('NO_COLOR' in env)));
        print('扫码后复制地址填入手机酒馆，密钥另填。二维码仅包含 ' + phoneURL(phone));
        return;
      }
      requireIdle(initial);
      await guideLAN(address => locked(async () => {
        const info = await status();
        requireIdle(info);
        if (!info.running || info.pid !== initial.pid) throw Error('后台已变化，请重新选择网卡。');
        return enableLAN(address);
      }), {lines, print, interfaces, manual: true});
      return;
    }
    if (choice !== '4') throw Error('请输入菜单中的编号。');
    if (env.MMDB_API_KEY) throw Error('当前密钥由环境变量 MMDB_API_KEY 指定，本次未修改文件。');
    if (initial.running) throw Error('请先结束生成，选择「更多 → 停止后台」，再回来生成密钥。');
    const original = readConfigText(file);
    const prior = keySettings(original).apiKey ?? 'mmdb';
    print(prior === 'mmdb' ? '将替换默认密钥。' : '已有自定义密钥，继续会使原密钥失效。');
    print('本机和手机共用密钥。保存后需更新所有客户端和 Meow 面板的密钥。');
    print('输入 RESET 并回车确认更换，其他输入取消。');
    if (await read() !== 'RESET') {
      print('已取消，密钥保持不变。');
      return;
    }
    await locked(async () => {
      const info = await status();
      requireIdle(info);
      if (info.running) throw Error('后台已启动，未修改密钥。');
      await whileStopped(info.port, () => replaceKey(file, original));
    });
    print('随机密钥已保存到本目录 config.json 的 apiKey。请勿分享该文件或截图。');
    print('回主菜单选 1 启动，更新本机和手机酒馆的密钥。网页模式请在 Meow 的「连接设置」中保存新密钥。');
  } finally {
    inputLines.close();
  }
}

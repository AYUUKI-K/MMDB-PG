import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {WebSocket} from 'ws';
import {lanSettings, startServices} from '../src/server/launch.mjs';
import {createLANGateway} from '../src/server/lan-gateway.mjs';
import {createManager} from '../tools/portable-manager.mjs';
import {phoneURL, phoneQR, renderPhoneQR} from '../tools/lan-qr.mjs';
import {lanMenu} from '../tools/lan-settings.mjs';

const apiKey = 'test-private-key';
const auth = {Authorization: 'Bearer ' + apiKey};
const config = {apiKey, port: 0, models: ['gemini-test'], timeoutMs: 2500};
const wifi = '192.168.10.20', ethernet = '192.168.20.30';
const adapters = (...addresses) => ({test: addresses.map(address =>
  ({family: 'IPv4', internal: false, address, cidr: address + '/24'}))});

function files(t) {
  const root = mkdtempSync(join(tmpdir(), 'mmdb-lan-settings-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  writeFileSync(join(root, 'package.json'), '{"name":"mmdb-pg","version":"2.1.1"}');
  return {root, file: join(root, 'lan-config.json'), core: join(root, 'config.json')};
}

// Model arbitrary network adapters without opening a port outside loopback.
function loopbackGateway(options, bindPort = 0) {
  const server = createLANGateway({...options, address: '127.0.0.1', allowedCIDR: '127.0.0.1/32'});
  const listen = server.listen.bind(server);
  server.listen = () => listen(bindPort, '127.0.0.1');
  return server;
}

function menu(input, output = [], interfaces = adapters(wifi, ethernet)) {
  return {input: Readable.from([input]), print: text => output.push(text), interfaces};
}

test('LAN changes require a local authenticated idle caller, resist gateway access and remember local only', async t => {
  const {root, file} = files(t);
  const options = {optionalLAN: true, ...lanSettings(file, () => adapters(wifi)), gatewayFactory: loopbackGateway};
  const service = await startServices(config, null, options);
  t.after(() => service.close());
  const port = service.relay.server.address().port;
  const base = 'http://127.0.0.1:' + port;
  const phone = 'http://127.0.0.1:' + service.gateway.address().port;
  const post = (url, headers = auth) => fetch(url, {method: 'POST', headers});
  const original = readFileSync(file, 'utf8');
  assert.equal((await fetch(phone + '/v1/models', {headers: auth})).status, 200);
  for (const path of ['/v1/lan/disable', '/v1/lan/enable?address=' + ethernet]) {
    assert.equal((await post(phone + path)).status, 404);
    assert.equal((await post(base + path, {})).status, 401);
    assert.equal((await post(base + path, {...auth, Origin: 'https://aistudio.google.com'})).status, 403);
  }
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/api/build/ws', {origin: 'https://aistudio.google.com'});
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send(JSON.stringify({type: 'register', executorType: 'playground', apiKey}));
  await once(ws, 'message');
  const dispatched = once(ws, 'message', {signal: AbortSignal.timeout(2500)});
  const generation = fetch(phone + '/v1/chat/completions', {
    method: 'POST', headers: {...auth, 'Content-Type': 'application/json'},
    body: JSON.stringify({model: 'pg-gemini-test', messages: [{role: 'user', content: 'test'}]}),
  });
  await dispatched;
  assert.equal((await post(base + '/v1/lan/disable')).status, 409);
  assert.equal((await post(base + '/v1/lan/enable?address=' + ethernet)).status, 409);
  assert.equal(readFileSync(file, 'utf8'), original);
  ws.terminate();
  await (await generation).text();
  writeFileSync(join(root, 'runtime.pid'), String(process.pid));
  const manager = createManager({root, env: {MMDB_API_KEY: apiKey, MMDB_PORT: String(port)},
    inspect: () => ({executable: process.execPath, args: [process.execPath, join(root, 'launch.mjs')]})});
  const output = [];
  await manager.lanSettings(menu('3\n', output));
  assert.match(output.join('\n'), /192\.168\.10\.20:8766\/v1/);
  assert(!output.join('\n').includes(apiKey));
  await manager.lanSettings(menu('1\n'));
  assert.equal(service.gateway, undefined);
  assert.equal(service.connections.localOnly, true);
  assert.equal((await service.ensureLAN()).localOnly, true);
  assert.equal((await fetch(base + '/health')).status, 200);
  const restarted = await startServices(config, null, options);
  t.after(() => restarted.close());
  assert.equal(restarted.connections.localOnly, true);
  assert.equal(restarted.gateway, undefined);
  await manager.lanSettings(menu('2\n1\n'));
  assert.equal(service.connections.address, wifi);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).localOnly, undefined);
});

test('changing networks requires a fresh choice and only commits a successfully bound address', async t => {
  const {file} = files(t);
  const original = JSON.stringify({address: wifi, port: 18766, allowedCIDR: '192.168.10.0/25'});
  writeFileSync(file, original);
  const busy = createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  let rows = adapters(wifi, ethernet), blocked = true;
  const service = await startServices(config, null, {
    optionalLAN: true, ...lanSettings(file, () => rows),
    gatewayFactory: options => loopbackGateway(options, blocked && options.address === ethernet ? busy.address().port : 0),
  });
  t.after(() => service.close());
  const first = service.gateway;
  assert.equal(service.connections.address, wifi);
  assert.equal((await service.ensureLAN(ethernet)).available, false);
  assert.equal(service.gateway, first);
  assert.equal(service.connections.address, wifi);
  rows = adapters(ethernet);
  assert.equal(service.connections.needsAddress, true);
  assert.equal(first.listening, false);
  assert.equal((await service.ensureLAN()).needsAddress, true);
  assert.equal((await service.ensureLAN(ethernet)).available, false);
  assert.equal(readFileSync(file, 'utf8'), original);
  blocked = false;
  const moved = await service.ensureLAN(ethernet);
  assert.deepEqual(moved, {available: true, address: ethernet, port: 18766});
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {address: ethernet, port: 18766, allowedCIDR: '192.168.20.0/24'});
  const second = service.gateway;
  await service.ensureLAN(ethernet + '/25');
  assert.equal(service.gateway, second);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).allowedCIDR, '192.168.20.0/25');
  rows = adapters(wifi, ethernet);
  await Promise.all([service.ensureLAN(wifi), service.disableLAN()]);
  assert.equal(service.connections.localOnly, true);
  assert.equal(second.listening, false);
});

test('menu may opt out before any launch without creating or altering an API key', async t => {
  const {root, file, core} = files(t);
  const dependencies = {root, env: {}, status: async () => ({running: false, port: 0}), locked: fn => fn()};
  await lanMenu(dependencies, menu('1\n'));
  assert.deepEqual(JSON.parse(readFileSync(file)), {localOnly: true});
  assert.equal(existsSync(core), false);
  await lanMenu(dependencies, menu('4\n\n'));
  assert.equal(existsSync(core), false);
  const output = [];
  await lanMenu(dependencies, menu('4\nRESET\n', output));
  const {apiKey: key} = JSON.parse(readFileSync(core));
  assert.match(key, /^[a-zA-Z0-9_-]{43}$/);
  assert(!output.join('\n').includes(key));
});

test('existing keys require explicit confirmation, exclusive loopback and a stable, stopped configuration', async t => {
  const {root, core} = files(t);
  const original = {apiKey, port: 12888, models: ['kept']};
  writeFileSync(core, JSON.stringify(original));
  const output = [];
  const run = (override, choice = 'RESET') => lanMenu({
    root, env: {}, status: async () => ({running: false, port: 0}), locked: fn => fn(), ...override,
  }, menu('4\n' + choice + '\n', output));
  for (const choice of ['', '0', 'Y', 'reset']) await run({}, choice);
  await assert.rejects(run({env: {MMDB_API_KEY: 'override'}}), /环境变量/);
  await assert.rejects(run({status: async () => ({running: true})}), /停止后台/);
  const busy = createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  await assert.rejects(run({status: async () => ({running: false, port: busy.address().port})}), /本机端口/);
  assert.deepEqual(JSON.parse(readFileSync(core)), original);
  const changed = {...original, another: true};
  await assert.rejects(run({locked: fn => {writeFileSync(core, JSON.stringify(changed)); return fn();}}), /确认期间/);
  assert.deepEqual(JSON.parse(readFileSync(core)), changed);
  await run({});
  const saved = JSON.parse(readFileSync(core));
  assert.deepEqual({...saved, apiKey}, changed);
  assert.match(saved.apiKey, /^[a-zA-Z0-9_-]{43}$/);
  assert(!output.join('\n').includes(saved.apiKey));
  assert(!output.join('\n').includes(apiKey));
});

test('offline QR encodes only a private IPv4 phone endpoint, including maximum address and port length', () => {
  // Reference hashes of the full 25×25 modules from qrcode-terminal v0.12, version 2-L.
  for (const [address, port, digest] of [
    ['192.168.255.255', 65535, 'a01376813c95aee4c593563c5d2af4e1dba2c578209d1f8c3b136dccd8c6724a'],
    ['10.0.0.1', 1, '8cb2d40b415133559af24f4900bc41b8721f9315b83d082135e55c8b03e2a264'],
    ['172.16.0.1', 700, 'ea3dcddb8ae36475b9be551cf9b07027dcec53d71f6c3202ce6a68507d27a67d'],
  ]) {
    const connection = {address, port, apiKey, query: '?token=' + apiKey};
    assert.equal(phoneURL(connection), 'http://' + address + ':' + port + '/v1');
    assert.equal(createHash('sha256').update(phoneQR(connection).flat().join('')).digest('hex'), digest);
    assert(renderPhoneQR(connection, false).split('\n').every(row => row.length === 33));
  }
  for (const address of ['localhost', '8.8.8.8', '127.0.0.1', wifi + '?key=test', '::ffff:' + wifi]) {
    assert.throws(() => phoneQR({address, port: 8766}));
  }
  assert.throws(() => phoneQR({address: wifi, port: '8766?key=test'}));
});

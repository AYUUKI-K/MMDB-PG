import {lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {chooseLAN, lanCandidates, localLANInterfaces} from './lan-address.mjs';
import {inCIDR, privateCIDR} from './lan-gateway.mjs';

export function lanSettings(file, interfaces = localLANInterfaces) {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  function read() {
    const entry = lstatSync(path, {throwIfNoEntry: false});
    if (!entry) return;
    if (!entry.isFile()) throw Error('lan-config.json 必须是普通文件。');
    const value = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (value.localOnly !== undefined && typeof value.localOnly !== 'boolean')) {
      throw Error('lan-config.json 的格式无效，请检查本机设置。');
    }
    return value;
  }

  function write(value) {
    const temp = path + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    try { renameSync(temp, path); }
    catch (error) { unlinkSync(temp); throw error; }
  }

  function addressPresent(address) {
    const rows = interfaces();
    // Some Android installations can bind a specific IP but cannot list adapters.
    return !Object.keys(rows).length || lanCandidates(rows).some(row => row.address === address);
  }

  return {
    addressPresent,
    isLocalOnly: () => read()?.localOnly === true,
    saveLocalOnly() {
      const saved = read();
      if (!saved?.localOnly) write({...saved, localOnly: true});
    },
    resolveLAN(selection, {reconfigure = false} = {}) {
      const saved = read();
      if (saved && !reconfigure) return saved;
      const candidate = chooseLAN(interfaces(), selection);
      // Preserve a custom port and an explicit restriction on the existing subnet.
      if (saved?.port !== undefined) candidate.port = saved.port;
      if (saved && !selection?.includes('/') && privateCIDR(saved.allowedCIDR) &&
          inCIDR(candidate.address, saved.allowedCIDR)) {
        candidate.allowedCIDR = saved.allowedCIDR;
      }
      return candidate;
    },
    saveLAN(candidate, {reconfigure = false} = {}) {
      const saved = read();
      if (saved && !reconfigure) return;
      const next = {...saved, address: candidate.address, port: candidate.port, allowedCIDR: candidate.allowedCIDR};
      delete next.localOnly;
      if (JSON.stringify(next) !== JSON.stringify(saved)) write(next);
    },
  };
}

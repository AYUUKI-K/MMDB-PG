import {isIPv4} from 'node:net';
import {privateIPv4} from '../src/server/lan-gateway.mjs';

// The only payload is a numeric private IPv4 endpoint (at most 31 ASCII bytes).
// Build it from typed fields, never from arbitrary text, query strings or keys.
export function phoneURL({address, port}) {
  if (!isIPv4(address) || !privateIPv4(address) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('手机地址无效，请重新选择网卡。');
  }
  return 'http://' + address + ':' + port + '/v1';
}

// QR Model 2, version 2-L: 25×25, byte mode, one block of 34 data and
// 10 Reed–Solomon check bytes. No native modules, remote services or temp files.
function codewords(url) {
  const data = [0x40 | (url.length >> 4)];
  let half = url.length & 15;
  for (const byte of Buffer.from(url, 'ascii')) {
    data.push((half << 4) | (byte >> 4));
    half = byte & 15;
  }
  data.push(half << 4); // four terminator bits
  for (let i = 0; data.length < 34; i++) data.push(i % 2 ? 0x11 : 0xec);
  const generator = [216, 194, 159, 111, 199, 94, 95, 113, 157, 193];
  const parity = Array(10).fill(0);
  for (const byte of data) {
    const factor = parity.shift() ^ byte;
    parity.push(0);
    generator.forEach((coefficient, index) => {
      let a = coefficient;
      for (let b = factor; b; b >>= 1) {
        if (b & 1) parity[index] ^= a;
        a = (a << 1) ^ (a & 128 ? 0x11d : 0);
      }
    });
  }
  return data.concat(parity);
}

const masks = [
  (x, y) => (x + y) % 2, (_, y) => y % 2, x => x % 3,
  (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2,
];
const formats = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
const size = 25;

function matrix(words, mask) {
  const rows = Array.from({length: size}, () => Array(size));
  function target(cx, cy, radius, whiteRing) {
    for (let y = Math.max(0, cy - radius); y <= Math.min(size - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(size - 1, cx + radius); x++) {
        const distance = Math.max(Math.abs(x - cx), Math.abs(y - cy));
        rows[y][x] = Number(distance !== whiteRing && distance !== 4);
      }
    }
  }
  target(3, 3, 4, 2);
  target(21, 3, 4, 2);
  target(3, 21, 4, 2);
  target(18, 18, 2, 1);
  for (let i = 8; i < 17; i++) rows[i][6] = rows[6][i] = 1 - i % 2;
  for (let i = 0; i < 15; i++) {
    const bit = (formats[mask] >> i) & 1;
    rows[i < 6 ? i : i < 8 ? i + 1 : 10 + i][8] = bit;
    rows[8][i < 8 ? 24 - i : i === 8 ? 7 : 14 - i] = bit;
  }
  rows[17][8] = 1;
  let bit = 0, up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--; // skip the timing column
    for (let step = 0; step < size; step++) {
      const y = up ? size - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (rows[y][x] !== undefined) continue;
        const value = ((words[bit >> 3] ?? 0) >> (7 - bit % 8)) & 1;
        rows[y][x] = value ^ Number(masks[mask](x, y) === 0);
        bit++;
      }
    }
    up = !up;
  }
  return rows;
}

function penalty(rows) {
  let total = 0, black = 0;
  for (let i = 0; i < size; i++) {
    for (const line of [rows[i], rows.map(row => row[i])]) {
      const bits = line.join('');
      for (const run of bits.match(/0{5,}|1{5,}/g) ?? []) total += run.length - 2;
      total += 40 * (bits.match(/(?=00001011101|10111010000)/g) ?? []).length;
    }
    rows[i].forEach((bit, x) => {
      black += bit;
      if (i && x && rows[i - 1][x] === bit && rows[i][x - 1] === bit && rows[i - 1][x - 1] === bit) total += 3;
    });
  }
  return total + 10 * Math.floor(Math.abs(black * 20 / (size * size) - 10));
}

export function phoneQR(connection) {
  const words = codewords(phoneURL(connection));
  const variants = masks.map((_, mask) => matrix(words, mask));
  return variants.map(rows => ({rows, score: penalty(rows)})).sort((a, b) => a.score - b.score)[0].rows;
}

export function renderPhoneQR(connection, color = true) {
  const rows = phoneQR(connection);
  const result = [];
  // Four modules of quiet zone. Half blocks use two vertical pixels per cell.
  for (let y = -4; y < size + 4; y += 2) {
    let line = '';
    for (let x = -4; x < size + 4; x++) {
      const index = (rows[y]?.[x] ?? 0) + 2 * (rows[y + 1]?.[x] ?? 0);
      line += (color ? ' ▀▄█' : '█▄▀ ')[index];
    }
    result.push(color ? '\x1b[30;107m' + line + '\x1b[0m' : line);
  }
  return result.join('\n');
}

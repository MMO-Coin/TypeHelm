// Read the public loader writes for the original DAMM v1 deployment. No
// credentials or transactions. Keep the recovered bytes on the test runner.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const loader = 'BPFLoaderUpgradeab1e11111111111111111111111';
// Buffer consumed by the mainnet upgrade in slot 468782174.
const buffer = 'FW5EXDLKNafCAqpThFxDwyjdKNeKxZsopBmm4VURjRDL';
export const originalV1 = 'ea4e658199aba1f7d02d9db0e8ade226f99e618f96ffd66f4b7901dbafb97f58';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function decode(data) {
  assert.ok(data.length <= 1700);
  let n = 0n;
  for (const c of data) {
    const i = alphabet.indexOf(c);
    assert.ok(i >= 0);
    n = n * 58n + BigInt(i);
  }
  // Loader writes start with byte 1, so there is no leading zero padding.
  assert.ok(!data.startsWith('1'));
  const hex = n.toString(16);
  return Buffer.from(hex.length%2 ? '0'+hex : hex,'hex');
}

async function block(slot) {
  for (let attempt=0; ; attempt++) {
    let retry = 5000 * (attempt+1);
    try {
      const r = await fetch('https://api.mainnet-beta.solana.com', {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(45000),
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getBlock',
          params:[slot,{encoding:'json',maxSupportedTransactionVersion:1,rewards:false,commitment:'finalized'}]})
      });
      if (!r.ok) {
        retry = Math.max(retry, Math.min(120000, Number(r.headers.get('retry-after') || 0)*1000));
        throw Error('RPC status '+r.status);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of r.body) {
        size += chunk.length;
        assert.ok(size <= 32000000);
        chunks.push(chunk);
      }
      const {result} = JSON.parse(Buffer.concat(chunks));
      assert.ok(Array.isArray(result?.transactions));
      return result.transactions;
    } catch (error) {
      if (attempt >= 4) throw error;
      console.log('Retrying finalized slot',slot);
      await sleep(retry);
    }
  }
}

export function addWrites(chunks, transactions) {
  for (const {meta,transaction:{message}} of transactions) {
    if (!meta || meta.err !== null || !message.accountKeys.includes(buffer)) continue;
    for (const ix of message.instructions) {
      if (message.accountKeys[ix.programIdIndex] !== loader || message.accountKeys[ix.accounts[0]] !== buffer) continue;
      const bytes = decode(ix.data);
      assert.equal(bytes.readUInt32LE(0),1);
      const offset = bytes.readUInt32LE(4);
      assert.equal(bytes.readBigUInt64LE(8),BigInt(bytes.length-16));
      assert.ok(bytes.length>16 && offset+bytes.length-16<=2000000);
      if (chunks.has(offset)) assert.deepEqual(chunks.get(offset),bytes.subarray(16));
      chunks.set(offset,bytes.subarray(16));
    }
  }
}

export function verifiedProgram(chunks) {
  let end = 0;
  const parts = [];
  for (const [offset,part] of [...chunks].sort(([a],[b])=>a-b)) {
    assert.equal(offset,end,'Missing or overlapping loader write');
    parts.push(part);
    end += part.length;
  }
  const file = Buffer.concat(parts);
  assert.equal(createHash('sha256').update(file).digest('hex'),originalV1,'DAMM v1 differs from the tagged reference');
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const chunks = new Map();
  for (const [first,last] of [[468067209,468067247],[468067256,468067270]]) {
    for (let slot=first;slot<=last;slot++) {
      addWrites(chunks,await block(slot));
      if (slot%10===0) console.log('Read through slot',slot,'writes',chunks.size);
      await sleep(2200);
    }
  }
  const file = verifiedProgram(chunks);
  console.log('Verified original DAMM v1',file.length,originalV1);
  if (process.argv[2]) writeFileSync(process.argv[2],file,{flag:'wx'});
}

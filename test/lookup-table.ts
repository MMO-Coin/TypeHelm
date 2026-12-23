import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address, type KeyPairSigner } from "@solana/kit";
import type { LiteSVM } from "litesvm";
import { expectOk, send, SYSTEM_PROGRAM } from "./harness.js";

/** Create and extend a real table in LiteSVM. The caller advances the clock before using the new entries. */
export async function createTestTable(svm: LiteSVM, payer: KeyPairSigner, addresses: readonly Address[]) {
  const programAddress = address("AddressLookupTab1e1111111111111111111111111");
  const encode = (key: Address) => Buffer.from(getAddressEncoder().encode(key));
  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(svm.getSlotHashes()[0]!.slot);
  const [table, bump] = await getProgramDerivedAddress({ programAddress, seeds: [encode(payer.address), slot] });
  const accounts = [
    { address: table, role: AccountRole.WRITABLE },
    { address: payer.address, role: AccountRole.READONLY_SIGNER, signer: payer },
    { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
  ];
  const submit = async (data: Buffer) => expectOk(await send(svm, payer, [{ programAddress, accounts, data }]));
  await submit(Buffer.concat([Buffer.alloc(4), slot, Buffer.from([bump])]));
  for (let i = 0; i < addresses.length; i += 20) {
    const chunk = addresses.slice(i, i + 20);
    const header = Buffer.alloc(12);
    header.writeUInt32LE(2);
    header.writeBigUInt64LE(BigInt(chunk.length), 4);
    await submit(Buffer.concat([header, ...chunk.map(encode)]));
  }
  return table;
}

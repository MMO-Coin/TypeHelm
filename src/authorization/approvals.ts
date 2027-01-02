import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  address,
  bytesEqual,
  fixDecoderSize,
  getAddressDecoder,
  getArrayDecoder,
  getBase16Decoder,
  getBytesDecoder,
  getStructDecoder,
  getU8Decoder,
  getU32Decoder,
  getU64Decoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { bytes, checkAddress, derive, encodeOperation, encodePolicy, key, le, text } from "./policy.js";
import { ApprovalError, type ApprovalAccount, type ApprovalOperation, type ApprovalPolicy, type ApprovalSnapshot, type ApprovalStatus } from "./types.js";

const pubkey = getAddressDecoder(),
  hash = fixDecoderSize(getBytesDecoder(), 32),
  u64 = getU64Decoder(),
  u8 = getU8Decoder();
const policyLayout = getStructDecoder([
  ["admin", pubkey],
  ["binding", hash],
  ["profile", u8],
  ["threshold", u64],
  ["delaySlots", u64],
  ["revoked", u8],
  ["credited", u64],
  ["paused", u8],
  ["length", getU32Decoder()],
  ["members", getArrayDecoder(pubkey, { size: 9 })],
]);
const proposalLayout = getStructDecoder([
  ["policy", pubkey],
  ["digest", hash],
  ["nonce", u64],
  ["expiresAtSlot", u64],
  ["votes", u64],
  ["readyAtSlot", u64],
  ["consumed", u8],
  ["beneficiary", pubkey],
  ["amount", u64],
]);
const receiptLayout = getStructDecoder([
  ["proposal", pubkey],
  ["member", pubkey],
  ["digest", hash],
  ["slot", u64],
]);
const tag = (name: string) => sha256(text.encode(name)).subarray(0, 8);
const meta = (address: Address, role: AccountRole = AccountRole.READONLY) => ({ address, role });
const system = address("11111111111111111111111111111111");

function invalid(): never {
  throw new ApprovalError("INVALID_APPROVAL_EVIDENCE", "Inconsistent approval snapshot");
}

/** Build only the synthetic verifier's fixed operations. Keep the wire bytes
 * private so a mutated instruction cannot change what another signer approves. */
export async function createApprovalPlan(input: ApprovalPolicy, operation: ApprovalOperation) {
  const policy = structuredClone(input),
    op = structuredClone(operation);
  const { profile, binding, payload } = encodePolicy(policy);
  const args = encodeOperation(policy, op);
  const { programAddress, admin, members, delaySlots } = policy;
  const policyAddress = await derive(programAddress, "policy", binding);
  const proposalAddress = await derive(programAddress, "proposal", key(policyAddress), le(op.nonce));
  if (op.beneficiary === policyAddress || op.beneficiary === proposalAddress)
    throw new ApprovalError("INVALID_OPERATION", "Beneficiary aliases a writable account");
  const digest = sha256(bytes(text.encode("typehelm:execute:v1"), key(programAddress), key(policyAddress), key(proposalAddress), text.encode("wwr"), args));
  const receipts = new Map(
    await Promise.all(members.map(async (member) => [member, await derive(programAddress, "approval", key(proposalAddress), key(member))] as const)),
  );
  function receiptAddress(member: Address) {
    const result = receipts.get(member);
    if (!result) throw new ApprovalError("NOT_A_MEMBER", "An authorized member must explicitly sign");
    return result;
  }
  function instruction(name: string, accounts: ReturnType<typeof meta>[], data: ReadonlyUint8Array = new Uint8Array()): Instruction {
    return { programAddress, accounts, data: bytes(tag("global:" + name), data) };
  }
  function vote(member: Address, funder: Address, opening: boolean) {
    const receipt = receiptAddress(member);
    if (!checkAddress(funder)) throw new ApprovalError("INVALID_OPERATION", "Invalid rent funder");
    return instruction(
      opening ? "propose" : "approve",
      [
        meta(member, AccountRole.READONLY_SIGNER),
        meta(policyAddress),
        meta(proposalAddress, AccountRole.WRITABLE),
        ...(opening ? [] : [meta(receipt, AccountRole.WRITABLE)]),
        meta(funder, AccountRole.WRITABLE_SIGNER),
        meta(system),
      ],
      opening ? args : digest,
    );
  }

  function decode<T>(account: ApprovalAccount, name: string, layout: { fixedSize: number; decode(data: ReadonlyUint8Array): T }) {
    if (
      !account ||
      account.programAddress !== programAddress ||
      !(account.data instanceof Uint8Array) ||
      account.data.length !== 8 + layout.fixedSize ||
      !bytesEqual(account.data.subarray(0, 8), tag("account:" + name))
    )
      invalid();
    return layout.decode(account.data.subarray(8));
  }

  // A status is for display and planning. Execution always checks live program state.
  function inspect(snapshot: ApprovalSnapshot) {
    if (
      !snapshot ||
      snapshot.genesisHash !== policy.genesisHash ||
      !isU64(snapshot.slot) ||
      snapshot.policy?.address !== policyAddress ||
      snapshot.proposal?.address !== proposalAddress ||
      !Array.isArray(snapshot.approvals) ||
      snapshot.approvals.length > members.length
    )
      invalid();
    const actual = decode(snapshot.policy, "Policy", policyLayout);
    const proposal = decode(snapshot.proposal, "Proposal", proposalLayout);
    if (
      actual.admin !== admin ||
      !bytesEqual(actual.binding, binding) ||
      actual.profile !== profile.tag ||
      actual.threshold !== BigInt(profile.threshold) ||
      actual.delaySlots !== delaySlots ||
      actual.revoked > 1 ||
      actual.paused > 1 ||
      actual.length !== members.length ||
      members.some((m, i) => actual.members[i] !== m) ||
      proposal.policy !== policyAddress ||
      !bytesEqual(proposal.digest, digest) ||
      proposal.nonce !== op.nonce ||
      proposal.expiresAtSlot !== op.expiresAtSlot ||
      proposal.beneficiary !== op.beneficiary ||
      proposal.amount !== op.amount ||
      proposal.consumed > 1 ||
      proposal.votes !== BigInt(snapshot.approvals.length)
    )
      invalid();
    const approved = new Map<Address, bigint>();
    for (const account of snapshot.approvals) {
      const receipt = decode(account, "Approval", receiptLayout);
      if (
        receipt.proposal !== proposalAddress ||
        !bytesEqual(receipt.digest, digest) ||
        !receipts.has(receipt.member) ||
        account.address !== receipts.get(receipt.member) ||
        approved.has(receipt.member) ||
        receipt.slot > snapshot.slot ||
        receipt.slot + delaySlots >= op.expiresAtSlot
      )
        invalid();
      approved.set(receipt.member, receipt.slot);
    }
    const slots = [...approved.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const reached = slots[profile.threshold - 1];
    const readyAtSlot = reached === undefined ? null : reached + delaySlots;
    if (proposal.readyAtSlot !== (readyAtSlot ?? 0n) || (proposal.consumed && (readyAtSlot === null || snapshot.slot < readyAtSlot))) invalid();
    const status: ApprovalStatus = proposal.consumed
      ? "consumed"
      : actual.revoked
        ? "revoked"
        : snapshot.slot >= op.expiresAtSlot
          ? "expired"
          : readyAtSlot === null
            ? "pending"
            : snapshot.slot < readyAtSlot
              ? "timelocked"
              : "ready";
    return { status, readyAtSlot, approved: members.filter((m) => approved.has(m)), threshold: profile.threshold };
  }

  return Object.freeze({
    policyAddress,
    proposalAddress,
    digest: getBase16Decoder().decode(digest),
    threshold: profile.threshold,
    receiptAddress,
    inspect,
    createPolicy: () =>
      instruction("create_policy", [meta(admin, AccountRole.WRITABLE_SIGNER), meta(policyAddress, AccountRole.WRITABLE), meta(system)], payload),
    revokePolicy: () => instruction("revoke_policy", [meta(admin, AccountRole.READONLY_SIGNER), meta(policyAddress, AccountRole.WRITABLE)]),
    propose: (member: Address, funder: Address) => vote(member, funder, true),
    approve: (member: Address, funder: Address) => vote(member, funder, false),
    execute: () => instruction("execute", [meta(policyAddress, AccountRole.WRITABLE), meta(proposalAddress, AccountRole.WRITABLE), meta(op.beneficiary)], args),
  });
}

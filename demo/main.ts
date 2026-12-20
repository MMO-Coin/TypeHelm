import { address, createSolanaRpc, fetchEncodedAccount } from "@solana/kit";
import { reward } from "./target/reward.client";
import proof from "./evidence/devnet.json";

const rpc = createSolanaRpc("https://api.devnet.solana.com");
const owner = address(proof.owner);
const state = address(proof.player);
const element = (id: string) => document.getElementById(id)!;
const refresh = element("refresh") as HTMLButtonElement;
const check = element("check") as HTMLButtonElement;

for (const [id, value] of Object.entries({
  program: proof.program, player: state, deploy: proof.deploymentSignature, claim: proof.claimSignature,
})) {
  const link = element(id) as HTMLAnchorElement;
  const isAccount = id === "program" || id === "player";
  link.href = "https://explorer.solana.com/" + (isAccount ? "address/" : "tx/") + value + "?cluster=devnet";
  if (isAccount) link.textContent = value.slice(0, 6) + "…" + value.slice(-6);
  link.title = value;
}
element("xp").textContent = String(proof.xp);
element("slot").textContent = proof.slot.toLocaleString("en-US");
element("units").textContent = proof.unitsConsumed.toLocaleString("en-US");
element("fee").textContent = proof.feeLamports.toLocaleString("en-US");

class Mismatch extends Error {}
async function readPlayer() {
  const account = await fetchEncodedAccount(rpc, state, { commitment: "confirmed" });
  if (!account.exists || account.programAddress !== reward.address || account.data.length !== 49 || account.executable) {
    throw new Mismatch();
  }
  try {
    const player = reward.accounts.Player.decode(account.data);
    if (player.owner !== owner || player.xp !== BigInt(proof.xp) || !player.claimed) throw new Mismatch();
  } catch {
    throw new Mismatch();
  }
}

async function verify(duplicate: boolean) {
  const [derived] = await reward.pdas.state({ owner });
  if (derived !== state || reward.address !== proof.program || await rpc.getGenesisHash().send() !== proof.genesisHash) {
    throw new Mismatch();
  }
  await readPlayer();
  if (!duplicate) return "Live player matches the receipt. Try claiming the same XP again in a simulation.";
  const result = await reward.simulate(rpc, owner, [await reward.claim({ owner, state })]);
  if (!reward.isError(result.err, "AlreadyClaimed")) throw new Mismatch();
  await readPlayer();
  return "Duplicate rejected · AlreadyClaimed (" + proof.duplicateCode + "). The player still has " + proof.xp + " XP.";
}

async function run(duplicate: boolean) {
  refresh.disabled = check.disabled = true;
  const status = element("status");
  const message = element("message");
  status.dataset.live = "false";
  status.textContent = "Checking devnet";
  message.textContent = duplicate ? "Simulating a second claim…" : "Reading the public player account…";
  let timer: number | undefined;
  try {
    message.textContent = await Promise.race([verify(duplicate), new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error("timeout")), 15000);
    })]);
    status.textContent = "Live check passed";
    status.dataset.live = "true";
  } catch (error) {
    status.textContent = "Saved receipt";
    message.textContent = error instanceof Mismatch
      ? "The live check did not match the receipt. Inspect the program and player in Explorer."
      : "Devnet could not be reached. You can still read the saved receipt or retry the live check.";
  } finally {
    window.clearTimeout(timer);
    refresh.disabled = check.disabled = false;
  }
}
refresh.onclick = () => run(false);
check.onclick = () => run(true);
void run(false);

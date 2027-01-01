//! Deterministic synthetic records. This public test seed must never hold funds.
use crate::{
    canonical::{require, Res},
    merkle::Tree,
};
use ed25519_dalek::{Keypair, PublicKey, SecretKey, Signer};
use serde_json::json;
fn address(x: u32) -> String {
    let mut bytes = [0; 32];
    bytes[28..].copy_from_slice(&x.to_be_bytes());
    bs58::encode(bytes).into_string()
}
fn context() -> Vec<u8> {
    json!([
        "THMR/1/context",
        "qualification-v1",
        address(1),
        address(2),
        "finalized",
        "1",
        "18446744073709551616",
        1,
        1,
        null
    ])
    .to_string()
    .into_bytes()
}
fn key() -> Keypair {
    let secret = SecretKey::from_bytes(&[43; 32]).unwrap();
    let public = PublicKey::from(&secret);
    Keypair { secret, public }
}
fn blob(out: &mut Vec<u8>, b: &[u8]) {
    out.extend((b.len() as u32).to_le_bytes());
    out.extend(b)
}
fn text(out: &mut Vec<u8>, s: String) {
    out.push(s.len() as u8);
    out.extend(s.bytes())
}
fn frame(i: u32, key: &Keypair) -> Vec<u8> {
    let slot = i / 1024 + 1;
    let mut msg = vec![1, 0, 1, 2];
    msg.extend(key.public.as_bytes());
    msg.extend([0; 31]);
    msg.push(2);
    msg.extend([5; 32]);
    msg.extend([1, 1, 1, 0, 4]);
    msg.extend(i.to_le_bytes());
    let sig = key.sign(&msg).to_bytes();
    let mut id = b"THID\x01".to_vec();
    text(&mut id, address(1));
    text(&mut id, address(2));
    id.extend((slot as u64).to_le_bytes());
    text(&mut id, address(slot + 10));
    id.extend((i % 1024).to_le_bytes());
    id.push(0);
    text(&mut id, "ed25519".to_string());
    id.extend(64u16.to_le_bytes());
    id.extend(sig);
    id.extend([1, 0, 0, 0, 0, 0]);
    let mut tx = vec![1];
    tx.extend(sig);
    tx.extend(msg);
    let mut out = b"THRC\x01".to_vec();
    blob(&mut out, &id);
    blob(&mut out, &tx);
    out.push(0);
    out
}
pub fn archive(count: u32) -> Res<Vec<u8>> {
    require(count <= 10000)?;
    let ctx = context();
    let key = key();
    let mut tree = Tree::default();
    let mut out = b"THAR\x01\x00\x01\x01".to_vec();
    out.extend((ctx.len() as u16).to_le_bytes());
    out.extend(&ctx);
    for i in 0..count {
        let bytes = frame(i, &key);
        tree.push(&bytes);
        blob(&mut out, &bytes)
    }
    out.extend([0; 4]);
    out.extend(tree.n.to_le_bytes());
    out.extend(crate::unhex(&tree.root(&ctx))?);
    Ok(out)
}
// Each producer can get at most two pages ahead of the ordered hash pass.
pub fn pins(count: u32, workers: u32) -> Res<()> {
    require(count > 0 && count <= 300_000_000 && (1..=12).contains(&workers))?;
    let pages = count.div_ceil(1024);
    let mut queues = vec![];
    for worker in 0..workers {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        queues.push(rx);
        std::thread::spawn(move || {
            let key = key();
            for p in (worker..pages).step_by(workers as usize) {
                let page = (p * 1024..count.min((p + 1) * 1024))
                    .map(|i| frame(i, &key))
                    .collect::<Vec<_>>();
                if tx.send(page).is_err() {
                    break;
                }
            }
        });
    }
    let mut tree = Tree::default();
    let ctx = context();
    for p in 0..pages {
        for bytes in queues[(p % workers) as usize]
            .recv()
            .map_err(|_| "generator")?
        {
            tree.push(&bytes);
            if tree.n == count as u64
                || [1, 5, 10, 50, 100, 300]
                    .iter()
                    .any(|i| tree.n == i * 1_000_000u64)
            {
                println!(
                    "{}",
                    json!({"records":tree.n,"expected":tree.clone().root(&ctx)})
                );
            }
        }
    }
    Ok(())
}

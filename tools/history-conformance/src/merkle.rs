use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub fn hash(v: Value) -> String {
    sha(v.to_string().as_bytes())
}
fn join(left: String, right: String) -> String {
    hash(json!(["THMR/1/node", left, right]))
}
#[derive(Default, Clone)]
pub struct Tree {
    pub n: u64,
    peaks: Vec<Option<String>>,
}
impl Tree {
    pub fn push(&mut self, frame: &[u8]) {
        self.push_at(frame, None)
    }
    pub fn push_at(&mut self, frame: &[u8], position: Option<u64>) {
        let mut h = hash(json!([
            "THMR/1/leaf",
            self.n.to_string(),
            position.map(|i| i.to_string()),
            sha(frame)
        ]));
        self.n += 1;
        for p in &mut self.peaks {
            if let Some(left) = p.take() {
                h = join(left, h)
            } else {
                *p = Some(h);
                return;
            }
        }
        self.peaks.push(Some(h))
    }
    pub fn root(self, ctx: &[u8]) -> String {
        let top = self.peaks.into_iter().flatten().reduce(|r, l| join(l, r));
        hash(json!(["THMR/1/root", sha(ctx), self.n.to_string(), top]))
    }
}

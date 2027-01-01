use crate::{canonical::*, merkle::hash};
use serde_json::{json, Value};
pub fn decimal(v: &Value) -> Res<u128> {
    let s = v.as_str().ok_or("decimal")?;
    let i = s.parse::<u128>().map_err(|_| "decimal")?;
    require(i.to_string() == s)?;
    Ok(i)
}
fn parse(b: &[u8]) -> Res<Value> {
    require(b.len() <= 4 << 20)?;
    let v: Value = serde_json::from_slice(b).map_err(|_| "metadata")?;
    require(v["schemaVersion"] == 1 && v.to_string().as_bytes() == b)?;
    Ok(v)
}
fn exact(v: &Value, names: &str) -> Res<()> {
    require(
        v.as_object()
            .is_some_and(|o| o.keys().map(String::as_str).eq(names.split_whitespace())),
    )
}
pub fn address(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        (32..=44).contains(&s.len()) && bs58::decode(s).into_vec().is_ok_and(|b| b.len() == 32)
    })
}
pub fn label(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| (1..=256).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
}
fn digest(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| s.len() == 64 && crate::unhex(s).is_ok())
}
fn scope_fields(v: &Value) -> Res<Vec<Value>> {
    exact(
        v,
        "genesisHash programId commitment startSlot endSlotExclusive filterVersion orderingVersion",
    )?;
    require(
        address(&v["genesisHash"])
            && address(&v["programId"])
            && v["commitment"] == "finalized"
            && decimal(&v["startSlot"])? < decimal(&v["endSlotExclusive"])?
            && decimal(&v["endSlotExclusive"])? <= 1u128 << 64
            && v["orderingVersion"] == 1
            && v["filterVersion"]
                .as_u64()
                .is_some_and(|i| i > 0 && i <= u32::MAX as u64),
    )?;
    Ok(v.as_object().unwrap().values().cloned().collect())
}
pub struct Positions {
    pub scope: Vec<Value>,
    pub digest: String,
    pub offsets: std::collections::HashMap<Vec<u8>, u64>,
}
pub fn positions(b: &[u8]) -> Res<Positions> {
    let digest = manifest(b)?;
    let v = parse(b)?;
    let scope = scope_fields(&v["scope"])?;
    let mut offsets = std::collections::HashMap::new();
    let mut n = 0u64;
    for r in v["ranges"].as_array().ok_or("ranges")? {
        if matches!(r["status"].as_str(), Some("unknown" | "unavailable")) {
            break;
        }
        if let Some(blocks) = r["blocks"].as_array() {
            for block in blocks {
                if let Some(keys) = block["identities"].as_array() {
                    for (i, k) in keys.iter().enumerate() {
                        let key = crate::unhex(k.as_str().ok_or("identity")?)?;
                        require(
                            offsets
                                .insert(key, n.checked_add(i as u64).ok_or("offset")?)
                                .is_none(),
                        )?
                    }
                }
                n = n
                    .checked_add(decimal(&block["expectedRecords"])? as u64)
                    .ok_or("total")?;
            }
        }
    }
    Ok(Positions {
        scope,
        digest,
        offsets,
    })
}
pub fn manifest(b: &[u8]) -> Res<String> {
    let v = parse(b)?;
    scope_fields(&v["scope"])?;
    require(label(&v["manifestRef"]))?;
    let mut unresolved = false;
    let mut hashes = std::collections::HashSet::new();
    let mut state = "THCP/manifest/1".to_string();
    let mut fields = vec![json!([
        v["manifestRef"],
        v["previousManifestRef"],
        v["scope"],
        v["expectedRecords"]
    ])];
    let mut push = |f| {
        fields.push(f);
        if fields.len() == 64 {
            state = hash(json!([state, fields]));
            fields.clear()
        }
    };
    let mut at = decimal(&v["scope"]["startSlot"])?;
    let mut total = 0;
    for r in v["ranges"].as_array().ok_or("ranges")? {
        require(decimal(&r["startSlot"])? == at && decimal(&r["endSlotExclusive"])? > at)?;
        let start = at;
        at = decimal(&r["endSlotExclusive"])?;
        match r["status"].as_str() {
            Some("unknown" | "unavailable") => {
                unresolved = true;
                require(r.get("blocks").is_none())?
            }
            Some("skipped") => require(label(&r["evidenceRef"]) && r.get("blocks").is_none())?,
            Some("verified-empty" | "available" | "missing") => require(
                label(&r["evidenceRef"])
                    && r["blocks"]
                        .as_array()
                        .is_some_and(|b| b.len() as u128 == at - start),
            )?,
            _ => return Err("range status"),
        }
        push(json!([
            r["status"],
            r["startSlot"],
            r["endSlotExclusive"],
            r["evidenceRef"]
        ]));
        if let Some(blocks) = r["blocks"].as_array() {
            for (offset, x) in blocks.iter().enumerate() {
                require(
                    decimal(&x["slot"])? == start + offset as u128
                        && address(&x["blockHash"])
                        && hashes.insert(&x["blockHash"]),
                )?;
                let ids = x["identities"].as_array();
                let count = decimal(&x["expectedRecords"])?;
                require(count <= u64::MAX as u128)?;
                require((r["status"] == "verified-empty") == (count == 0))?;
                total += count;
                push(json!([
                    x["slot"],
                    x["blockHash"],
                    x["parentSlot"],
                    x["previousBlockhash"],
                    x["expectedRecords"],
                    ids.map(Vec::len)
                ]));
                if let Some(ids) = ids {
                    require(ids.len() as u128 == count)?;
                    let mut previous: Option<Vec<u8>> = None;
                    for key in ids {
                        let bytes = crate::unhex(key.as_str().ok_or("key")?)?;
                        let id = identity(&bytes)?;
                        require(
                            id.slot as u128 == decimal(&x["slot"])?
                                && x["blockHash"] == id.block
                                && v["scope"]["genesisHash"] == id.chain
                                && v["scope"]["programId"] == id.program,
                        )?;
                        if let Some(prior) = &previous {
                            require(identity(prior)?.precedes(&id))?
                        }
                        previous = Some(bytes);
                        push(key.clone())
                    }
                }
            }
        }
    }
    require(
        unresolved == v["expectedRecords"].is_null()
            && at == decimal(&v["scope"]["endSlotExclusive"])?
            && (v["expectedRecords"].is_null() || decimal(&v["expectedRecords"])? == total),
    )?;
    Ok(hash(json!([state, fields])))
}
pub fn receipt(b: &[u8]) -> Res<String> {
    let mut v = parse(b)?;
    exact(&v,"schemaVersion observerRef evidenceRef manifestRef manifestDigest catalogDigest policy summary commitmentDigest digest")?;
    require(label(&v["observerRef"]) && label(&v["evidenceRef"]))?;
    require(if v["manifestRef"].is_null() {
        v["manifestDigest"].is_null() && v["catalogDigest"].is_null()
    } else {
        label(&v["manifestRef"])
            && digest(&v["manifestDigest"])
            && (v["catalogDigest"].is_null() || digest(&v["catalogDigest"]))
    })?;
    let checksum = v
        .as_object_mut()
        .ok_or("receipt")?
        .shift_remove("digest")
        .ok_or("checksum")?;
    require(checksum == hash(json!(["THRR/receipt/1", v])))?;
    let s = &v["summary"];
    let root = &s["root"];
    let policy = &v["policy"];
    let scope = &policy["scope"];
    let cp = &s["checkpoint"];
    exact(s,"schemaVersion status root expectedRecords retrievedRecords readyRecords missingRecords remainingRecords disputedRecords checkpoint")?;
    exact(
        root,
        "schemaVersion algorithm treeId contextHash leafCount hash",
    )?;
    exact(policy,"version scope requireSignature requireInclusion requireExecutionEvidence requireIndependentEvidence")?;
    scope_fields(scope)?;
    for k in [
        "requireSignature",
        "requireInclusion",
        "requireExecutionEvidence",
        "requireIndependentEvidence",
    ] {
        require(policy[k].is_boolean())?
    }
    exact(cp,"schemaVersion generation previousDigest digest operationId contextHash manifestDigest catalogDigest")?;
    let gen = decimal(&cp["generation"])?;
    require(
        label(&root["treeId"])
            && digest(&root["hash"])
            && digest(&cp["digest"])
            && digest(&cp["operationId"])
            && gen > 0
            && gen <= decimal(&root["leafCount"])?.max(1)
            && if gen == 1 {
                cp["previousDigest"].is_null()
            } else {
                digest(&cp["previousDigest"])
            },
    )?;
    require(
        s["schemaVersion"] == 1
            && root["schemaVersion"] == 1
            && root["algorithm"] == "sha256"
            && policy["version"] == 1
            && cp["schemaVersion"] == 1,
    )?;
    let context = hash(json!([
        "THMR/1/context",
        root["treeId"],
        scope["genesisHash"],
        scope["programId"],
        scope["commitment"],
        scope["startSlot"],
        scope["endSlotExclusive"],
        scope["filterVersion"],
        scope["orderingVersion"],
        v["manifestDigest"]
    ]));
    require(
        root["contextHash"] == context
            && cp["contextHash"] == context
            && cp["manifestDigest"] == v["manifestDigest"]
            && cp["catalogDigest"] == v["catalogDigest"],
    )?;
    let count = |k: &str| -> Res<u128> {
        let n = decimal(&s[k])?;
        require(n <= u64::MAX as u128)?;
        Ok(n)
    };
    let (n, ready, disputed, missing) = (
        count("retrievedRecords")?,
        count("readyRecords")?,
        count("disputedRecords")?,
        count("missingRecords")?,
    );
    require(
        n == decimal(&root["leafCount"])?
            && ready + disputed <= n
            && n + missing <= u64::MAX as u128,
    )?;
    if s["expectedRecords"].is_null() {
        require(
            s["remainingRecords"].is_null()
                && ready + disputed == 0
                && s["status"] == "reconstructed",
        )?
    } else {
        require(
            !v["manifestDigest"].is_null()
                && count("expectedRecords")? == n + missing
                && count("remainingRecords")? == n + missing - ready,
        )?
    }
    match s["status"].as_str() {
        Some("verified") => require(ready == n && missing == 0 && disputed == 0)?,
        Some("disputed") => require(disputed > 0)?,
        Some("incomplete") => require(disputed == 0 && count("remainingRecords")? > 0)?,
        Some("reconstructed") => {
            require(disputed == 0 && (ready == 0 || (ready == n && missing > 0)))?
        }
        _ => return Err("status"),
    }
    let result = hash(json!([
        "THRR/commitment/1",
        policy,
        v["manifestRef"],
        v["manifestDigest"],
        s["status"],
        root,
        s["expectedRecords"],
        s["retrievedRecords"],
        s["readyRecords"],
        s["missingRecords"],
        s["remainingRecords"],
        s["disputedRecords"]
    ]));
    require(v["commitmentDigest"] == result)?;
    Ok(result)
}

use crate::{canonical::*, merkle::Tree};
use serde_json::Value;
const CAP: usize = 64 << 20;
fn run(s: &[u8]) -> usize {
    s.iter().take(128).take_while(|x| **x == s[0]).count()
}
fn pack(mut s: &[u8]) -> Vec<u8> {
    let original = s;
    let mut out = vec![];
    while !s.is_empty() {
        let mut n = run(s);
        if n >= 3 {
            out.extend([(257 - n) as u8, s[0]])
        } else {
            n = 1;
            while n < s.len() && n < 128 && run(&s[n..]) < 3 {
                n += 1
            }
            out.push((n - 1) as u8);
            out.extend(&s[..n])
        }
        if out.len() >= original.len() {
            return original.to_vec();
        }
        s = &s[n..]
    }
    out
}
fn decode(r: &mut Reader, n: usize, prev: &[u8]) -> Res<Vec<u8>> {
    let p = r.u32()? as usize;
    let m = r.u32()? as usize;
    require(p <= 256 && p <= prev.len() && p < n && m > 0 && m <= n - p && n <= (m + 8) * 64)?;
    let data = r.take(m)?;
    let mut out = prev[..p].to_vec();
    if m == n - p {
        out.extend(data)
    } else {
        let mut input = Reader(data);
        while !input.0.is_empty() {
            let t = input.u8()? as usize;
            match t {
                0..=127 => out.extend(input.take(t + 1)?),
                129..=254 => out.resize(out.len() + 257 - t, input.u8()?),
                _ => return Err("packet"),
            }
            require(out.len() <= n)?
        }
    }
    require(
        out.len() == n
            && out
                .iter()
                .zip(prev)
                .take(256)
                .take_while(|(a, b)| a == b)
                .count()
                == p
            && pack(&out[p..]) == data,
    )?;
    Ok(out)
}
pub fn verify(bytes: &[u8], pin: &str, signed: bool) -> Res<Vec<u8>> {
    checked(bytes, pin, signed, None)
}
pub fn checked(
    bytes: &[u8],
    pin: &str,
    signed: bool,
    index: Option<&crate::metadata::Positions>,
) -> Res<Vec<u8>> {
    let mut r = Reader(bytes);
    require(bytes.len() <= CAP && r.take(5)? == b"THAR\x01")?;
    let codec = r.u8()?;
    require(codec <= 1 && r.take(2)? == [1, 1])?;
    let len = r.u16()? as usize;
    let ctx = r.take(len)?;
    let a: Value = serde_json::from_slice(ctx).map_err(|_| "context")?;
    require(
        a.as_array().is_some_and(|v| v.len() == 10)
            && a[0] == "THMR/1/context"
            && a[4] == "finalized"
            && crate::metadata::label(&a[1])
            && crate::metadata::address(&a[2])
            && crate::metadata::address(&a[3])
            && a[7].as_u64().is_some_and(|v| v > 0 && v <= u32::MAX as u64)
            && a[8] == 1
            && match index {
                Some(i) => a[9] == i.digest && a.as_array().unwrap()[2..9] == i.scope,
                None => a[9].is_null(),
            }
            && a.to_string().as_bytes() == ctx,
    )?;
    let start = crate::metadata::decimal(&a[5])?;
    let end = crate::metadata::decimal(&a[6])?;
    require(start < end && end <= 1u128 << 64)?;
    let mut tree = Tree::default();
    let mut out = b"THAR\x01\x00\x01\x01".to_vec();
    out.extend((len as u16).to_le_bytes());
    out.extend(ctx);
    let mut prev = Vec::new();
    loop {
        let n = r.u32()? as usize;
        if n == 0 {
            break;
        }
        require(n <= 1 << 20 && out.len() + n + 48 <= CAP)?;
        let frame = if codec == 0 {
            r.take(n)?.to_vec()
        } else {
            decode(&mut r, n, &prev)?
        };
        let id = record(&frame, signed)?;
        require(
            a[2] == id.chain && a[3] == id.program && (start..end).contains(&(id.slot as u128)),
        )?;
        if !prev.is_empty() {
            let prior = record(&prev, false)?;
            require(prior.precedes(&id))?
        }
        let position = if let Some(index) = index {
            let mut record = Reader(&frame[5..]);
            Some(
                *index
                    .offsets
                    .get(record.blob()?)
                    .ok_or("unresolved position")?,
            )
        } else {
            None
        };
        tree.push_at(&frame, position);
        out.extend((n as u32).to_le_bytes());
        out.extend(&frame);
        prev = frame;
    }
    let count = r.u64()?;
    let root = r.take(32)?;
    require(r.0.is_empty() && tree.n == count && tree.root(ctx) == pin && crate::hex(root) == pin)?;
    out.extend([0; 4]);
    out.extend(count.to_le_bytes());
    out.extend(root);
    Ok(out)
}

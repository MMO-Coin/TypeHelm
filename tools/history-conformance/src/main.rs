mod archive;
mod canonical;
mod fixture;
mod merkle;
mod metadata;
use canonical::{require, Res};
use std::io::{Read, Write};
fn hex(b: &[u8]) -> String {
    b.iter().map(|n| format!("{n:02x}")).collect()
}
fn unhex(s: &str) -> Res<Vec<u8>> {
    require(
        s.len() & 1 == 0
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
    )?;
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| "hex"))
        .collect()
}
fn main() -> Res<()> {
    let mut args = std::env::args().skip(1);
    let mode = args.next().ok_or("expected operation")?;
    if mode == "fixture" || mode == "pins" {
        let count = args.next().ok_or("count")?.parse().map_err(|_| "count")?;
        if mode == "pins" {
            return fixture::pins(
                count,
                args.next()
                    .unwrap_or_else(|| "4".to_string())
                    .parse()
                    .map_err(|_| "workers")?,
            );
        }
        return std::io::stdout()
            .write_all(&fixture::archive(count)?)
            .map_err(|_| "write");
    }
    let mut data = vec![];
    std::io::stdin()
        .take((64 << 20) + 1)
        .read_to_end(&mut data)
        .map_err(|_| "read")?;
    let output = match mode.as_str() {
        "identity" => {
            canonical::identity(&data)?;
            data
        }
        "record" => {
            canonical::record(&data, false)?;
            data
        }
        "archive" | "signed" => archive::verify(
            &data,
            &args.next().ok_or("expected root")?,
            mode == "signed",
        )?,
        "indexed" => {
            let mut r = canonical::Reader(&data);
            let index = metadata::positions(r.blob()?)?;
            archive::checked(
                r.0,
                &args.next().ok_or("expected root")?,
                true,
                Some(&index),
            )?
        }
        "manifest" => metadata::manifest(&data)?.into_bytes(),
        "receipt" => metadata::receipt(&data)?.into_bytes(),
        _ => return Err("operation"),
    };
    std::io::stdout().write_all(&output).map_err(|_| "write")
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    fn golden(name: &str) -> Value {
        serde_json::from_slice(
            &std::fs::read(format!(
                "../../packages/history/test/fixtures/{name}-v1.json"
            ))
            .unwrap(),
        )
        .unwrap()
    }
    #[test]
    fn records() {
        for v in golden("identity").as_array().unwrap() {
            canonical::identity(&unhex(v["hex"].as_str().unwrap()).unwrap()).unwrap();
        }
        for v in golden("canonical-record").as_array().unwrap() {
            let mut b = unhex(v["hex"].as_str().unwrap()).unwrap();
            canonical::record(&b, false).unwrap();
            for i in 0..b.len() {
                assert!(canonical::record(&b[..i], false).is_err())
            }
            b[4] = 2;
            assert!(canonical::record(&b, false).is_err())
        }
    }
    #[test]
    fn archives() {
        for v in golden("archive").as_array().unwrap() {
            let mut b = unhex(v["hex"].as_str().unwrap()).unwrap();
            let pin = v["root"].as_str().unwrap();
            assert_eq!(archive::verify(&b, pin, false).unwrap(), b);
            b[5] = 3;
            assert!(archive::verify(&b, pin, false).is_err())
        }
        let b = unhex(golden("archive-prefix-rle")["hex"].as_str().unwrap()).unwrap();
        let pin = hex(&b[b.len() - 32..]);
        let raw = archive::verify(&b, &pin, false).unwrap();
        assert_eq!(archive::verify(&raw, &pin, false).unwrap(), raw);
        assert!(archive::verify(&b[..b.len() - 1], &pin, false).is_err())
    }
    #[test]
    fn metadata() {
        let m = golden("portable-manifest");
        assert_eq!(
            metadata::manifest(m["utf8"].as_str().unwrap().as_bytes()).unwrap(),
            m["manifestDigest"]
        );
        let r = golden("reconstruction-receipt");
        let s = r["utf8"].as_str().unwrap();
        metadata::receipt(s.as_bytes()).unwrap();
        assert!(metadata::receipt(s.replace("golden", "changed").as_bytes()).is_err());
    }
}

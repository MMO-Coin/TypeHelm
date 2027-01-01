use ed25519_dalek::{PublicKey, Signature};
pub type Res<T> = Result<T, &'static str>;
pub fn require(ok: bool) -> Res<()> {
    if ok {
        Ok(())
    } else {
        Err("invalid field")
    }
}
pub struct Reader<'a>(pub &'a [u8]);
impl<'a> Reader<'a> {
    pub fn take(&mut self, n: usize) -> Res<&'a [u8]> {
        let (p, t) = self.0.split_at_checked(n).ok_or("truncated")?;
        self.0 = t;
        Ok(p)
    }
    fn size(&mut self) -> Res<usize> {
        let mut n = 0;
        for shift in [0, 7, 14] {
            let b = self.u8()? as usize;
            require((shift == 0 || b > 0) && (shift != 14 || b <= 3))?;
            n |= (b & 127) << shift;
            if b < 128 {
                return Ok(n);
            }
        }
        Err("size")
    }
    fn vector(&mut self) -> Res<&'a [u8]> {
        let size = self.size()?;
        self.take(size)
    }
    pub fn u8(&mut self) -> Res<u8> {
        Ok(self.take(1)?[0])
    }
    pub fn u16(&mut self) -> Res<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub fn u32(&mut self) -> Res<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    pub fn u64(&mut self) -> Res<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    pub fn text(&mut self) -> Res<&'a str> {
        let n = self.u8()?;
        std::str::from_utf8(self.take(n as usize)?).map_err(|_| "invalid text")
    }
    pub fn addr(&mut self) -> Res<&'a str> {
        let s = self.text()?;
        require(
            (32..=44).contains(&s.len())
                && bs58::decode(s).into_vec().map_err(|_| "address")?.len() == 32,
        )?;
        Ok(s)
    }
    pub fn opt(&mut self) -> Res<Option<u32>> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.u32()?)),
            _ => Err("bad tag"),
        }
    }
    pub fn blob(&mut self) -> Res<&'a [u8]> {
        let n = self.u32()?;
        self.take(n as usize)
    }
}
#[derive(PartialEq, Eq, PartialOrd, Ord, Debug)]
pub struct Id<'a> {
    pub chain: &'a str,
    pub program: &'a str,
    pub slot: u64,
    pub block: &'a str,
    index: u32,
    version: Option<u32>,
    scheme: &'a str,
    sig: &'a [u8],
    path: Vec<u32>,
    event: Option<u32>,
}
impl Id<'_> {
    pub fn precedes(&self, next: &Self) -> bool {
        self < next
            && (self.slot != next.slot
                || (self.block == next.block
                    && (self.index != next.index
                        || (self.version, self.scheme, self.sig)
                            == (next.version, next.scheme, next.sig))))
    }
}
pub fn identity(bytes: &[u8]) -> Res<Id<'_>> {
    let mut r = Reader(bytes);
    require(r.take(5)? == b"THID\x01")?;
    let chain = r.addr()?;
    let program = r.addr()?;
    let slot = r.u64()?;
    let block = r.addr()?;
    let index = r.u32()?;
    let version = r.opt()?;
    let scheme = r.text()?;
    require(
        scheme.len() <= 64
            && scheme.starts_with(|c: char| c.is_ascii_lowercase())
            && scheme.split(['.', '-']).all(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            }),
    )?;
    let n = r.u16()?;
    require((1..=4096).contains(&n))?;
    let sig = r.take(n as usize)?;
    let n = r.u8()?;
    require(n <= 64)?;
    let path = (0..n).map(|_| r.u32()).collect::<Res<Vec<_>>>()?;
    let event = r.opt()?;
    require((event.is_none() || n > 0) && r.0.is_empty())?;
    Ok(Id {
        chain,
        program,
        slot,
        block,
        index,
        version,
        scheme,
        sig,
        path,
        event,
    })
}
pub fn record(bytes: &[u8], signed: bool) -> Res<Id<'_>> {
    let mut r = Reader(bytes);
    require(bytes.len() <= 1 << 20 && r.take(5)? == b"THRC\x01")?;
    let id = identity(r.blob()?)?;
    let tx = r.blob()?;
    require(!tx.is_empty())?;
    match r.u8()? {
        0 => (),
        1 => {
            r.blob()?;
        }
        _ => return Err("metadata"),
    }
    require(r.0.is_empty())?;
    if signed {
        let v1 = id.version == Some(1);
        let mut wire = Reader(tx);
        if v1 {
            require(wire.u8()? == 129)?
        }
        let count = wire.u8()? as usize;
        require(
            (1..=12).contains(&count)
                && id.scheme == "ed25519"
                && tx.len() <= if v1 { 4096 } else { 1232 }
                && tx.len() > count * 64,
        )?;
        let (message, sigs) = if v1 {
            tx.split_at(tx.len() - count * 64)
        } else {
            let sigs = wire.take(count * 64)?;
            (wire.0, sigs)
        };
        require(id.sig == &sigs[..64])?;
        let mut t = Reader(message);
        if let Some(v) = id.version {
            require(v <= 1 && t.u8()? as u32 == 128 + v)?
        }
        require(t.u8()? as usize == count && (t.u8()? as usize) < count)?;
        let readonly = t.u8()? as usize;
        let (mask, instructions) = if v1 {
            let mask = t.u32()?;
            require(mask <= 31 && matches!(mask & 3, 0 | 3))?;
            t.take(32)?;
            let n = t.u8()?;
            require(n <= 64)?;
            (mask, n as usize)
        } else {
            (0, 0)
        };
        let keys = if v1 { t.u8()? as usize } else { t.size()? };
        require(keys >= count + readonly && keys <= if v1 { 64 } else { 256 })?;
        let addresses = t.take(keys * 32)?;
        let mut unique = std::collections::HashSet::new();
        require(addresses.chunks_exact(32).all(|pk| unique.insert(pk)))?;
        let mut needed = 0;
        let mut total = keys;
        if v1 {
            t.take(mask.count_ones() as usize * 4)?;
            let headers = t.take(4 * instructions)?;
            for h in headers.chunks_exact(4) {
                require((1..keys).contains(&(h[0] as usize)))?;
                for &ix in t.take(h[1] as usize)? {
                    needed = needed.max(ix as usize + 1)
                }
                t.take(u16::from_le_bytes([h[2], h[3]]) as usize)?;
            }
        } else {
            t.take(32)?;
            for _ in 0..t.size()? {
                require((1..keys).contains(&(t.u8()? as usize)))?;
                for &ix in t.vector()? {
                    needed = needed.max(ix as usize + 1)
                }
                t.vector()?;
            }
            if id.version == Some(0) {
                for _ in 0..t.size()? {
                    t.take(32)?;
                    let n = t.vector()?.len() + t.vector()?.len();
                    require(n > 0)?;
                    total += n
                }
            }
        }
        require(needed <= total && total <= 256 && t.0.is_empty())?;
        for (pk, sig) in addresses.chunks_exact(32).zip(sigs.chunks_exact(64)) {
            PublicKey::from_bytes(pk)
                .map_err(|_| "key")?
                .verify_strict(
                    message,
                    &Signature::from_bytes(sig).map_err(|_| "signature")?,
                )
                .map_err(|_| "signature")?;
        }
    }
    Ok(id)
}

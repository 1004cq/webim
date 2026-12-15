use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;
use wasm_bindgen::prelude::*;
use x25519_dalek::{PublicKey, StaticSecret};

// Each ordered, reliable channel has independent keys for each direction.
// The sequence is implicit: loss, replay or reordering fails authentication.
struct Stream {
    key: Aes256Gcm,
    seq: u64,
}

impl Stream {
    fn next_nonce(&mut self) -> Result<Nonce<aes_gcm::aead::consts::U12>, String> {
        self.seq = self.seq.checked_add(1).ok_or("counter exhausted")?;
        let mut nonce = Nonce::default();
        nonce[4..].copy_from_slice(&self.seq.to_be_bytes());
        Ok(nonce)
    }
}

#[wasm_bindgen]
pub struct Session {
    secret: Option<StaticSecret>,
    public: PublicKey,
    send: Vec<Stream>,
    recv: Vec<Stream>,
}

impl Session {
    pub fn fresh() -> Result<Self, String> {
        let mut bytes = [0; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| "randomness unavailable")?;
        let secret = StaticSecret::from(bytes);
        Ok(Self {
            public: PublicKey::from(&secret),
            secret: Some(secret),
            send: vec![],
            recv: vec![],
        })
    }
}

#[wasm_bindgen]
impl Session {
    pub fn public_key(&self) -> Vec<u8> {
        self.public.as_bytes().to_vec()
    }

    pub fn establish(&mut self, peer: &[u8], host: bool) -> Result<String, String> {
        let secret = self.secret.take().ok_or("already used")?;
        let bytes: [u8; 32] = peer.try_into().map_err(|_| "bad key")?;
        let shared = secret.diffie_hellman(&PublicKey::from(bytes));
        if !shared.was_contributory() || peer == self.public.as_bytes() {
            return Err("invalid peer".into());
        }
        let own = self.public.as_bytes().as_slice();
        let transcript = if host { [own, peer] } else { [peer, own] }.concat();
        let hk = Hkdf::<Sha256>::new(Some(&transcript), shared.as_bytes());
        let keys = |direction: u8| {
            (0..3)
                .map(|channel| {
                    let mut raw = [0; 32];
                    hk.expand(&[b'w', b'i', 1, direction, channel], &mut raw)
                        .unwrap();
                    Stream {
                        key: Aes256Gcm::new((&raw).into()),
                        seq: 0,
                    }
                })
                .collect()
        };
        self.send = keys(host as u8);
        self.recv = keys(!host as u8);
        let mut code = [0; 8];
        hk.expand(b"webim verification v1", &mut code).unwrap();
        Ok(code
            .chunks_exact(2)
            .map(|p| format!("{:02X}{:02X}", p[0], p[1]))
            .collect::<Vec<_>>()
            .join(" "))
    }

    pub fn seal(&mut self, channel: usize, data: &[u8]) -> Result<Vec<u8>, String> {
        let s = self.send.get_mut(channel).ok_or("invalid channel")?;
        let nonce = s.next_nonce()?;
        s.key
            .encrypt(&nonce, data)
            .map_err(|_| "encryption failed".into())
    }

    pub fn open(&mut self, channel: usize, data: &[u8]) -> Result<Vec<u8>, String> {
        let s = self.recv.get_mut(channel).ok_or("invalid channel")?;
        let nonce = s.next_nonce()?;
        s.key
            .decrypt(&nonce, data)
            .map_err(|_| "authentication failed".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_and_separation() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        let code = a.establish(&b.public_key(), true).unwrap();
        assert_eq!(code, b.establish(&a.public_key(), false).unwrap());
        assert!(a.establish(&b.public_key(), true).is_err());
        let first = a.seal(0, b"hello").unwrap();
        assert_ne!(first, b.seal(0, b"hello").unwrap());
        assert_ne!(first, a.seal(1, b"hello").unwrap());
        assert_ne!(first, a.seal(0, b"hello").unwrap());
        assert_eq!(b.open(0, &first).unwrap(), b"hello");
        assert!(b.open(0, &first).is_err());
        let mut bad = a.seal(2, b"data").unwrap();
        bad[0] ^= 1;
        assert!(b.open(2, &bad).is_err());
        assert!(Session::fresh().unwrap().establish(&[0; 32], true).is_err());
    }
}

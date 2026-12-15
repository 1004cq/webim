use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;
use wasm_bindgen::prelude::*;
use x25519_dalek::{PublicKey, StaticSecret};

/// One direction of one reliable, ordered DataChannel. The sender and receiver
/// reconstruct the same nonce locally; no sequence number travels on the wire.
/// Each sealed frame must be opened exactly once in order on that channel.
/// Channels may interleave freely because each has its own key and counter.
struct Stream {
    key: Aes256Gcm,
    seq: u64,
}

impl Stream {
    fn next_nonce(&mut self) -> Result<Nonce<aes_gcm::aead::consts::U12>, String> {
        // AES-GCM requires uniqueness per key, not unpredictability.
        // 96 bits = 32 zero bits || 64-bit big-endian sequence, starting at 1.
        // Reserve before AEAD and never roll back or wrap. If sending or
        // authentication fails, the caller must discard the session.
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
    /// Replacing a PeerConnection invalidates every stream. Never reset a
    /// counter under an old key, even if the previous handshake was partial.
    pub fn renew(&mut self) -> Result<(), String> {
        *self = Self::fresh()?;
        Ok(())
    }

    pub fn public_key(&self) -> Vec<u8> {
        self.public.as_bytes().to_vec()
    }

    pub fn establish(&mut self, peer: &[u8], host: bool) -> Result<String, String> {
        // One handshake per session: resetting counters requires fresh keys.
        let secret = self.secret.take().ok_or("already used")?;
        let bytes: [u8; 32] = peer.try_into().map_err(|_| "bad key")?;
        let shared = secret.diffie_hellman(&PublicKey::from(bytes));
        if !shared.was_contributory() || peer == self.public.as_bytes() {
            return Err("invalid peer".into());
        }
        let own = self.public.as_bytes().as_slice();
        let transcript = if host { [own, peer] } else { [peer, own] }.concat();
        let hk = Hkdf::<Sha256>::new(Some(&transcript), shared.as_bytes());
        // HKDF info binds the sender role and channel ID. This key separation
        // lets every stream safely start at the same nonce without a random prefix.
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
    fn nonce_layout_and_exhaustion() {
        let mut stream = Stream {
            key: Aes256Gcm::new_from_slice(&[0; 32]).unwrap(),
            seq: 0,
        };
        assert_eq!(&stream.next_nonce().unwrap()[..], &1u128.to_be_bytes()[4..]);
        stream.seq = 0xff;
        assert_eq!(
            &stream.next_nonce().unwrap()[..],
            &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]
        );

        stream.seq = u64::MAX - 1;
        assert_eq!(&stream.next_nonce().unwrap()[4..], &u64::MAX.to_be_bytes());
        assert!(stream.next_nonce().is_err());
        assert_eq!(stream.seq, u64::MAX);
    }

    #[test]
    fn only_within_channel_order_matters() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        a.establish(&b.public_key(), true).unwrap();
        b.establish(&a.public_key(), false).unwrap();

        let first = a.seal(1, b"one").unwrap();
        let file = a.seal(2, b"chunk").unwrap();
        assert_eq!(b.open(2, &file).unwrap(), b"chunk");
        assert_eq!(b.open(1, &first).unwrap(), b"one");

        // A missing or delayed frame leaves the receiver one nonce behind.
        let _delayed = a.seal(1, b"two").unwrap();
        let third = a.seal(1, b"three").unwrap();
        assert_eq!(b.open(1, &third).unwrap_err(), "authentication failed");
    }

    #[test]
    fn renewed_handshake_rejects_old_frames() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        let old = a.establish(&b.public_key(), true).unwrap();
        b.establish(&a.public_key(), false).unwrap();
        let frame = a.seal(0, b"ready").unwrap();
        a.renew().unwrap();
        b.renew().unwrap();
        assert!(a.seal(0, b"ready").is_err());
        let new = a.establish(&b.public_key(), true).unwrap();
        assert_ne!(old, new);
        assert_eq!(new, b.establish(&a.public_key(), false).unwrap());
        assert!(b.open(0, &frame).is_err());
    }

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

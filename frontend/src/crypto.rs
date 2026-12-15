use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;
use wasm_bindgen::prelude::*;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

type FrameNonce = Nonce<aes_gcm::aead::consts::U12>;

/// One direction of one reliable, ordered DataChannel. Only the chain key
/// survives a frame. Messages on other streams never advance this ratchet.
struct Stream {
    chain: Zeroizing<[u8; 32]>,
    seq: u64,
}

impl Stream {
    // Implicit nonce: 32 zero bits || 64-bit big-endian sequence, starting at 1.
    // No wrap, rollback, skipped frames or out-of-order delivery is allowed.
    fn next_nonce(&self) -> Result<FrameNonce, String> {
        let seq = self.seq.checked_add(1).ok_or("counter exhausted")?;
        let mut nonce = FrameNonce::default();
        nonce[4..].copy_from_slice(&seq.to_be_bytes());
        Ok(nonce)
    }

    fn derive(&self) -> Zeroizing<[u8; 64]> {
        // The chain is already a 256-bit HKDF output. Split HKDF-Expand
        // into a one-use AES key and a distinct successor chain key.
        let mut step = Zeroizing::new([0; 64]);
        Hkdf::<Sha256>::from_prk(self.chain.as_ref())
            .expect("32-byte HKDF-SHA256 PRK")
            .expand(b"webim symmetric ratchet v2", step.as_mut())
            .expect("64-byte HKDF-SHA256 output");
        step
    }

    fn process(
        &mut self,
        crypt: impl FnOnce(&Aes256Gcm, &FrameNonce) -> Result<Vec<u8>, String>,
    ) -> Result<Vec<u8>, String> {
        let nonce = self.next_nonce()?;
        let step = self.derive();
        let cipher = Aes256Gcm::new_from_slice(&step[..32]).expect("AES-256 key");
        let output = crypt(&cipher, &nonce)?;
        // Commit both values together only after sealing or authenticating.
        // If DataChannel.send then fails, discard the session, never rewind.
        self.chain.copy_from_slice(&step[32..]);
        self.seq += 1;
        Ok(output)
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
        let mut bytes = Zeroizing::new([0; 32]);
        getrandom::getrandom(bytes.as_mut()).map_err(|_| "randomness unavailable")?;
        let secret = StaticSecret::from(*bytes);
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
        // Version the root derivation so a v1 client fails authentication
        // on the first encrypted frame. Role and channel separate six chains.
        let keys = |direction: u8| {
            (0..3)
                .map(|channel| {
                    let mut chain = Zeroizing::new([0; 32]);
                    hk.expand(&[b'w', b'i', 2, direction, channel], chain.as_mut())
                        .expect("32-byte chain key");
                    Stream { chain, seq: 0 }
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
        s.process(|key, nonce| {
            key.encrypt(nonce, data)
                .map_err(|_| "encryption failed".into())
        })
    }

    pub fn open(&mut self, channel: usize, data: &[u8]) -> Result<Vec<u8>, String> {
        let s = self.recv.get_mut(channel).ok_or("invalid channel")?;
        s.process(|key, nonce| {
            key.decrypt(nonce, data)
                .map_err(|_| "authentication failed".into())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nonce_layout_and_exhaustion() {
        let mut stream = Stream {
            chain: Zeroizing::new([0; 32]),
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
        stream.process(|_, _| Ok(vec![])).unwrap();
        assert!(stream.process(|_, _| unreachable!()).is_err());
        assert_eq!(stream.seq, u64::MAX);
    }

    #[test]
    fn each_frame_rotates_the_aes_key_and_only_its_own_chain() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        a.establish(&b.public_key(), true).unwrap();
        b.establish(&a.public_key(), false).unwrap();
        for channel in [0, 1, 2, 1, 2, 0] {
            let before = a.send[channel].derive();
            let reverse = b.send[channel].derive();
            let other = a.send[(channel + 1) % 3].derive();
            assert_eq!(before, b.recv[channel].derive());
            assert_ne!(before, reverse);
            assert_ne!(before, other);

            let frame = a.seal(channel, b"same input").unwrap();
            let after = a.send[channel].derive();
            assert_ne!(before[..32], after[..32]);
            assert_eq!(&before[32..], &a.send[channel].chain[..]);
            assert_eq!(before, b.recv[channel].derive());
            assert_eq!(b.open(channel, &frame).unwrap(), b"same input");
            assert_eq!(after, b.recv[channel].derive());
            assert_eq!(reverse, b.send[channel].derive());
            assert_eq!(other, a.send[(channel + 1) % 3].derive());
        }
    }

    #[test]
    fn failed_authentication_does_not_consume_a_ratchet_step() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        a.establish(&b.public_key(), true).unwrap();
        b.establish(&a.public_key(), false).unwrap();
        let frame = a.seal(1, b"hello").unwrap();
        let mut forged = frame.clone();
        forged[0] ^= 1;
        let initial = b.recv[1].derive();
        assert!(b.open(1, &forged).is_err());
        assert_eq!(b.recv[1].seq, 0);
        assert_eq!(b.recv[1].derive(), initial);
        assert_eq!(b.open(1, &frame).unwrap(), b"hello");
        let next = b.recv[1].derive();
        assert!(b.open(1, &frame).is_err());
        assert_eq!(b.recv[1].seq, 1);
        assert_eq!(b.recv[1].derive(), next);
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

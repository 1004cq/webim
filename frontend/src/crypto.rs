use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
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
            .expand(b"webim symmetric ratchet v3", step.as_mut())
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

// Versioned hello: one ephemeral handshake key and three independently
// generated initial ratchet keys. Bind every byte to the safety code.
const VERSION: &[u8; 4] = b"WIM3";
const STREAMS: usize = 3;
const HELLO: usize = 4 + 32 * (1 + STREAMS);

fn fresh_secret() -> Result<StaticSecret, String> {
    let mut bytes = Zeroizing::new([0; 32]);
    getrandom::getrandom(bytes.as_mut()).map_err(|_| "randomness unavailable")?;
    Ok(StaticSecret::from(*bytes))
}

type Key = Zeroizing<[u8; 32]>;

struct Ratchet {
    root: Key,
    local: StaticSecret,
    header: PublicKey,
    remote: PublicKey,
    // Only the host goes first. Receiving a new authenticated DH header
    // transfers the turn. Rotate lazily, on the next outbound frame.
    rotate: bool,
}

impl Ratchet {
    fn step(&self, local: &StaticSecret, remote: &PublicKey) -> Result<(Key, Stream), String> {
        let shared = local.diffie_hellman(remote);
        if !shared.was_contributory() {
            return Err("invalid ratchet key".into());
        }
        let hk = Hkdf::<Sha256>::new(Some(self.root.as_ref()), shared.as_bytes());
        let mut root = Zeroizing::new([0; 32]);
        let mut chain = Zeroizing::new([0; 32]);
        hk.expand(b"webim v3 dh root", root.as_mut()).unwrap();
        hk.expand(b"webim v3 dh chain", chain.as_mut()).unwrap();
        Ok((root, Stream { chain, seq: 0 }))
    }
}

#[wasm_bindgen]
pub struct Session {
    secret: Option<StaticSecret>,
    public: Vec<u8>,
    initial: Vec<StaticSecret>,
    ratchets: Vec<Ratchet>,
    send: Vec<Stream>,
    recv: Vec<Stream>,
}

impl Session {
    pub fn fresh() -> Result<Self, String> {
        let secret = fresh_secret()?;
        let mut public = VERSION.to_vec();
        public.extend_from_slice(PublicKey::from(&secret).as_bytes());
        let mut initial = Vec::new();
        for _ in 0..STREAMS {
            let key = fresh_secret()?;
            public.extend_from_slice(PublicKey::from(&key).as_bytes());
            initial.push(key);
        }
        Ok(Self {
            public,
            initial,
            secret: Some(secret),
            ratchets: vec![],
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
        self.public.clone()
    }

    pub fn establish(&mut self, peer: &[u8], host: bool) -> Result<String, String> {
        // One handshake per session: resetting counters requires fresh keys.
        let secret = self.secret.take().ok_or("already used")?;
        if peer.len() != HELLO || !peer.starts_with(VERSION) || peer[4..36] == self.public[4..36] {
            return Err("incompatible or reflected handshake".into());
        }
        let bytes: [u8; 32] = peer[4..36].try_into().unwrap();
        let shared = secret.diffie_hellman(&PublicKey::from(bytes));
        if !shared.was_contributory() {
            return Err("invalid peer".into());
        }
        let own = self.public.as_slice();
        let transcript = if host { [own, peer] } else { [peer, own] }.concat();
        let hk = Hkdf::<Sha256>::new(Some(&transcript), shared.as_bytes());
        for (index, local) in self.initial.drain(..).enumerate() {
            let offset = 36 + index * 32;
            let remote = PublicKey::from(<[u8; 32]>::try_from(&peer[offset..offset + 32]).unwrap());
            if !local.diffie_hellman(&remote).was_contributory() {
                return Err("invalid initial ratchet key".into());
            }
            let mut root = Zeroizing::new([0; 32]);
            hk.expand(&[b'w', b'i', 3, 2, index as u8], root.as_mut())
                .unwrap();
            self.ratchets.push(Ratchet {
                root,
                header: PublicKey::from(&local),
                local,
                remote,
                rotate: host,
            });
        }
        let keys = |direction: u8| {
            (0..STREAMS as u8)
                .map(|channel| {
                    let mut chain = Zeroizing::new([0; 32]);
                    hk.expand(&[b'w', b'i', 3, direction, channel], chain.as_mut())
                        .expect("32-byte chain key");
                    Stream { chain, seq: 0 }
                })
                .collect()
        };
        self.send = keys(host as u8);
        self.recv = keys(!host as u8);
        let mut code = [0; 8];
        hk.expand(b"webim verification v3", &mut code).unwrap();
        Ok(code
            .chunks_exact(2)
            .map(|p| format!("{:02X}{:02X}", p[0], p[1]))
            .collect::<Vec<_>>()
            .join(" "))
    }

    pub fn seal(&mut self, channel: usize, data: &[u8]) -> Result<Vec<u8>, String> {
        let stream = self.send.get_mut(channel).ok_or("invalid channel")?;
        let dh = &mut self.ratchets[channel];
        let encrypt = |stream: &mut Stream, header: &PublicKey| {
            let ciphertext = stream.process(|key, nonce| {
                key.encrypt(
                    nonce,
                    Payload {
                        msg: data,
                        aad: header.as_bytes(),
                    },
                )
                .map_err(|_| "encryption failed".into())
            })?;
            let mut frame = header.as_bytes().to_vec();
            frame.extend_from_slice(&ciphertext);
            Ok::<_, String>(frame)
        };
        if !dh.rotate {
            return encrypt(stream, &dh.header);
        }
        let local = fresh_secret()?;
        let (root, mut next) = dh.step(&local, &dh.remote)?;
        let header = PublicKey::from(&local);
        let frame = encrypt(&mut next, &header)?;
        dh.header = header;
        *stream = next;
        dh.root = root;
        dh.local = local;
        dh.rotate = false;
        Ok(frame)
    }

    pub fn open(&mut self, channel: usize, data: &[u8]) -> Result<Vec<u8>, String> {
        let stream = self.recv.get_mut(channel).ok_or("invalid channel")?;
        let dh = &mut self.ratchets[channel];
        if data.len() < 48 {
            return Err("short frame".into());
        }
        let (header, msg) = data.split_at(32);
        let decrypt = |key: &Aes256Gcm, nonce: &FrameNonce| {
            key.decrypt(nonce, Payload { msg, aad: header })
                .map_err(|_| "authentication failed".into())
        };
        if header == dh.remote.as_bytes() {
            return stream.process(decrypt);
        }
        // Reliable, ordered channel: never cache skipped keys. A purported
        // new DH epoch cannot mutate the root or either chain before AEAD.
        if dh.rotate {
            return Err("unexpected ratchet turn".into());
        }
        let remote = PublicKey::from(<[u8; 32]>::try_from(header).unwrap());
        let (root, mut next) = dh.step(&dh.local, &remote)?;
        let plain = next.process(decrypt)?;
        *stream = next;
        dh.root = root;
        dh.remote = remote;
        dh.rotate = true;
        Ok(plain)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generated independently with Python cryptography, see tests/ratchet_vector.py.
    // Fixed keys exist only in native tests.
    #[test]
    fn wim3_known_answer() {
        fn fixed(n: u8) -> StaticSecret {
            StaticSecret::from([n; 32])
        }
        let hello = |start: u8| {
            let mut out = VERSION.to_vec();
            for n in start..start + 4 {
                out.extend_from_slice(PublicKey::from(&fixed(n)).as_bytes());
            }
            out
        };
        let mut guest = Session {
            secret: Some(fixed(5)),
            public: hello(5),
            initial: (6..=8).map(fixed).collect(),
            ratchets: vec![],
            send: vec![],
            recv: vec![],
        };
        assert_eq!(
            guest.establish(&hello(1), false).unwrap(),
            "4E7D 8C36 0332 64C7"
        );
        let bytes = |hex: &str| {
            (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect::<Vec<_>>()
        };
        let frame = bytes("57db4b359f23ae5e146e4e2512056704722506348c150c14753d0c933d04d4218cfa0a81a802e8e1ba1ac50c1eaf668f3a3070a66f");
        assert_eq!(guest.open(0, &frame).unwrap(), b"ready");
        assert_eq!(
            guest.ratchets[0].root.as_slice(),
            bytes("aaba5aa787b3f8a38571cc651b4879483b03639c3c252ac238714150d2185ec6")
        );
    }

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
        // Exercise the symmetric chain after the initial DH step.
        for channel in 0..STREAMS {
            let first = a.seal(channel, b"start").unwrap();
            b.open(channel, &first).unwrap();
        }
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
    fn simultaneous_sends_alternating_dh_and_untrusted_headers() {
        let mut a = Session::fresh().unwrap();
        let mut b = Session::fresh().unwrap();
        a.establish(&b.public_key(), true).unwrap();
        b.establish(&a.public_key(), false).unwrap();
        let file_root = a.ratchets[2].root.clone();
        for _ in 0..8 {
            let old = b.ratchets[1].root.clone();
            let cross = b.seal(1, b"crossing").unwrap();
            // Deliver the previous answer before the host's next turn.
            a.open(1, &cross).unwrap();
            let frame = a.seal(1, b"turn").unwrap();
            let mut bad = frame.clone();
            bad[0] ^= 1;
            let before = b.ratchets[1].root.clone();
            assert!(b.open(1, &bad).is_err());
            assert_eq!(before, b.ratchets[1].root);
            assert_eq!(b.open(1, &frame).unwrap(), b"turn");
            assert_ne!(old, b.ratchets[1].root);
            assert_eq!(a.ratchets[1].root, b.ratchets[1].root);
            assert_eq!(file_root, b.ratchets[2].root);
            assert!(b.open(1, &frame).is_err());
        }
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

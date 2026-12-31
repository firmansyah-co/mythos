//! Signed Logic program verification and two-slot selection, independent of flash or file I/O.
//! A host supplies a trusted, non-revoked public key. Persist the trial state before executing
//! the candidate and record success only after a bounded scan. A reset during a trial therefore
//! leaves the previously confirmed slot selected.
use super::{
    check_monotonic_activation, validate_envelope, ArtifactRevision, EnvelopeInfo, ResourceLimits,
};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const AUTH_DOMAIN: &[u8] = b"MYTHOS-ARTIFACT-AUTH-V1\0";
pub const MAX_BUDGET: u32 = 5_000_000;
/// Exact in JavaScript clients, which review and send these revisions.
pub const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Target {
    Rp2040,
    Esp32,
}

impl Target {
    /// MythOS MLAR identifiers for the two compiler profiles. These are not board IDs.
    pub const fn id(self) -> u32 {
        match self {
            Self::Rp2040 => u32::from_le_bytes(*b"RP20"),
            Self::Esp32 => u32::from_le_bytes(*b"ES32"),
        }
    }
    pub const fn limits(self) -> ResourceLimits {
        ResourceLimits {
            memory: match self {
                Self::Rp2040 => 64 * 1024,
                Self::Esp32 => 128 * 1024,
            },
            stack_depth: 64,
            call_depth: 16,
        }
    }
    pub const fn max_code(self) -> usize {
        match self {
            Self::Rp2040 => 512 * 1024,
            Self::Esp32 => 1024 * 1024,
        }
    }
}

/// The parsed fields are borrowed from the exact message supplied to Ed25519.
#[derive(Debug)]
pub struct Message<'a> {
    pub name: &'a str,
    pub version: &'a str,
    pub revision: u64,
    pub envelope: &'a [u8],
    pub info: EnvelopeInfo,
}

fn take<'a>(bytes: &mut &'a [u8], n: usize) -> Result<&'a [u8], &'static str> {
    let (part, rest) = bytes
        .split_at_checked(n)
        .ok_or("truncated signed message")?;
    *bytes = rest;
    Ok(part)
}

fn number(bytes: &mut &[u8]) -> Result<u64, &'static str> {
    Ok(u64::from_le_bytes(
        take(bytes, 8)?.try_into().map_err(|_| "invalid integer")?,
    ))
}

fn field<'a>(bytes: &mut &'a [u8]) -> Result<&'a [u8], &'static str> {
    let n = usize::try_from(number(bytes)?).map_err(|_| "field too large")?;
    take(bytes, n)
}

/// Check the canonical PC V1 message before signing. Embedded programs require a revision.
pub fn inspect(mut bytes: &[u8], target: Target) -> Result<Message<'_>, &'static str> {
    if take(&mut bytes, AUTH_DOMAIN.len())? != AUTH_DOMAIN
        || take(&mut bytes, 4)? != target.id().to_le_bytes()
    {
        return Err("wrong signing domain or target profile");
    }
    if take(&mut bytes, 1)? != [1] {
        return Err("missing artifact revision");
    }
    let revision = number(&mut bytes)?;
    if !(1..=MAX_REVISION).contains(&revision) {
        return Err("invalid artifact revision");
    }
    let text = |v| core::str::from_utf8(v).map_err(|_| "invalid program identity");
    let name = text(field(&mut bytes)?)?;
    let version = text(field(&mut bytes)?)?;
    if [name, version]
        .iter()
        .any(|s| s.trim().is_empty() || s.len() > 256 || s.chars().any(char::is_control))
    {
        return Err("invalid program identity");
    }
    let envelope = field(&mut bytes)?;
    if !bytes.is_empty() {
        return Err("unexpected data after envelope");
    }
    let info = validate_envelope(envelope, target.id(), target.limits())
        .map_err(|_| "invalid MLAR envelope or target limits exceeded")?;
    if info.artifact.code_size > target.max_code() || !(1..=MAX_BUDGET).contains(&info.cycle_budget)
    {
        return Err("code size or scan budget exceeds target policy");
    }
    Ok(Message {
        name,
        version,
        revision,
        envelope,
        info,
    })
}

/// Only signature verification produces this identity.
#[derive(Debug)]
pub struct Verified<'a> {
    message: Message<'a>,
    digest: [u8; 32],
}

impl Verified<'_> {
    pub fn message(&self) -> &Message<'_> {
        &self.message
    }
    pub fn matches(&self, slot: Slot) -> bool {
        self.message.revision == slot.revision && self.digest == slot.digest
    }
}

pub fn verify<'a>(
    bytes: &'a [u8],
    target: Target,
    public_key: &[u8; 32],
    signature: &[u8; 64],
) -> Result<Verified<'a>, &'static str> {
    let key = VerifyingKey::from_bytes(public_key).map_err(|_| "invalid Ed25519 public key")?;
    key.verify_strict(bytes, &Signature::from_bytes(signature))
        .map_err(|_| "invalid Ed25519 signature")?;
    Ok(Verified {
        message: inspect(bytes, target)?,
        digest: Sha256::digest(bytes).into(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Bank {
    A,
    B,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub bank: Bank,
    pub revision: u64,
    digest: [u8; 32],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Staged,
    Trial,
    Previous,
}

/// Persistent selector, stored separately from the two artifact bodies.
/// The high-water mark includes discarded, failed and rolled-back revisions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Banks {
    highest: u64,
    // An explicitly empty slot is valid. A partially written selector must fail closed.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    active: Option<Slot>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    other: Option<(Phase, Slot)>,
}

impl Banks {
    pub fn highest(&self) -> u64 {
        self.highest
    }
    pub fn active(&self) -> Option<Slot> {
        self.active
    }
    pub fn other(&self) -> Option<(Phase, Slot)> {
        self.other
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        let valid = |s: Slot| s.revision > 0 && s.revision <= self.highest;
        if self.highest > MAX_REVISION || self.active.is_some_and(|s| !valid(s)) {
            return Err("invalid active revision");
        }
        if let Some((phase, s)) = self.other {
            if !valid(s) || self.active.is_some_and(|a| a.bank == s.bank) {
                return Err("invalid bank selector");
            }
            let ordered = match phase {
                Phase::Previous => self.active.is_some_and(|a| a.revision > s.revision),
                _ => {
                    s.revision == self.highest
                        && self.active.is_none_or(|a| a.revision < s.revision)
                }
            };
            if !ordered {
                return Err("inconsistent bank revisions");
            }
        }
        Ok(())
    }

    /// The host writes the inactive slot before publishing this updated selector.
    pub fn stage(&mut self, artifact: &Verified<'_>) -> Result<Slot, &'static str> {
        self.validate()?;
        if matches!(self.other, Some((Phase::Staged | Phase::Trial, _))) {
            return Err("finish or discard the pending revision first");
        }
        let revision = artifact.message.revision;
        check_monotonic_activation(
            Some(ArtifactRevision(self.highest)),
            Some(ArtifactRevision(revision)),
        )
        .map_err(|_| "revision must exceed every previously staged revision")?;
        let bank = if self.active.is_some_and(|s| s.bank == Bank::A) {
            Bank::B
        } else {
            Bank::A
        };
        let slot = Slot {
            bank,
            revision,
            digest: artifact.digest,
        };
        self.highest = revision;
        self.other = Some((Phase::Staged, slot));
        Ok(slot)
    }

    pub fn begin_trial(&mut self, revision: u64) -> Result<Slot, &'static str> {
        let slot = self.expected(Phase::Staged, revision)?;
        self.other = Some((Phase::Trial, slot));
        Ok(slot)
    }

    pub fn expected(&self, phase: Phase, revision: u64) -> Result<Slot, &'static str> {
        self.validate()?;
        match self.other {
            Some((p, slot)) if phase == p && revision == slot.revision => Ok(slot),
            _ => Err("bank state or revision changed, refresh and review"),
        }
    }

    /// Confirm after health checks, or explicitly return to the previous known-good slot.
    /// Rolling back consumes the fallback, never promoting the rejected image again.
    pub fn confirm(&mut self, verified: &Verified<'_>) -> Result<(), &'static str> {
        self.validate()?;
        let Some((phase @ (Phase::Trial | Phase::Previous), slot)) = self.other else {
            return Err("no trial or previous slot to confirm");
        };
        if !verified.matches(slot) {
            return Err("artifact no longer matches the selected slot");
        }
        self.other = self
            .active
            .filter(|_| phase == Phase::Trial)
            .map(|a| (Phase::Previous, a));
        self.active = Some(slot);
        Ok(())
    }

    pub fn discard(&mut self) {
        self.other = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{envelope_size, write_envelope};
    use ed25519_dalek::{Signer, SigningKey};
    use std::{vec, vec::Vec};

    fn message(revision: u64, budget: u32) -> Vec<u8> {
        let code = include_bytes!(
            "../../mythos-logic-compiler/tests/fixtures/format1/integers_and_control.mlbc"
        );
        let target = Target::Rp2040;
        let mut envelope = vec![0; envelope_size(code.len()).unwrap()];
        write_envelope(&mut envelope, code, target.id(), target.limits(), budget).unwrap();
        let mut message = AUTH_DOMAIN.to_vec();
        message.extend(target.id().to_le_bytes());
        message.push(1);
        message.extend(revision.to_le_bytes());
        for field in [b"Main".as_slice(), b"build", &envelope] {
            message.extend((field.len() as u64).to_le_bytes());
            message.extend(field);
        }
        message
    }

    fn verified(bytes: &[u8]) -> Verified<'_> {
        let producer = SigningKey::from_bytes(&[12; 32]);
        let signature = producer.sign(bytes);
        verify(
            bytes,
            Target::Rp2040,
            producer.verifying_key().as_bytes(),
            &signature.to_bytes(),
        )
        .unwrap()
    }

    #[test]
    fn canonical_message_has_no_optional_or_unchecked_bytes() {
        let check = |bytes: &[u8]| inspect(bytes, Target::Rp2040).is_ok();
        let good = message(MAX_REVISION, MAX_BUDGET);
        assert!(check(&good));
        for end in 0..good.len() {
            assert!(!check(&good[..end]));
        }
        assert!(inspect(&good, Target::Esp32).is_err());
        for (revision, budget) in [(0, 1), (MAX_REVISION + 1, 1), (1, 0), (1, MAX_BUDGET + 1)] {
            assert!(!check(&message(revision, budget)));
        }
        let mut extra = good.clone();
        extra.push(0);
        assert!(!check(&extra));
        let mut invalid_length = good.clone();
        let offset = AUTH_DOMAIN.len() + 5 + 8;
        invalid_length[offset..offset + 8].copy_from_slice(&u64::MAX.to_le_bytes());
        assert!(!check(&invalid_length));
        for at in [0, AUTH_DOMAIN.len() + 4, offset + 8, good.len() - 1] {
            let mut changed = good.clone();
            changed[at] = 0;
            if changed == good {
                changed[at] = 1;
            }
            assert!(!check(&changed));
        }
    }

    #[test]
    fn trial_is_bound_to_the_digest_and_never_reuses_a_reserved_revision() {
        let first = message(1, 500);
        let replacement = message(1, 600);
        let second = message(2, 500);
        let first = verified(&first);
        let second = verified(&second);
        let mut banks = Banks::default();
        let a = banks.stage(&first).unwrap();
        assert!(banks.confirm(&first).is_err());
        assert!(banks.begin_trial(2).is_err());
        banks.begin_trial(1).unwrap();
        assert!(banks.confirm(&verified(&replacement)).is_err());
        assert_eq!(banks.active(), None);
        banks.confirm(&first).unwrap();
        assert_eq!(banks.stage(&second).unwrap().bank, Bank::B);
        assert!(banks.stage(&second).is_err());
        banks.begin_trial(2).unwrap();
        assert_eq!(banks.active(), Some(a));
        banks.discard();
        assert!(banks.stage(&second).is_err());
        assert_eq!(banks.active(), Some(a));
        banks.other = Some((Phase::Previous, a));
        assert!(banks.validate().is_err());
    }
}

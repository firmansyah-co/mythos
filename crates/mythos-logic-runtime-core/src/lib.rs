//! Portable lifecycle for a MythOS logic runtime.
//!
//! The host-side runtime module translates JSON and tag-bus messages into this contract. An
//! embedded target can use the same type without Tokio, a filesystem, JSON or a heap. The scan
//! path owns fixed buffers and never allocates.
#![no_std]
#![forbid(unsafe_code)]

#[cfg(test)]
extern crate std;

pub mod banks;

use mythos_logic_vm::{cold_start, scan, Fault, Frame, Limits, LoadError, Program, ScanReport};

/// The four bytes that identify a signed-artifact envelope's unsigned wire format.
///
/// Signing is deliberately outside this no-std crate. A host or device agent verifies a
/// signature before calling [`validate_envelope`], while this layer verifies the shape,
/// resource metadata and checksums that every target needs.
pub const ENVELOPE_MAGIC: [u8; 4] = *b"MLAR";
/// The current envelope header version.
pub const ENVELOPE_VERSION: u16 = 1;
/// Bytes before an envelope payload.
pub const ENVELOPE_HEADER_SIZE: usize = 32;
/// Bytes of the envelope checksum after the payload.
pub const ENVELOPE_TRAILER_SIZE: usize = 4;

/// Resource limits selected by a target profile before an artifact is accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResourceLimits {
    pub memory: usize,
    pub stack_depth: usize,
    pub call_depth: usize,
}

/// Monotonic identity used by a host activation policy. This is separate from the compiler's
/// content hash, which identifies bytes but has no ordering semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ArtifactRevision(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActivationError {
    MissingCandidateRevision,
    NotMonotonic {
        active: ArtifactRevision,
        candidate: ArtifactRevision,
    },
}

/// Check the optional host activation policy without changing legacy MLAR v1 behavior.
/// Callers opt into this policy when they have an active revision record.
pub const fn check_monotonic_activation(
    active: Option<ArtifactRevision>,
    candidate: Option<ArtifactRevision>,
) -> Result<ArtifactRevision, ActivationError> {
    let Some(candidate) = candidate else {
        return Err(ActivationError::MissingCandidateRevision);
    };
    if let Some(active) = active {
        if candidate.0 <= active.0 {
            return Err(ActivationError::NotMonotonic { active, candidate });
        }
    }
    Ok(candidate)
}

/// The dimensions of an artifact that passed validation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArtifactInfo {
    pub format_version: u16,
    pub memory_size: usize,
    pub code_size: usize,
    pub stack_depth: usize,
    pub call_depth: usize,
}

/// Metadata carried by an artifact envelope after it has passed all checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnvelopeInfo {
    pub envelope_version: u16,
    /// Identifier for the hardware or runtime profile that is allowed to consume the artifact.
    pub target_profile: u32,
    /// Maximum instructions a host may give one scan of this artifact.
    pub cycle_budget: u32,
    pub payload_size: usize,
    pub payload_crc32: u32,
    pub artifact: ArtifactInfo,
}

/// Why an artifact envelope was rejected before it reached a runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeError {
    WrongLength,
    NotAnEnvelope,
    UnsupportedVersion(u16),
    Corrupt,
    TargetProfileMismatch { expected: u32, actual: u32 },
    MetadataMismatch,
    PayloadTooLarge,
    InvalidArtifact(LoadError),
}

/// Why an output buffer could not receive an envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeWriteError {
    OutputTooSmall { needed: usize, actual: usize },
    PayloadTooLarge,
    InvalidArtifact(LoadError),
}

/// The length of an envelope containing a payload of `payload_size` bytes.
pub const fn envelope_size(payload_size: usize) -> Option<usize> {
    match ENVELOPE_HEADER_SIZE.checked_add(payload_size) {
        Some(n) => n.checked_add(ENVELOPE_TRAILER_SIZE),
        None => None,
    }
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn put_u16(bytes: &mut [u8], offset: usize, value: u16) {
    bytes[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

fn put_u32(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

/// Return the MLBC payload from an envelope after checking its framing and checksums.
///
/// This helper does not check the target profile or VM limits. Call [`validate_envelope`] before
/// accepting an artifact for execution.
pub fn envelope_payload(bytes: &[u8]) -> Result<&[u8], EnvelopeError> {
    if bytes.len() < ENVELOPE_HEADER_SIZE + ENVELOPE_TRAILER_SIZE {
        return Err(EnvelopeError::WrongLength);
    }
    if bytes[..4] != ENVELOPE_MAGIC {
        return Err(EnvelopeError::NotAnEnvelope);
    }
    let version = u16_at(bytes, 4);
    if version != ENVELOPE_VERSION {
        return Err(EnvelopeError::UnsupportedVersion(version));
    }
    let payload_size =
        usize::try_from(u32_at(bytes, 24)).map_err(|_| EnvelopeError::PayloadTooLarge)?;
    let total = envelope_size(payload_size).ok_or(EnvelopeError::PayloadTooLarge)?;
    if total != bytes.len() {
        return Err(EnvelopeError::WrongLength);
    }
    let payload_end = ENVELOPE_HEADER_SIZE + payload_size;
    let payload = &bytes[ENVELOPE_HEADER_SIZE..payload_end];
    if mythos_logic_vm::crc32(payload) != u32_at(bytes, 28)
        || mythos_logic_vm::crc32(&bytes[..payload_end]) != u32_at(bytes, payload_end)
    {
        return Err(EnvelopeError::Corrupt);
    }
    Ok(payload)
}

/// Validate an envelope without allocating target working buffers.
pub fn validate_envelope(
    bytes: &[u8],
    target_profile: u32,
    limits: ResourceLimits,
) -> Result<EnvelopeInfo, EnvelopeError> {
    let payload = envelope_payload(bytes)?;
    let actual_profile = u32_at(bytes, 8);
    if actual_profile != target_profile {
        return Err(EnvelopeError::TargetProfileMismatch {
            expected: target_profile,
            actual: actual_profile,
        });
    }
    let artifact = validate(payload, limits).map_err(EnvelopeError::InvalidArtifact)?;
    let memory = u32_at(bytes, 12);
    let stack = u16_at(bytes, 16);
    let calls = u16_at(bytes, 18);
    if usize::try_from(memory).ok() != Some(artifact.memory_size)
        || usize::from(stack) != artifact.stack_depth
        || usize::from(calls) != artifact.call_depth
    {
        return Err(EnvelopeError::MetadataMismatch);
    }
    Ok(EnvelopeInfo {
        envelope_version: u16_at(bytes, 4),
        target_profile,
        cycle_budget: u32_at(bytes, 20),
        payload_size: payload.len(),
        payload_crc32: u32_at(bytes, 28),
        artifact,
    })
}

/// Write a validated MLBC payload into an envelope without allocating.
pub fn write_envelope(
    output: &mut [u8],
    payload: &[u8],
    target_profile: u32,
    limits: ResourceLimits,
    cycle_budget: u32,
) -> Result<usize, EnvelopeWriteError> {
    let artifact = validate(payload, limits).map_err(EnvelopeWriteError::InvalidArtifact)?;
    let payload_size =
        u32::try_from(payload.len()).map_err(|_| EnvelopeWriteError::PayloadTooLarge)?;
    let needed = envelope_size(payload.len()).ok_or(EnvelopeWriteError::PayloadTooLarge)?;
    if output.len() < needed {
        return Err(EnvelopeWriteError::OutputTooSmall {
            needed,
            actual: output.len(),
        });
    }
    output[..4].copy_from_slice(&ENVELOPE_MAGIC);
    put_u16(output, 4, ENVELOPE_VERSION);
    put_u16(output, 6, 0);
    put_u32(output, 8, target_profile);
    put_u32(output, 12, artifact.memory_size as u32);
    put_u16(output, 16, artifact.stack_depth as u16);
    put_u16(output, 18, artifact.call_depth as u16);
    put_u32(output, 20, cycle_budget);
    put_u32(output, 24, payload_size);
    put_u32(output, 28, mythos_logic_vm::crc32(payload));
    output[ENVELOPE_HEADER_SIZE..ENVELOPE_HEADER_SIZE + payload.len()].copy_from_slice(payload);
    let end = ENVELOPE_HEADER_SIZE + payload.len();
    put_u32(output, end, mythos_logic_vm::crc32(&output[..end]));
    Ok(needed)
}

/// Validate an artifact without allocating the target's working buffers.
///
/// Host adapters use this function before they construct their own scheduler state. Firmware
/// uses [`Runtime::load`] when it wants the fixed-capacity instance as well.
pub fn validate(bytes: &[u8], limits: ResourceLimits) -> Result<ArtifactInfo, LoadError> {
    let program_limits = Limits {
        memory: limits.memory,
        stack_depth: limits.stack_depth,
        call_depth: limits.call_depth,
    };
    let program = Program::load_within(bytes, &program_limits)?;
    Ok(ArtifactInfo {
        format_version: program.format_version(),
        memory_size: program.memory_size(),
        code_size: program.code_size(),
        stack_depth: program.stack_depth(),
        call_depth: program.call_depth(),
    })
}

/// The lifecycle state that a host exposes to an operator or supervisory service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// The bytecode is validated and the initial image is loaded, but scans are disabled.
    Loaded,
    /// Scans are allowed.
    Running,
    /// Scans were stopped and outputs must remain at their configured safe values.
    Stopped,
    /// A VM fault stopped the runtime and outputs must remain safe until a cold restart.
    Faulted,
}

/// A failure returned by [`Runtime::scan`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunError {
    /// The host asked for a scan while the runtime was not running.
    NotRunning(State),
    /// The VM rejected or faulted the scan.
    Fault(Fault),
}

/// A snapshot operation failed because the supplied buffer did not match the program memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotError {
    /// The caller supplied a buffer with a different length than the loaded program memory.
    WrongSize { expected: usize, actual: usize },
    /// A snapshot may only be restored while the runtime is stopped or freshly loaded.
    RuntimeRunning,
    /// A snapshot cannot clear the fault latch. Initialize a fresh image first.
    FaultRequiresColdRestart,
}

/// Why a runtime cannot be started without a cold restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartError<F = Fault> {
    AlreadyRunning,
    FaultRequiresColdRestart(F),
}

/// Identifies one uninterrupted RUN of one lifecycle. Only compare epochs from the same instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanEpoch(u64);

/// Shared lifecycle for a fixed-buffer runtime or a host scheduling several programs.
/// The host owns the memory images. A piece running outside its lock may commit a result
/// or a fault only if the epoch it started under is still current when it takes the lock.
pub struct Lifecycle<F> {
    state: State,
    fault: Option<F>,
    epoch: ScanEpoch,
}

impl<F> Lifecycle<F> {
    pub const fn loaded() -> Self {
        Self {
            state: State::Loaded,
            fault: None,
            epoch: ScanEpoch(0),
        }
    }

    pub fn state(&self) -> State {
        self.state
    }

    pub fn fault(&self) -> Option<&F> {
        self.fault.as_ref()
    }

    pub fn safe_outputs_required(&self) -> bool {
        self.state != State::Running
    }

    /// No scan can start or publish while the safe-output latch is engaged.
    pub fn scan_epoch(&self) -> Option<ScanEpoch> {
        (!self.safe_outputs_required()).then_some(self.epoch)
    }

    pub fn accepts(&self, epoch: ScanEpoch) -> bool {
        self.scan_epoch() == Some(epoch)
    }

    /// Call only after the adapter has initialized a fresh image for every program.
    pub fn image_loaded(&mut self) {
        self.state = State::Loaded;
        self.fault = None;
    }

    pub fn start(&mut self) -> Result<(), StartError<F>>
    where
        F: Clone,
    {
        if let Some(fault) = &self.fault {
            return Err(StartError::FaultRequiresColdRestart(fault.clone()));
        }
        if self.state == State::Running {
            return Err(StartError::AlreadyRunning);
        }
        self.epoch.0 = self.epoch.0.wrapping_add(1);
        self.state = State::Running;
        Ok(())
    }

    /// Stop invalidates all outstanding work. It does not repair a faulted image.
    pub fn stop(&mut self) {
        self.state = State::Stopped;
    }

    pub fn fail(&mut self, fault: F) {
        self.state = State::Faulted;
        self.fault = Some(fault);
    }
}

/// Small, copyable scan telemetry that can be handed to a host without exposing VM internals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Metrics {
    /// Number of completed scans.
    pub scans: u64,
    /// The monotonic time passed to the last completed scan.
    pub last_scan_ns: Option<i64>,
    /// Instructions used by the last completed scan.
    pub last_instructions: Option<u32>,
}

/// An allocation-free runtime instance.
///
/// `MEMORY`, `STACK` and `CALLS` are the target's fixed resource budget. A bytecode artifact that
/// exceeds any of those limits is rejected before it can reach a scan. The host owns the artifact
/// bytes, so firmware can keep them in flash while the instance owns only its working memory.
pub struct Runtime<'a, const MEMORY: usize, const STACK: usize, const CALLS: usize> {
    program: Program<'a>,
    memory: [u8; MEMORY],
    stack: [u64; STACK],
    calls: [Frame; CALLS],
    lifecycle: Lifecycle<Fault>,
    metrics: Metrics,
}

impl<'a, const MEMORY: usize, const STACK: usize, const CALLS: usize>
    Runtime<'a, MEMORY, STACK, CALLS>
{
    /// Validate and load an artifact into the target's fixed resource budget.
    pub fn load(bytes: &'a [u8]) -> Result<Self, LoadError> {
        let limits = ResourceLimits {
            memory: MEMORY,
            stack_depth: STACK,
            call_depth: CALLS,
        };
        let _ = validate(bytes, limits)?;
        let program = Program::load_within(
            bytes,
            &Limits {
                memory: MEMORY,
                stack_depth: STACK,
                call_depth: CALLS,
            },
        )?;
        let mut runtime = Self {
            program,
            memory: [0; MEMORY],
            stack: [0; STACK],
            calls: [Frame::default(); CALLS],
            lifecycle: Lifecycle::loaded(),
            metrics: Metrics::default(),
        };
        let memory_size = runtime.program.memory_size();
        cold_start(&runtime.program, &mut runtime.memory[..memory_size])
            .map_err(|_| LoadError::WrongLength)?;
        Ok(runtime)
    }

    /// Validate and load an envelope for this target's fixed resource budget.
    ///
    /// The returned metadata includes the cycle budget declared by the producer. The caller may
    /// use it when driving [`Runtime::scan`]. A signature check, when required, belongs to the
    /// host or device agent and must happen before this method is called.
    pub fn load_envelope(
        bytes: &'a [u8],
        target_profile: u32,
    ) -> Result<(Self, EnvelopeInfo), EnvelopeError> {
        let limits = ResourceLimits {
            memory: MEMORY,
            stack_depth: STACK,
            call_depth: CALLS,
        };
        let info = validate_envelope(bytes, target_profile, limits)?;
        let payload = envelope_payload(bytes)?;
        let runtime = Self::load(payload).map_err(EnvelopeError::InvalidArtifact)?;
        Ok((runtime, info))
    }

    /// The validated program's memory size. The remaining capacity is not exposed to the VM.
    pub fn memory_size(&self) -> usize {
        self.program.memory_size()
    }

    /// The current lifecycle state.
    pub fn state(&self) -> State {
        self.lifecycle.state()
    }

    /// The last VM fault, if one stopped this instance.
    pub fn fault(&self) -> Option<Fault> {
        self.lifecycle.fault().copied()
    }

    pub fn metrics(&self) -> Metrics {
        self.metrics
    }

    /// The host writes the safe values for its own tag map.
    pub fn safe_outputs_required(&self) -> bool {
        self.lifecycle.safe_outputs_required()
    }

    pub fn start(&mut self) -> Result<(), StartError> {
        self.lifecycle.start()
    }

    pub fn stop(&mut self) {
        self.lifecycle.stop();
    }

    /// Cold restart from the artifact's initial image, clearing scan telemetry and faults.
    pub fn cold_restart(&mut self) -> Result<(), Fault> {
        let memory_size = self.program.memory_size();
        cold_start(&self.program, &mut self.memory[..memory_size])?;
        self.lifecycle.image_loaded();
        self.metrics = Metrics::default();
        Ok(())
    }

    /// Copy the current memory image into a host-owned retained buffer.
    pub fn snapshot(&self, target: &mut [u8]) -> Result<(), SnapshotError> {
        if target.len() != self.memory_size() {
            return Err(SnapshotError::WrongSize {
                expected: self.memory_size(),
                actual: target.len(),
            });
        }
        target.copy_from_slice(self.memory_slice());
        Ok(())
    }

    /// Restore a retained image before starting the runtime.
    pub fn restore(&mut self, source: &[u8]) -> Result<(), SnapshotError> {
        if self.state() == State::Running {
            return Err(SnapshotError::RuntimeRunning);
        }
        if self.fault().is_some() {
            return Err(SnapshotError::FaultRequiresColdRestart);
        }
        if source.len() != self.memory_size() {
            return Err(SnapshotError::WrongSize {
                expected: self.memory_size(),
                actual: source.len(),
            });
        }
        self.memory_slice_mut().copy_from_slice(source);
        self.lifecycle.image_loaded();
        Ok(())
    }

    /// Run one deterministic scan. A VM fault transitions the instance to `Faulted`.
    pub fn scan(&mut self, now_ns: i64, budget: u32) -> Result<ScanReport, RunError> {
        if self.lifecycle.scan_epoch().is_none() {
            return Err(RunError::NotRunning(self.state()));
        }
        let result = {
            let memory_size = self.program.memory_size();
            let program = &self.program;
            let memory = &mut self.memory[..memory_size];
            let stack = &mut self.stack;
            let calls = &mut self.calls;
            scan(program, memory, stack, calls, now_ns, budget)
        };
        match result {
            Ok(report) => {
                self.metrics.scans = self.metrics.scans.saturating_add(1);
                self.metrics.last_scan_ns = Some(now_ns);
                self.metrics.last_instructions = Some(report.instructions);
                Ok(report)
            }
            Err(fault) => {
                self.lifecycle.fail(fault);
                Err(RunError::Fault(fault))
            }
        }
    }

    fn memory_slice(&self) -> &[u8] {
        &self.memory[..self.program.memory_size()]
    }

    fn memory_slice_mut(&mut self) -> &mut [u8] {
        let size = self.program.memory_size();
        &mut self.memory[..size]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec;
    use std::vec::Vec;

    #[test]
    fn activation_revision_policy_is_explicit_and_monotonic() {
        assert_eq!(
            check_monotonic_activation(None, Some(ArtifactRevision(1))),
            Ok(ArtifactRevision(1))
        );
        assert_eq!(
            check_monotonic_activation(Some(ArtifactRevision(1)), Some(ArtifactRevision(2))),
            Ok(ArtifactRevision(2))
        );
        assert_eq!(
            check_monotonic_activation(Some(ArtifactRevision(2)), Some(ArtifactRevision(2))),
            Err(ActivationError::NotMonotonic {
                active: ArtifactRevision(2),
                candidate: ArtifactRevision(2)
            })
        );
        assert_eq!(
            check_monotonic_activation(Some(ArtifactRevision(2)), Some(ArtifactRevision(1))),
            Err(ActivationError::NotMonotonic {
                active: ArtifactRevision(2),
                candidate: ArtifactRevision(1)
            })
        );
        assert_eq!(
            check_monotonic_activation(None, None),
            Err(ActivationError::MissingCandidateRevision)
        );
        assert_eq!(
            check_monotonic_activation(None, Some(ArtifactRevision(u64::MAX))),
            Ok(ArtifactRevision(u64::MAX))
        );
        assert_eq!(
            check_monotonic_activation(
                Some(ArtifactRevision(u64::MAX)),
                Some(ArtifactRevision(u64::MAX))
            ),
            Err(ActivationError::NotMonotonic {
                active: ArtifactRevision(u64::MAX),
                candidate: ArtifactRevision(u64::MAX)
            })
        );
    }

    #[test]
    fn invalid_artifact_is_refused_before_runtime_creation() {
        match Runtime::<64, 16, 4>::load(b"not-bytecode") {
            Err(error) => assert_eq!(error, LoadError::NotAProgram),
            Ok(_) => panic!("invalid bytecode was accepted"),
        }
    }

    #[test]
    fn only_the_current_run_can_commit_scan_results_or_faults() {
        let mut lifecycle = Lifecycle::<&str>::loaded();
        assert!(lifecycle.safe_outputs_required());
        assert_eq!(lifecycle.scan_epoch(), None);
        lifecycle.start().unwrap();
        let first = lifecycle.scan_epoch().unwrap();
        assert_eq!(lifecycle.start(), Err(StartError::AlreadyRunning));
        assert!(lifecycle.accepts(first));
        lifecycle.stop();
        assert!(!lifecycle.accepts(first));
        lifecycle.start().unwrap();
        assert!(!lifecycle.accepts(first));
        let second = lifecycle.scan_epoch().unwrap();
        lifecycle.fail("watchdog");
        assert!(!lifecycle.accepts(second));
        assert!(lifecycle.safe_outputs_required());
        lifecycle.stop();
        assert_eq!(
            lifecycle.start(),
            Err(StartError::FaultRequiresColdRestart("watchdog"))
        );
        lifecycle.image_loaded();
        lifecycle.start().unwrap();
        assert!(!lifecycle.accepts(second));
        assert_eq!(lifecycle.fault(), None);
    }

    #[test]
    fn a_faulted_image_cannot_resume_via_stop_or_restore() {
        let bytes = include_bytes!(
            "../../mythos-logic-compiler/tests/fixtures/format1/integers_and_control.mlbc"
        );
        let mut runtime = Runtime::<4096, 128, 16>::load(bytes).unwrap();
        let mut snapshot = vec![0; runtime.memory_size()];
        runtime.snapshot(&mut snapshot).unwrap();
        runtime.start().unwrap();
        assert_eq!(
            runtime.scan(0, 1),
            Err(RunError::Fault(Fault::BudgetExceeded))
        );
        assert_eq!(runtime.state(), State::Faulted);
        assert!(runtime.safe_outputs_required());
        assert_eq!(runtime.metrics().scans, 0);
        runtime.stop();
        assert_eq!(
            runtime.restore(&snapshot),
            Err(SnapshotError::FaultRequiresColdRestart)
        );
        assert_eq!(
            runtime.start(),
            Err(StartError::FaultRequiresColdRestart(Fault::BudgetExceeded))
        );
        runtime.cold_restart().unwrap();
        runtime.restore(&snapshot).unwrap();
        runtime.start().unwrap();
        runtime.scan(1, 100_000).unwrap();
        assert_eq!(runtime.metrics().scans, 1);
    }

    #[test]
    fn a_valid_artifact_starts_scans_and_stops_safely() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"MLBC");
        bytes.extend_from_slice(&4u16.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.push(0);
        bytes.push(0);
        let crc = mythos_logic_vm::crc32(&bytes);
        bytes.extend_from_slice(&crc.to_le_bytes());

        let mut runtime = Runtime::<1, 0, 0>::load(&bytes).unwrap();
        assert!(runtime.safe_outputs_required());
        assert_eq!(runtime.start(), Ok(()));
        assert!(!runtime.safe_outputs_required());
        assert_eq!(runtime.scan(10, 10).unwrap().instructions, 1);
        runtime.stop();
        assert!(runtime.safe_outputs_required());
    }

    #[test]
    fn envelope_round_trips_and_checks_target_and_metadata() {
        let mut payload = Vec::new();
        payload.extend_from_slice(b"MLBC");
        payload.extend_from_slice(&4u16.to_le_bytes());
        payload.extend_from_slice(&0u16.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&0u16.to_le_bytes());
        payload.extend_from_slice(&1u16.to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes());
        payload.push(0);
        payload.push(0);
        payload.extend_from_slice(&mythos_logic_vm::crc32(&payload).to_le_bytes());

        let limits = ResourceLimits {
            memory: 1,
            stack_depth: 0,
            call_depth: 0,
        };
        let mut envelope = vec![0; envelope_size(payload.len()).unwrap()];
        let written = write_envelope(&mut envelope, &payload, 7, limits, 1234).unwrap();
        assert_eq!(written, envelope.len());
        let info = validate_envelope(&envelope, 7, limits).unwrap();
        assert_eq!(info.target_profile, 7);
        assert_eq!(info.cycle_budget, 1234);
        assert_eq!(info.artifact.memory_size, 1);
        let (runtime, loaded) = Runtime::<1, 0, 0>::load_envelope(&envelope, 7).unwrap();
        assert_eq!(runtime.state(), State::Loaded);
        assert_eq!(loaded.payload_size, payload.len());

        assert_eq!(
            validate_envelope(&envelope, 8, limits),
            Err(EnvelopeError::TargetProfileMismatch {
                expected: 8,
                actual: 7,
            })
        );
        envelope[12] = 2;
        let payload_end = ENVELOPE_HEADER_SIZE + payload.len();
        let envelope_crc = mythos_logic_vm::crc32(&envelope[..payload_end]);
        put_u32(&mut envelope, payload_end, envelope_crc);
        assert_eq!(
            validate_envelope(&envelope, 7, limits),
            Err(EnvelopeError::MetadataMismatch)
        );
    }

    #[test]
    fn envelope_detects_tampered_payload() {
        let payload = b"bad!";
        let mut envelope = vec![0; envelope_size(payload.len()).unwrap()];
        assert!(matches!(
            write_envelope(
                &mut envelope,
                payload,
                1,
                ResourceLimits {
                    memory: 1,
                    stack_depth: 0,
                    call_depth: 0,
                },
                10
            ),
            Err(EnvelopeWriteError::InvalidArtifact(LoadError::NotAProgram))
        ));
    }
}

//! A bounded alarm state machine shared by the desktop runtime and device agents.
//!
//! This crate intentionally has no renderer, clock, persistence or transport dependency. A host
//! supplies a monotonic millisecond timestamp and a sampled value. The state machine handles
//! trigger hysteresis, on/off delays, acknowledgement, latching and timed shelving without
//! allocating or blocking.
#![no_std]
#![forbid(unsafe_code)]

/// How a sampled value enters and leaves the alarm condition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    /// The value is in alarm at or above `threshold` and returns below the deadband.
    High,
    /// The value is in alarm at or below `threshold` and returns above the deadband.
    Low,
    /// Any non-zero value is in alarm. The threshold and deadband are ignored.
    Boolean,
}

/// Operator-facing alarm priority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Info,
    Warning,
    Major,
    Critical,
}

/// The externally visible lifecycle of an alarm.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Normal,
    /// The trigger has been continuously true but the on-delay has not elapsed.
    Pending,
    Active,
    /// The trigger returned to normal but a latched alarm still needs acknowledgement.
    ClearedUnacknowledged,
    Shelved,
}

/// A transition emitted by [`Alarm::update`] or an operator action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    None,
    PendingStarted,
    Activated,
    ReturnedToNormal,
    ClearedUnacknowledged,
    Acknowledged,
    Unshelved,
    Shelved,
}

/// Static alarm policy. Time values are milliseconds on the host's monotonic clock.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Config {
    pub severity: Severity,
    pub trigger: Trigger,
    pub threshold: f32,
    /// A non-negative hysteresis width. For `High`, the clear point is
    /// `threshold - deadband`. For `Low`, it is `threshold + deadband`.
    pub deadband: f32,
    pub on_delay_ms: u32,
    pub off_delay_ms: u32,
    /// A latched alarm remains visible after its condition clears until acknowledged.
    pub latching: bool,
}

impl Config {
    pub const fn new(severity: Severity, trigger: Trigger, threshold: f32) -> Self {
        Self {
            severity,
            trigger,
            threshold,
            deadband: 0.0,
            on_delay_ms: 0,
            off_delay_ms: 0,
            latching: false,
        }
    }
}

/// One alarm instance. It contains only fixed-size state and is safe to embed in a device
/// agent. Values are sampled as `f32` to keep the contract small. Adapters can convert integer,
/// boolean or engineering-unit values before calling [`Alarm::update`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Alarm {
    config: Config,
    state: State,
    acknowledged: bool,
    condition_active: bool,
    deadline_ms: Option<u64>,
    shelved_until_ms: Option<u64>,
    shelved_from: State,
}

impl Alarm {
    pub const fn new(config: Config) -> Self {
        Self {
            config,
            state: State::Normal,
            acknowledged: false,
            condition_active: false,
            deadline_ms: None,
            shelved_until_ms: None,
            shelved_from: State::Normal,
        }
    }

    pub const fn config(&self) -> Config {
        self.config
    }

    pub const fn state(&self) -> State {
        self.state
    }

    pub const fn severity(&self) -> Severity {
        self.config.severity
    }

    pub const fn acknowledged(&self) -> bool {
        self.acknowledged
    }

    pub const fn condition_active(&self) -> bool {
        self.condition_active
    }

    /// Update the alarm with a sample at a monotonic timestamp.
    pub fn update(&mut self, value: f32, now_ms: u64) -> Event {
        if self.state == State::Shelved {
            let until = self.shelved_until_ms.unwrap_or(u64::MAX);
            if now_ms < until {
                return Event::None;
            }
            self.state = self.shelved_from;
            self.shelved_until_ms = None;
            // The resumed state is evaluated below. This avoids a one-cycle stale alarm.
        }

        let raw = self.raw_active(value);
        self.condition_active = raw;

        match self.state {
            State::Normal => {
                if raw {
                    if self.config.on_delay_ms == 0 {
                        self.state = State::Active;
                        self.acknowledged = false;
                        Event::Activated
                    } else {
                        self.state = State::Pending;
                        self.deadline_ms =
                            Some(now_ms.saturating_add(self.config.on_delay_ms as u64));
                        Event::PendingStarted
                    }
                } else {
                    Event::None
                }
            }
            State::Pending => {
                if !raw {
                    self.state = State::Normal;
                    self.deadline_ms = None;
                    Event::ReturnedToNormal
                } else if self
                    .deadline_ms
                    .map(|deadline| now_ms >= deadline)
                    .unwrap_or(false)
                {
                    self.state = State::Active;
                    self.deadline_ms = None;
                    self.acknowledged = false;
                    Event::Activated
                } else {
                    Event::None
                }
            }
            State::Active => {
                if raw {
                    self.deadline_ms = None;
                    Event::None
                } else if let Some(deadline) = self.deadline_ms {
                    if now_ms < deadline {
                        Event::None
                    } else {
                        self.deadline_ms = None;
                        self.clear_after_return()
                    }
                } else if self.config.off_delay_ms == 0 {
                    self.clear_after_return()
                } else {
                    self.deadline_ms = Some(now_ms.saturating_add(self.config.off_delay_ms as u64));
                    Event::None
                }
            }
            State::ClearedUnacknowledged => {
                if raw {
                    self.state = State::Active;
                    self.acknowledged = false;
                    Event::Activated
                } else {
                    Event::None
                }
            }
            State::Shelved => Event::None,
        }
    }

    /// Acknowledge an active or cleared alarm. Acknowledgement has no effect on a normal alarm.
    pub fn acknowledge(&mut self) -> Event {
        if self.state == State::Shelved || self.state == State::Normal || self.acknowledged {
            return Event::None;
        }
        self.acknowledged = true;
        if self.state == State::ClearedUnacknowledged {
            self.state = State::Normal;
            Event::ReturnedToNormal
        } else {
            Event::Acknowledged
        }
    }

    /// Shelve the alarm for a bounded duration. A duration of `u64::MAX` is an explicit
    /// indefinite shelf until [`Alarm::unshelve`] is called.
    pub fn shelve(&mut self, duration_ms: u64, now_ms: u64) -> Event {
        if self.state == State::Shelved {
            return Event::None;
        }
        self.shelved_from = self.state;
        self.state = State::Shelved;
        self.deadline_ms = None;
        self.shelved_until_ms =
            (duration_ms != u64::MAX).then(|| now_ms.saturating_add(duration_ms));
        Event::Shelved
    }

    pub fn unshelve(&mut self) -> Event {
        if self.state != State::Shelved {
            return Event::None;
        }
        self.state = self.shelved_from;
        self.shelved_until_ms = None;
        Event::Unshelved
    }

    fn raw_active(&self, value: f32) -> bool {
        match self.config.trigger {
            Trigger::Boolean => value != 0.0,
            Trigger::High => {
                let clear_at = self.config.threshold - self.config.deadband.max(0.0);
                if self.condition_active {
                    value > clear_at
                } else {
                    value >= self.config.threshold
                }
            }
            Trigger::Low => {
                let clear_at = self.config.threshold + self.config.deadband.max(0.0);
                if self.condition_active {
                    value < clear_at
                } else {
                    value <= self.config.threshold
                }
            }
        }
    }

    fn clear_after_return(&mut self) -> Event {
        if self.config.latching && !self.acknowledged {
            self.state = State::ClearedUnacknowledged;
            Event::ClearedUnacknowledged
        } else {
            self.state = State::Normal;
            Event::ReturnedToNormal
        }
    }
}

/// A fixed-capacity alarm collection for a device or runtime adapter.
pub struct Bank<const N: usize> {
    alarms: [Option<Alarm>; N],
}

impl<const N: usize> Bank<N> {
    pub const fn new() -> Self {
        Self { alarms: [None; N] }
    }

    pub fn insert(&mut self, index: usize, alarm: Alarm) -> bool {
        let Some(slot) = self.alarms.get_mut(index) else {
            return false;
        };
        *slot = Some(alarm);
        true
    }

    pub fn alarm(&self, index: usize) -> Option<Alarm> {
        self.alarms.get(index).copied().flatten()
    }

    pub fn update(&mut self, index: usize, value: f32, now_ms: u64) -> Option<Event> {
        self.alarms
            .get_mut(index)?
            .as_mut()
            .map(|alarm| alarm.update(value, now_ms))
    }

    pub fn acknowledge(&mut self, index: usize) -> Option<Event> {
        self.alarms.get_mut(index)?.as_mut().map(Alarm::acknowledge)
    }
}

impl<const N: usize> Default for Bank<N> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_delay_requires_continuous_condition() {
        let mut alarm = Alarm::new(Config {
            on_delay_ms: 100,
            ..Config::new(Severity::Major, Trigger::High, 10.0)
        });
        assert_eq!(alarm.update(11.0, 0), Event::PendingStarted);
        assert_eq!(alarm.update(9.0, 50), Event::ReturnedToNormal);
        assert_eq!(alarm.update(11.0, 60), Event::PendingStarted);
        assert_eq!(alarm.update(11.0, 159), Event::None);
        assert_eq!(alarm.update(11.0, 160), Event::Activated);
    }

    #[test]
    fn high_alarm_uses_deadband_to_prevent_chatter() {
        let mut alarm = Alarm::new(Config {
            deadband: 2.0,
            ..Config::new(Severity::Warning, Trigger::High, 10.0)
        });
        assert_eq!(alarm.update(10.0, 0), Event::Activated);
        assert_eq!(alarm.update(9.0, 1), Event::None);
        assert_eq!(alarm.state(), State::Active);
        assert_eq!(alarm.update(7.9, 2), Event::ReturnedToNormal);
    }

    #[test]
    fn latched_return_requires_acknowledgement() {
        let mut alarm = Alarm::new(Config {
            latching: true,
            ..Config::new(Severity::Critical, Trigger::Boolean, 0.0)
        });
        assert_eq!(alarm.update(1.0, 0), Event::Activated);
        assert_eq!(alarm.update(0.0, 1), Event::ClearedUnacknowledged);
        assert_eq!(alarm.state(), State::ClearedUnacknowledged);
        assert_eq!(alarm.acknowledge(), Event::ReturnedToNormal);
        assert_eq!(alarm.state(), State::Normal);
    }

    #[test]
    fn off_delay_is_cancelled_if_condition_returns() {
        let mut alarm = Alarm::new(Config {
            off_delay_ms: 100,
            ..Config::new(Severity::Info, Trigger::Boolean, 0.0)
        });
        assert_eq!(alarm.update(1.0, 0), Event::Activated);
        assert_eq!(alarm.update(0.0, 10), Event::None);
        assert_eq!(alarm.update(1.0, 50), Event::None);
        assert_eq!(alarm.update(0.0, 60), Event::None);
        assert_eq!(alarm.update(0.0, 159), Event::None);
        assert_eq!(alarm.update(0.0, 160), Event::ReturnedToNormal);
    }

    #[test]
    fn shelving_suppresses_updates_until_expiry() {
        let mut alarm = Alarm::new(Config::new(Severity::Major, Trigger::Boolean, 0.0));
        assert_eq!(alarm.shelve(100, 0), Event::Shelved);
        assert_eq!(alarm.update(1.0, 50), Event::None);
        assert_eq!(alarm.state(), State::Shelved);
        assert_eq!(alarm.update(1.0, 100), Event::Activated);
        assert_eq!(alarm.state(), State::Active);
        assert_eq!(alarm.unshelve(), Event::None);
    }

    #[test]
    fn bank_is_bounded_and_reports_missing_slots() {
        let mut bank = Bank::<1>::new();
        assert!(bank.insert(
            0,
            Alarm::new(Config::new(Severity::Info, Trigger::Boolean, 0.0))
        ));
        assert!(!bank.insert(
            1,
            Alarm::new(Config::new(Severity::Info, Trigger::Boolean, 0.0))
        ));
        assert_eq!(bank.update(0, 1.0, 0), Some(Event::Activated));
        assert_eq!(bank.update(1, 1.0, 0), None);
    }
}

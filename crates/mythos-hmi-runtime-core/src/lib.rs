//! Portable HMI runtime state.
//!
//! This crate deliberately contains no renderer, browser, filesystem, JSON or host dependency.
//! The desktop HMI module can adapt its released screen model to this state machine. Embedded
//! targets can use the same state and intent rules with an LVGL, embedded-graphics or custom
//! renderer.
#![no_std]
#![forbid(unsafe_code)]

pub mod screen;

/// The quality of a value shown to an operator. A renderer should always show the word and may
/// add a colour or icon as a secondary cue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quality {
    Unknown,
    Good,
    Stale,
    Bad,
    Forced,
}

/// Values that a small target can carry without heap allocation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value {
    Bool(bool),
    I32(i32),
    F32(f32),
    // Keep host setpoints exact, including integers outside the f64 mantissa.
    I64(i64),
    U64(u64),
    F64(f64),
}

/// State for one bound widget. Text and graphics are renderer concerns. This state is shared by
/// text fields, I/O fields and future faceplate widgets.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WidgetState {
    pub tag_id: u32,
    pub writable: bool,
    pub value: Option<Value>,
    pub quality: Quality,
    pub forced: bool,
    pub visible: bool,
}

impl WidgetState {
    pub const fn new(tag_id: u32, writable: bool) -> Self {
        Self {
            tag_id,
            writable,
            value: None,
            quality: Quality::Unknown,
            forced: false,
            visible: true,
        }
    }
}

/// An operator action leaving the portable runtime for a host or device adapter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Intent {
    Write { tag_id: u32, value: Value },
    Navigate { screen_id: u16 },
}

/// Fixed-capacity HMI runtime state. No scan or render operation allocates.
pub struct Runtime<const WIDGETS: usize> {
    widgets: [Option<WidgetState>; WIDGETS],
    active_screen: u16,
    pending_intent: Option<Intent>,
}

impl<const WIDGETS: usize> Runtime<WIDGETS> {
    pub const fn new() -> Self {
        Self {
            widgets: [None; WIDGETS],
            active_screen: 0,
            pending_intent: None,
        }
    }

    pub fn active_screen(&self) -> u16 {
        self.active_screen
    }

    pub fn set_screen(&mut self, screen_id: u16) {
        self.active_screen = screen_id;
    }

    pub fn bind(&mut self, index: usize, tag_id: u32, writable: bool) -> bool {
        let Some(slot) = self.widgets.get_mut(index) else {
            return false;
        };
        *slot = Some(WidgetState::new(tag_id, writable));
        true
    }

    pub fn widget(&self, index: usize) -> Option<WidgetState> {
        self.widgets.get(index).copied().flatten()
    }

    pub fn sample(&mut self, tag_id: u32, value: Value, quality: Quality) {
        for slot in self.widgets.iter_mut().flatten() {
            if slot.tag_id == tag_id {
                slot.value = Some(value);
                slot.quality = quality;
                slot.forced = quality == Quality::Forced;
            }
        }
    }

    pub fn request_write(&mut self, tag_id: u32, value: Value) -> bool {
        if self.pending_intent.is_some() {
            return false;
        }
        let Some(widget) = self
            .widgets
            .iter()
            .flatten()
            .find(|widget| widget.tag_id == tag_id && widget.writable)
        else {
            return false;
        };
        // A write is an operator action against a current, trusted value. Unknown, stale,
        // bad and forced values are held by the adapter until the host supplies a good sample
        // and releases any force. This keeps the portable rule independent of a renderer.
        if widget.quality != Quality::Good || widget.forced {
            return false;
        }
        self.pending_intent = Some(Intent::Write { tag_id, value });
        true
    }

    pub fn request_navigation(&mut self, screen_id: u16) -> bool {
        if self.pending_intent.is_some() {
            return false;
        }
        self.pending_intent = Some(Intent::Navigate { screen_id });
        true
    }

    pub fn take_intent(&mut self) -> Option<Intent> {
        self.pending_intent.take()
    }
}

impl<const WIDGETS: usize> Default for Runtime<WIDGETS> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_keep_quality_and_forced_state_together() {
        let mut runtime = Runtime::<2>::new();
        assert!(runtime.bind(0, 42, true));
        runtime.sample(42, Value::F32(12.5), Quality::Forced);
        let widget = runtime.widget(0).unwrap();
        assert_eq!(widget.value, Some(Value::F32(12.5)));
        assert_eq!(widget.quality, Quality::Forced);
        assert!(widget.forced);
    }

    #[test]
    fn only_one_intent_waits_for_the_adapter() {
        let mut runtime = Runtime::<1>::new();
        assert!(runtime.bind(0, 42, true));
        assert!(runtime.request_navigation(3));
        assert!(!runtime.request_write(42, Value::I32(1)));
        assert_eq!(
            runtime.take_intent(),
            Some(Intent::Navigate { screen_id: 3 })
        );
        runtime.sample(42, Value::I32(0), Quality::Good);
        assert!(runtime.request_write(42, Value::I32(1)));
    }

    #[test]
    fn writes_are_refused_for_stale_or_forced_values() {
        let mut runtime = Runtime::<1>::new();
        assert!(runtime.bind(0, 42, true));
        assert!(!runtime.request_write(42, Value::I32(1)));
        runtime.sample(42, Value::I32(0), Quality::Stale);
        assert!(!runtime.request_write(42, Value::I32(1)));
        runtime.sample(42, Value::I32(0), Quality::Forced);
        assert!(!runtime.request_write(42, Value::I32(1)));
        runtime.sample(42, Value::I32(0), Quality::Good);
        assert!(runtime.request_write(42, Value::I32(1)));
    }
}

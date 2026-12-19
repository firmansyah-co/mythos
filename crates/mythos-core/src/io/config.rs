//! Field I/O configuration: which drivers run, against what, and how often.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use thiserror::Error;

/// File name of the I/O configuration inside a project directory.
pub const IO_CONFIG_FILE: &str = "io.json";

/// Smallest accepted poll interval.
pub const MIN_POLL_INTERVAL_MS: u64 = 10;

/// Where a connection obtains its values.
///
/// Physical hardware is the default. Manual simulation is an explicit engineering mode and
/// never activates automatically when a device is unavailable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    #[default]
    PhysicalHardware,
    ManualSimulation,
}

impl ExecutionMode {
    fn is_physical(&self) -> bool {
        *self == Self::PhysicalHardware
    }
}

#[derive(Debug, Error)]
pub enum IoConfigError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("{path} is not a valid I/O configuration: {source}")]
    Parse {
        path: String,
        #[source]
        source: serde_json::Error,
    },

    #[error("invalid I/O configuration: {0}")]
    Invalid(String),

    /// The file is not read: it holds serde_json's own key (`crate::api::raw_value`).
    #[error("{0}")]
    Refused(String),
}

/// One connection to a field device or gateway, served by one driver instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionConfig {
    /// Name of this connection, unique within the project.
    pub id: String,
    /// Registered driver name, for example `"modbus"`.
    pub driver: String,
    /// How often the driver is polled. Required: there is no interval that is right for a
    /// device nobody described.
    pub poll_interval_ms: u64,
    /// Longest a single poll cycle may run before every tag of the connection is marked as a
    /// communication failure and the driver is restarted. Defaults to five poll intervals, and
    /// never less than two seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_timeout_ms: Option<u64>,
    /// Driver-specific configuration, validated by the driver.
    pub config: serde_json::Value,
    /// Explicit source of samples for this connection.
    #[serde(default, skip_serializing_if = "ExecutionMode::is_physical")]
    pub mode: ExecutionMode,
    /// The project a runtime's connection is of (ADR-013): set by the reload that loads the
    /// active project's runtimes, never read from or written to a file. A runtime configured the
    /// same in two projects is then two connections, so an activation never keeps the project
    /// before's runtime running as the new project's. `None` for a field connection.
    #[serde(skip)]
    pub project: Option<String>,
}

impl ConnectionConfig {
    /// The cycle deadline in effect for this connection.
    pub fn effective_cycle_timeout_ms(&self) -> u64 {
        self.cycle_timeout_ms
            .unwrap_or_else(|| self.poll_interval_ms.saturating_mul(5).max(2_000))
    }
}

/// The I/O configuration of a project (`io.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct IoConfig {
    #[serde(default)]
    pub connections: Vec<ConnectionConfig>,
}

impl IoConfig {
    /// Load and validate a configuration file. `Ok(None)` when the file does not exist.
    pub fn load(path: &Path) -> Result<Option<Self>, IoConfigError> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(IoConfigError::Read {
                    path: path.display().to_string(),
                    source,
                })
            }
        };

        crate::api::raw_value::refuse_in_file(&path.display().to_string(), text.as_bytes())
            .map_err(IoConfigError::Refused)?;
        let config: Self = serde_json::from_str(&text).map_err(|source| IoConfigError::Parse {
            path: path.display().to_string(),
            source,
        })?;
        config.validate()?;
        Ok(Some(config))
    }

    /// Check the parts of the configuration the host owns. Each driver validates its own
    /// `config` object when its connection is started. For a project's `io.json` only: the
    /// connections of its runtimes are added after this check by the reload, and would be
    /// refused by it (their id and driver name a runtime).
    pub fn validate(&self) -> Result<(), IoConfigError> {
        let mut ids = HashSet::new();
        for connection in &self.connections {
            if connection.id.trim().is_empty() {
                return Err(IoConfigError::Invalid(
                    "a connection has an empty id".into(),
                ));
            }
            if crate::runtimes::is_runtime_connection(&connection.id) {
                return Err(IoConfigError::Invalid(format!(
                    "connection id '{}' starts with '{}', which names a runtime",
                    connection.id,
                    crate::runtimes::CONNECTION_PREFIX
                )));
            }
            // A runtime is a connection the core makes from the project's runtimes
            // (`RuntimesConfig::connections_of`), with its project; one written here would run
            // a program of no project, whose RETAIN values are not kept and which refuses every
            // command naming a project. Those connections are added after this check, never
            // checked by it.
            if crate::runtimes::is_runtime_connection(&connection.driver) {
                return Err(IoConfigError::Invalid(format!(
                    "connection '{}': driver '{}' starts with '{}', which names a runtime module; \
                     a runtime is configured in the project's {}, not here",
                    connection.id,
                    connection.driver,
                    crate::runtimes::CONNECTION_PREFIX,
                    crate::runtimes::RUNTIMES_FILE
                )));
            }
            if !ids.insert(connection.id.as_str()) {
                return Err(IoConfigError::Invalid(format!(
                    "connection id '{}' is used more than once",
                    connection.id
                )));
            }
            if connection.poll_interval_ms < MIN_POLL_INTERVAL_MS {
                return Err(IoConfigError::Invalid(format!(
                    "connection '{}': poll_interval_ms {} is below the minimum of {}",
                    connection.id, connection.poll_interval_ms, MIN_POLL_INTERVAL_MS
                )));
            }
            if connection.cycle_timeout_ms == Some(0) {
                return Err(IoConfigError::Invalid(format!(
                    "connection '{}': cycle_timeout_ms must be greater than zero",
                    connection.id
                )));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn of(connections: serde_json::Value) -> IoConfig {
        serde_json::from_value(json!({ "connections": connections })).unwrap()
    }

    /// A connection of `io.json` whose driver is a runtime module's would run a program of no
    /// project: it is refused in words naming the connection, as one whose id names a runtime
    /// is. A field connection passes, and so does the same connection under another driver.
    #[test]
    fn an_io_json_connection_whose_driver_is_a_runtime_module_is_refused_naming_it() {
        let runtime = json!({
            "id": "tank", "driver": "runtime:vm", "poll_interval_ms": 20,
            "config": {"id": "tank", "module": "vm", "run": true}
        });
        assert_eq!(
            of(json!([runtime])).validate().unwrap_err().to_string(),
            "invalid I/O configuration: connection 'tank': driver 'runtime:vm' starts with \
             'runtime:', which names a runtime module; a runtime is configured in the project's \
             runtimes.json, not here"
        );
        let mut field = runtime.clone();
        field["driver"] = json!("modbus");
        assert!(of(json!([field])).validate().is_ok());
    }

    /// The same words when the file is loaded: a stored `io.json` that runs a runtime is not
    /// started.
    #[test]
    fn a_stored_io_json_with_a_runtime_driver_is_refused_at_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(IO_CONFIG_FILE);
        std::fs::write(
            &path,
            json!({"connections": [{
                "id": "tank", "driver": "runtime:vm", "poll_interval_ms": 20, "config": {}
            }]})
            .to_string(),
        )
        .unwrap();
        let refused = IoConfig::load(&path).unwrap_err().to_string();
        assert!(
            refused.contains("connection 'tank': driver 'runtime:vm'"),
            "{refused}"
        );
    }
}

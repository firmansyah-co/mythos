//! Canonical Plant Hierarchy Tag Namespace parser, validator, and domain types.

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Prohibited transport protocol identifiers that must never appear in tag namespaces.
pub const PROHIBITED_PROTOCOLS: &[&str] = &[
    "modbus",
    "modbus_tcp",
    "modbus_rtu",
    "modbustcp",
    "modbusrtu",
    "profinet",
    "profibus",
    "ethernet_ip",
    "ethernetip",
    "eip",
    "opcua",
    "opc_ua",
    "opc_da",
    "opc",
    "mqtt",
    "s7",
    "s7comm",
    "bacnet",
    "canopen",
    "ethercat",
    "cclink",
    "cc_link",
    "hart",
];

#[derive(Error, Debug, PartialEq, Eq)]
pub enum TagNamespaceError {
    #[error("Tag URI cannot be empty")]
    EmptyUri,

    #[error("Reserved tag owner '{owner}'. Use an equipment or runtime name")]
    ReservedOwner { owner: String },

    #[error("Namespace contains prohibited protocol name '{protocol}'. Transport protocols must never appear in plant hierarchy tags.")]
    ProhibitedProtocolInNamespace { protocol: String },

    #[error("Insufficient URI segments for '{uri}'. Use Owner.Variable or Owner.Block.Variable")]
    InsufficientSegments { uri: String },

    #[error("Token '{token}' exceeds maximum allowed length of {max_len} characters")]
    TokenTooLong { token: String, max_len: usize },

    #[error("Token '{token}' contains invalid characters. Tokens must match required alphanumeric format.")]
    InvalidTokenFormat { token: String },
}

/// Root classification of a process variable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TagDomain {
    /// An engineering name. Its producer is recorded by the binding, never inferred from a prefix.
    Owned,
    /// Host OS metrics, microkernel diagnostics, bus cycle counters
    Kernel,
}

/// Communication boundary for a variable or tag.
///
/// A public variable may be exchanged between modules through a tag. Local variables stay inside
/// their owning program. Protected variables may be observed for diagnostics, but they cannot be
/// used as an input, output or writable setpoint. A tag URI itself is public or protected based
/// on its root domain, while a program symbol's visibility is supplied by the logic compiler.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VariableVisibility {
    Public,
    Local,
    Protected,
}

impl VariableVisibility {
    pub const fn can_bind_read(self) -> bool {
        matches!(self, Self::Public | Self::Protected)
    }

    pub const fn can_bind_write(self) -> bool {
        matches!(self, Self::Public)
    }
}

impl From<VariableVisibility> for &'static str {
    fn from(value: VariableVisibility) -> Self {
        match value {
            VariableVisibility::Public => "public",
            VariableVisibility::Local => "local",
            VariableVisibility::Protected => "protected",
        }
    }
}

/// Whether a tag namespace is intended for cross-module communication.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TagCommunicationScope {
    Public,
    Protected,
}

/// Parsed canonical tag uniform resource identifier (URI).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TagUri {
    pub raw: String,
    pub domain: TagDomain,
    pub owner: String,
    pub path: String,
}

impl std::fmt::Display for TagUri {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.raw)
    }
}

impl std::str::FromStr for TagUri {
    type Err = TagNamespaceError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl TagUri {
    /// The owner is an engineering identifier, independent of transport or destination node.
    /// Only an explicit peer binding may carry a routing qualifier. The local bus never does.
    pub fn parse(uri: &str) -> Result<Self, TagNamespaceError> {
        if uri.is_empty() {
            return Err(TagNamespaceError::EmptyUri);
        }
        let (owner, path) = uri
            .split_once('.')
            .ok_or_else(|| TagNamespaceError::InsufficientSegments { uri: uri.into() })?;
        Self::validate_token(owner, true)?;
        let lower = owner.to_ascii_lowercase();
        if PROHIBITED_PROTOCOLS.contains(&lower.as_str()) {
            return Err(TagNamespaceError::ProhibitedProtocolInNamespace {
                protocol: owner.into(),
            });
        }
        let domain = match lower.as_str() {
            "kernel" if owner == "kernel" && path.contains('.') => TagDomain::Kernel,
            "external" | "internal" | "kernel" => {
                return Err(TagNamespaceError::ReservedOwner {
                    owner: owner.into(),
                })
            }
            _ => TagDomain::Owned,
        };
        for segment in path.split('.') {
            Self::validate_token(segment, false)?;
        }
        Ok(Self {
            raw: uri.into(),
            domain,
            owner: owner.into(),
            path: path.into(),
        })
    }

    pub fn is_public(uri: &str) -> bool {
        Self::parse(uri).is_ok_and(|t| t.domain == TagDomain::Owned)
    }

    pub const fn communication_scope(&self) -> TagCommunicationScope {
        match self.domain {
            TagDomain::Owned => TagCommunicationScope::Public,
            TagDomain::Kernel => TagCommunicationScope::Protected,
        }
    }

    fn validate_token(token: &str, owner: bool) -> Result<(), TagNamespaceError> {
        if token.len() > 64 {
            return Err(TagNamespaceError::TokenTooLong {
                token: token.into(),
                max_len: 64,
            });
        }
        if token.is_empty()
            || !token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || (owner && c == b'-'))
        {
            return Err(TagNamespaceError::InvalidTokenFormat {
                token: token.into(),
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_paths_preserve_spelling_and_reject_retired_roots() {
        for uri in [
            "VFD_Conveyor.ActualSpeed",
            "Logic_Line1.Main.Running",
            "Line-1.Motor.Status.Ready",
        ] {
            assert!(TagUri::is_public(uri));
            let t = TagUri::parse(uri).unwrap();
            assert_eq!(format!("{}.{}", t.owner, t.path), uri);
        }
        for uri in [
            "external.P.LT1.level",
            "Internal.P.Main.X",
            "internal.Mode",
            "kernel.Bad",
            "Kernel.runtime.scan_time",
            "VFD..Speed",
            "A.B.",
            " A.B",
            "A.B ",
            "A:B.C",
            "A/B.C",
            "Modbus.HR1",
        ] {
            assert!(TagUri::parse(uri).is_err(), "{uri}");
        }
        assert_eq!(
            TagUri::parse("kernel.runtime.scan_time")
                .unwrap()
                .communication_scope(),
            TagCommunicationScope::Protected
        );
    }

    #[test]
    fn visibility_helpers_match_cross_module_rules() {
        assert!(VariableVisibility::Public.can_bind_read());
        assert!(VariableVisibility::Public.can_bind_write());
        assert!(VariableVisibility::Protected.can_bind_read());
        assert!(!VariableVisibility::Protected.can_bind_write());
        assert!(!VariableVisibility::Local.can_bind_read());
        assert!(!VariableVisibility::Local.can_bind_write());
    }
}

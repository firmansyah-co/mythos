//! # MythOS Core
//!
//! The HTTP/SSE API gateway, the field I/O runtime that feeds the tag bus, controller project
//! storage, the tag catalog, the device catalog parser, the data-type registry, accounts and the
//! module host. The HMI is a service module (`plugins/hmi`, ADR-011).

pub mod alarms;
pub mod api;
pub mod audit;
pub mod auth;
pub mod callhome;
pub mod catalog;
pub mod datatype;
pub mod historian;
pub mod io;
pub mod managed;
pub mod mcp;
pub mod modules;
pub mod node;
pub mod pairing;
pub mod plant;
pub mod remote;
pub mod runtimes;
/// Tag URIs, shared with modules through the module protocol crate.
pub use mythos_module::namespace;
pub mod pal;
pub mod server;
pub mod services;
pub mod storage;
pub mod tag;
pub mod tls;
pub mod updates;

pub use api::{create_router, ApiState, HealthResponse, TelemetryBatch, DEFAULT_INDEX_HTML};
pub use catalog::{
    AccessType, CatalogError, CatalogFingerprintEngine, DataType, DeviceCatalog, DeviceCategory,
    DeviceManifest, DeviceMetadata, DiscoveryConfig, FingerprintMatch, ModbusRtuConfig,
    PhysicalInterface, PinoutEntry, ProtocolConfig, RegisterDefinition, ScalingConfig,
    SupplyVoltage, UiConfig,
};
pub use historian::{HistorianError, HistorianQuery, HistorianSample, HistorianStore};
pub use namespace::{
    TagCommunicationScope, TagDomain, TagNamespaceError, TagUri, VariableVisibility,
};
pub use pal::*;
pub use storage::{
    default_projects_dir, ControllerStorage, ProjectConfig, ProjectWal, ProjectWalEntry,
    StorageError, TaskConfig, WalError,
};
pub use tag::{AccessMode, RetentionMode, TagCatalog, TagMetadata};

//! Accounts, sign-in, and what each account may do.
//!
//! Every account has one role. Roles are ordered: each may do everything the one below it may.
//!
//! | Role | May |
//! | :--- | :--- |
//! | `viewer` | read everything: projects, tags, live values, I/O status |
//! | `operator` | what a viewer may; reserved for operating the plant (writing setpoints) once writes exist |
//! | `engineer` | change projects: I/O configuration, screens, data types, faceplates, modules, activation |
//! | `admin` | manage accounts |
//!
//! A browser signs in with a username and password and gets a session cookie (HttpOnly,
//! SameSite=Strict). A program — an AI agent over MCP, a script — sends a personal access token
//! as `Authorization: Bearer <token>`; it acts with its owner's role.
//!
//! A new controller has no account. Until one exists the server prints a one-time setup code in
//! its log (or takes `MYTHOS_SETUP_CODE`), and the first administrator is created with it: only
//! someone who can read the controller's console can claim it.
//!
//! Accounts and tokens are kept in `<storage root>/.mythos-system/users.json` (owner-only on
//! Unix), passwords as Argon2id hashes and tokens as SHA-256 hashes. Sessions are kept in memory
//! only: restarting the server signs everyone out.

pub mod policy;

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub use policy::{required_access, Access};

/// The cookie that carries a browser session.
pub const SESSION_COOKIE: &str = "mythos_session";
/// Sets the setup code instead of a random one (for automated installs).
pub const SETUP_CODE_ENV: &str = "MYTHOS_SETUP_CODE";
/// How long a session lasts after sign-in.
pub const SESSION_LIFETIME: Duration = Duration::from_secs(12 * 60 * 60);
/// The shortest password accepted.
pub const MIN_PASSWORD_LEN: usize = 10;
/// Failed sign-ins in a row after which an account is locked for a while.
const LOCK_AFTER_FAILURES: u32 = 5;
const LOCK_FOR: Duration = Duration::from_secs(30);
/// What every access token starts with, so a leaked one can be recognised.
const TOKEN_PREFIX: &str = "mythos_pat_";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Operator,
    Engineer,
    Admin,
}

impl Role {
    pub const ALL: [Role; 4] = [Role::Viewer, Role::Operator, Role::Engineer, Role::Admin];
}

impl std::fmt::Display for Role {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Role::Viewer => "viewer",
            Role::Operator => "operator",
            Role::Engineer => "engineer",
            Role::Admin => "admin",
        })
    }
}

#[derive(Error, Debug, PartialEq, Eq)]
pub enum AuthError {
    #[error("unknown user or wrong password")]
    BadCredentials,
    #[error("too many failed sign-ins; try again in {0} seconds")]
    Locked(u64),
    #[error("an administrator already exists; sign in instead")]
    AlreadySetUp,
    #[error("the setup code is wrong")]
    BadSetupCode,
    #[error("a username is 1 to 64 lowercase letters, digits, '.', '_' or '-'")]
    BadUsername,
    #[error("the password must be at least {MIN_PASSWORD_LEN} characters")]
    WeakPassword,
    #[error("the current password is wrong")]
    WrongCurrentPassword,
    #[error("user '{0}' already exists")]
    UserExists(String),
    #[error("there is no user '{0}'")]
    NoSuchUser(String),
    #[error("there is no access token '{0}'")]
    NoSuchToken(String),
    #[error("this would leave no enabled administrator")]
    LastAdmin,
    #[error("an access token needs a name")]
    BadTokenName,
    #[error("the account '{username}' has the {role} role; this needs {needed} or higher")]
    RoleTooLow {
        username: String,
        role: Role,
        needed: Role,
    },
    #[error("the account store could not be written: {0}")]
    Store(String),
}

/// Who a request is from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Identity {
    pub username: String,
    pub display_name: String,
    /// The role the request acts with: the account's, or at most operator when `locked`.
    pub role: Role,
    /// `session`, or `token:<name>` for an access token.
    pub via: String,
    /// The browser session is locked to the operator runtime ([`Auth::lock_session`]): it acts
    /// as an operator at most, whatever the account's role, until someone signs in again.
    pub locked: bool,
}

/// An account as shown: never its password hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UserView {
    pub username: String,
    pub display_name: String,
    pub role: Role,
    pub disabled: bool,
    pub created_unix_s: u64,
}

/// An access token as shown: never the token itself, which is shown once, when it is made.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TokenView {
    pub id: String,
    pub name: String,
    pub created_unix_s: u64,
    pub last_used_unix_s: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredUser {
    username: String,
    display_name: String,
    role: Role,
    password_hash: String,
    #[serde(default)]
    disabled: bool,
    created_unix_s: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredToken {
    id: String,
    username: String,
    name: String,
    sha256: String,
    created_unix_s: u64,
    #[serde(default)]
    last_used_unix_s: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    users: Vec<StoredUser>,
    tokens: Vec<StoredToken>,
}

impl Store {
    fn user(&self, username: &str) -> Option<&StoredUser> {
        self.users.iter().find(|u| u.username == username)
    }

    fn enabled_admins(&self) -> usize {
        self.users
            .iter()
            .filter(|u| u.role == Role::Admin && !u.disabled)
            .count()
    }
}

struct Session {
    username: String,
    expires: Instant,
    /// Locked to the operator runtime ([`Auth::lock_session`]). Nothing unlocks a session.
    locked: bool,
}

#[derive(Default)]
struct Failures {
    count: u32,
    locked_until: Option<Instant>,
}

/// The accounts of one controller.
pub struct Auth {
    path: PathBuf,
    store: Mutex<Store>,
    /// Sessions by the SHA-256 of their cookie.
    sessions: Mutex<HashMap<String, Session>>,
    failures: Mutex<HashMap<String, Failures>>,
    setup_code: String,
    /// A hash to check a password against when the username does not exist, so the answer takes
    /// as long either way.
    decoy_hash: String,
    /// Who a paired node's token (`mythos_pair_…`) belongs to (ADR-012 §2.3, `crate::pairing`).
    pairing_lookup: std::sync::RwLock<Option<PairingLookup>>,
}

/// Finds the identity of a paired node from the token it presents.
pub type PairingLookup = std::sync::Arc<dyn Fn(&str) -> Option<Identity> + Send + Sync>;

/// The prefix of a token a paired node presents.
pub const PAIRING_TOKEN_PREFIX: &str = "mythos_pair_";

pub fn now_unix_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(crate) fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn sha256_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn hash_password(password: &str) -> Result<String, AuthError> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| AuthError::Store(e.to_string()))
}

fn password_matches(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|parsed| {
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed)
                .is_ok()
        })
        .unwrap_or(false)
}

/// Compare two secrets without stopping at the first difference.
pub(crate) fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}

pub fn valid_username(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn check_password(password: &str) -> Result<(), AuthError> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(AuthError::WeakPassword);
    }
    Ok(())
}

/// The file, beside `users.json`, of the new passwords asked for from outside the server
/// ([`ask_password_reset`]) and not yet made: by username, each as its hash.
const RESETS_FILE: &str = "password-resets.json";

#[derive(Debug, Default, Serialize, Deserialize)]
struct Resets {
    resets: std::collections::BTreeMap<String, String>,
}

/// The account store at `path`; `None` when there is no such file.
fn read_store(path: &Path) -> Result<Option<Store>, AuthError> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| {
            AuthError::Store(format!("{} is not an account store: {e}", path.display()))
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AuthError::Store(format!("{}: {e}", path.display()))),
    }
}

fn read_resets(path: &Path) -> Result<Option<Resets>, AuthError> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| {
            AuthError::Store(format!(
                "{} is not a list of password resets: {e}",
                path.display()
            ))
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AuthError::Store(format!("{}: {e}", path.display()))),
    }
}

/// The accounts kept in `dir/users.json`, read and nothing else: no reset asked for is made,
/// nothing is written. `None` when the file is not there. For a program beside the server
/// (the `mythos account` command), which must not write the server's file.
pub fn accounts_kept(dir: &Path) -> Result<Option<Vec<UserView>>, AuthError> {
    Ok(read_store(&dir.join("users.json"))?.map(|s| s.users.iter().map(view).collect()))
}

/// Ask, from outside the server, that the account `username` kept in `dir` gets a new
/// password nobody chose: made here, returned once, kept only as its hash. For whoever holds
/// the storage and has lost the password; no password is asked for, since the files are
/// theirs already.
///
/// The server's own file is not written: a running server holds the accounts in memory and
/// writes all of them back at each change and each use of an access token, which would undo
/// it. The new hash is kept beside it ([`RESETS_FILE`]) and made the account's password when
/// the server next starts ([`Auth::open`]). A reset asked for again replaces the one waiting,
/// and one waiting is let go of when the running server sets that account's password or
/// removes the account: the later word holds. The username is taken as sign-in takes it.
pub fn ask_password_reset(dir: &Path, username: &str) -> Result<String, AuthError> {
    let username = username.trim().to_ascii_lowercase();
    let known = accounts_kept(dir)?.unwrap_or_default();
    if !known.iter().any(|u| u.username == username) {
        return Err(AuthError::NoSuchUser(username));
    }
    // 96 bits from the system's generator, as 24 hexadecimal digits.
    let password = random_hex(12);
    let path = dir.join(RESETS_FILE);
    let mut asked = read_resets(&path)?.unwrap_or_default();
    asked.resets.insert(username, hash_password(&password)?);
    let json = serde_json::to_vec_pretty(&asked).map_err(|e| AuthError::Store(e.to_string()))?;
    crate::storage::atomic_write_private(&path, &json)
        .map_err(|e| AuthError::Store(format!("{}: {e}", path.display())))?;
    Ok(password)
}

/// Let go of the reset waiting for `username` in `dir`, if one is: its password was set, or
/// the account removed, by the running server since the reset was asked for, and the later
/// word holds. Without this the reset would replace, at the next start, a password chosen
/// after it, or become the password of another account made under the same name.
fn forget_password_reset(dir: &Path, username: &str) -> Result<(), AuthError> {
    let path = dir.join(RESETS_FILE);
    let Some(mut asked) = read_resets(&path)? else {
        return Ok(());
    };
    if asked.resets.remove(username).is_none() {
        return Ok(());
    }
    let written = if asked.resets.is_empty() {
        std::fs::remove_file(&path)
    } else {
        let json =
            serde_json::to_vec_pretty(&asked).map_err(|e| AuthError::Store(e.to_string()))?;
        crate::storage::atomic_write_private(&path, &json)
    };
    written.map_err(|e| AuthError::Store(format!("{}: {e}", path.display())))
}

/// Make the password resets asked for in `dir` ([`ask_password_reset`]): each account still
/// there gets its new hash, the accounts are written, and the file of resets is removed, so
/// none is made a second time over a password changed since. A file that cannot be read or
/// removed is an error naming it: the server then does not start with the old passwords as
/// if nothing had been asked.
fn apply_password_resets(dir: &Path, users: &Path, mut store: Store) -> Result<Store, AuthError> {
    let path = dir.join(RESETS_FILE);
    let Some(asked) = read_resets(&path)? else {
        return Ok(store);
    };
    let mut made = false;
    for user in &mut store.users {
        if let Some(hash) = asked.resets.get(&user.username) {
            user.password_hash = hash.clone();
            made = true;
            // Said where the server's start is read: a password changed with no word of it
            // would leave whoever knew the old one with no way to learn why it stopped.
            tracing::warn!(
                "The password of account '{}' was replaced at this start by a reset asked for from the command line (mythos account reset-password).",
                user.username
            );
        }
    }
    if made {
        let json =
            serde_json::to_vec_pretty(&store).map_err(|e| AuthError::Store(e.to_string()))?;
        crate::storage::atomic_write_private(users, &json)
            .map_err(|e| AuthError::Store(format!("{}: {e}", users.display())))?;
    }
    std::fs::remove_file(&path).map_err(|e| {
        AuthError::Store(format!(
            "{}: the password resets in it are made, and it could not be removed: {e}",
            path.display()
        ))
    })?;
    Ok(store)
}

impl Auth {
    /// The accounts kept in `dir/users.json`. A missing file is a controller with no account.
    /// A password reset asked for since the last start ([`ask_password_reset`]) is made first.
    pub fn open(dir: &Path) -> Result<Self, AuthError> {
        let path = dir.join("users.json");
        let store = apply_password_resets(dir, &path, read_store(&path)?.unwrap_or_default())?;
        let setup_code = std::env::var(SETUP_CODE_ENV)
            .ok()
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| random_hex(8));
        Ok(Self {
            path,
            store: Mutex::new(store),
            sessions: Mutex::new(HashMap::new()),
            failures: Mutex::new(HashMap::new()),
            setup_code,
            decoy_hash: hash_password(&random_hex(16))?,
            pairing_lookup: std::sync::RwLock::new(None),
        })
    }

    fn save(&self, store: &Store) -> Result<(), AuthError> {
        let err = |e: std::io::Error| AuthError::Store(e.to_string());
        let dir = self.path.parent().unwrap_or(Path::new("."));
        std::fs::create_dir_all(dir).map_err(err)?;
        let json = serde_json::to_vec_pretty(store).map_err(|e| AuthError::Store(e.to_string()))?;
        // It holds the password hashes: its owner's alone from the moment it is made.
        crate::storage::atomic_write_private(&self.path, &json).map_err(err)
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut Store) -> Result<T, AuthError>,
    ) -> Result<T, AuthError> {
        let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        let mut next = store.clone();
        let out = change(&mut next)?;
        self.save(&next)?;
        *store = next;
        Ok(out)
    }

    fn read<T>(&self, look: impl FnOnce(&Store) -> T) -> T {
        look(&self.store.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Whether no account exists yet, so the first administrator is still to be created.
    pub fn setup_required(&self) -> bool {
        self.read(|s| s.users.is_empty())
    }

    /// The code that creates the first administrator, while none exists.
    pub fn setup_code(&self) -> Option<&str> {
        self.setup_required().then_some(self.setup_code.as_str())
    }

    /// Create the first administrator and sign them in. Returns the session cookie value.
    pub fn set_up(
        &self,
        code: &str,
        username: &str,
        display_name: &str,
        password: &str,
    ) -> Result<(Identity, String), AuthError> {
        if !self.setup_required() {
            return Err(AuthError::AlreadySetUp);
        }
        if !same_secret(code.trim(), &self.setup_code) {
            return Err(AuthError::BadSetupCode);
        }
        self.create_user(username, display_name, Role::Admin, password)?;
        let identity = self
            .identity_of(username, "session".into())
            .ok_or(AuthError::BadCredentials)?;
        Ok((identity, self.new_session(username)))
    }

    /// Check a username and password and start a session. Returns the session cookie value.
    pub fn sign_in(&self, username: &str, password: &str) -> Result<(Identity, String), AuthError> {
        self.sign_in_as(username, password, Role::Viewer)
    }

    /// Sign in an account of at least the role `needed`, as leaving the operator runtime asks
    /// ([`Auth::lock_session`]). A lower account is refused with its right password too, and no
    /// session is started for it; a wrong password counts towards the lock as at any sign-in.
    pub fn sign_in_as(
        &self,
        username: &str,
        password: &str,
        needed: Role,
    ) -> Result<(Identity, String), AuthError> {
        let username = username.trim().to_ascii_lowercase();
        {
            let failures = self.failures.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(until) = failures.get(&username).and_then(|f| f.locked_until) {
                let now = Instant::now();
                if until > now {
                    return Err(AuthError::Locked((until - now).as_secs().max(1)));
                }
            }
        }
        let user = self.read(|s| s.user(&username).cloned());
        let ok = match &user {
            Some(u) => password_matches(password, &u.password_hash) && !u.disabled,
            None => {
                let _ = password_matches(password, &self.decoy_hash);
                false
            }
        };
        let mut failures = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        if !ok {
            let entry = failures.entry(username).or_default();
            entry.count += 1;
            if entry.count >= LOCK_AFTER_FAILURES {
                entry.locked_until = Some(Instant::now() + LOCK_FOR);
            }
            return Err(AuthError::BadCredentials);
        }
        failures.remove(&username);
        drop(failures);
        let identity = self
            .identity_of(&username, "session".into())
            .ok_or(AuthError::BadCredentials)?;
        if identity.role < needed {
            return Err(AuthError::RoleTooLow {
                username,
                role: identity.role,
                needed,
            });
        }
        Ok((identity, self.new_session(&username)))
    }

    fn new_session(&self, username: &str) -> String {
        let cookie = random_hex(32);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                sha256_hex(&cookie),
                Session {
                    username: username.to_string(),
                    expires: Instant::now() + SESSION_LIFETIME,
                    locked: false,
                },
            );
        cookie
    }

    /// Lock the browser session behind `cookie` to the operator runtime. From now on it acts as
    /// an operator at most, whatever its account's role, and nothing unlocks it: leaving the
    /// runtime is signing in again ([`Auth::sign_in_as`]), which starts another session.
    /// `None` when there is no such session.
    pub fn lock_session(&self, cookie: &str) -> Option<Identity> {
        {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let session = sessions
                .get_mut(&sha256_hex(cookie))
                .filter(|s| s.expires > Instant::now())?;
            session.locked = true;
        }
        self.from_session(cookie)
    }

    pub fn sign_out(&self, cookie: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&sha256_hex(cookie));
    }

    /// The current account behind `username`, if it exists and is enabled. A role or an account
    /// changed by an administrator takes effect on the next request.
    fn identity_of(&self, username: &str, via: String) -> Option<Identity> {
        self.read(|s| {
            s.user(username).filter(|u| !u.disabled).map(|u| Identity {
                username: u.username.clone(),
                display_name: u.display_name.clone(),
                role: u.role,
                via,
                locked: false,
            })
        })
    }

    /// Who a session cookie belongs to, with the role a locked session is held to.
    pub fn from_session(&self, cookie: &str) -> Option<Identity> {
        let key = sha256_hex(cookie);
        let (username, locked) = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            match sessions.get(&key) {
                Some(s) if s.expires > Instant::now() => (s.username.clone(), s.locked),
                Some(_) => {
                    sessions.remove(&key);
                    return None;
                }
                None => return None,
            }
        };
        let mut identity = self.identity_of(&username, "session".into())?;
        if locked {
            identity.role = identity.role.min(Role::Operator);
            identity.locked = true;
        }
        Some(identity)
    }

    /// Recognise paired nodes' tokens with `lookup` (`crate::pairing`).
    pub fn set_pairing_lookup(&self, lookup: PairingLookup) {
        *self
            .pairing_lookup
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(lookup);
    }

    /// Who an access token belongs to: an account's, or a paired node's.
    pub fn from_token(&self, token: &str) -> Option<Identity> {
        if token.starts_with(PAIRING_TOKEN_PREFIX) {
            let lookup = self
                .pairing_lookup
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            return lookup.and_then(|lookup| lookup(token));
        }
        if !token.starts_with(TOKEN_PREFIX) {
            return None;
        }
        let hash = sha256_hex(token);
        let found = self.read(|s| {
            s.tokens
                .iter()
                .find(|t| same_secret(&t.sha256, &hash))
                .map(|t| (t.id.clone(), t.username.clone(), t.name.clone()))
        })?;
        let identity = self.identity_of(&found.1, format!("token:{}", found.2))?;
        // Recording the use is best effort: failing to write it must not refuse the request.
        let _ = self.update(|s| {
            if let Some(t) = s.tokens.iter_mut().find(|t| t.id == found.0) {
                t.last_used_unix_s = Some(now_unix_s());
            }
            Ok(())
        });
        Some(identity)
    }

    pub fn change_own_password(
        &self,
        username: &str,
        current: &str,
        new: &str,
        keep_session: Option<&str>,
    ) -> Result<(), AuthError> {
        let hash = self
            .read(|s| s.user(username).map(|u| u.password_hash.clone()))
            .ok_or_else(|| AuthError::NoSuchUser(username.into()))?;
        if !password_matches(current, &hash) {
            return Err(AuthError::WrongCurrentPassword);
        }
        self.set_password(username, new)?;
        self.end_sessions_except(username, keep_session);
        Ok(())
    }

    fn set_password(&self, username: &str, new: &str) -> Result<(), AuthError> {
        check_password(new)?;
        let hash = hash_password(new)?;
        self.update(|s| {
            let user = s
                .users
                .iter_mut()
                .find(|u| u.username == username)
                .ok_or_else(|| AuthError::NoSuchUser(username.into()))?;
            user.password_hash = hash;
            Ok(())
        })?;
        self.later_word_holds(username);
        Ok(())
    }

    /// The account's password was set, or the account removed, here: a reset asked for
    /// before that no longer waits ([`forget_password_reset`]). The change itself is made
    /// and kept whether or not the reset could be let go of; when it could not, that is
    /// said, since the reset would then replace this change at the next start.
    fn later_word_holds(&self, username: &str) {
        let dir = self.path.parent().unwrap_or(Path::new("."));
        if let Err(e) = forget_password_reset(dir, username) {
            tracing::warn!(
                "A password reset asked for from the command line still waits for account '{username}' and will replace its password at the next start: {e}"
            );
        }
    }

    fn end_sessions_except(&self, username: &str, keep: Option<&str>) {
        let keep = keep.map(sha256_hex);
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|key, s| s.username != username || Some(key) == keep.as_ref());
    }

    // ---- accounts (administrators) -------------------------------------------------------

    pub fn users(&self) -> Vec<UserView> {
        self.read(|s| s.users.iter().map(view).collect())
    }

    pub fn create_user(
        &self,
        username: &str,
        display_name: &str,
        role: Role,
        password: &str,
    ) -> Result<UserView, AuthError> {
        let username = username.trim().to_ascii_lowercase();
        if !valid_username(&username) {
            return Err(AuthError::BadUsername);
        }
        check_password(password)?;
        let hash = hash_password(password)?;
        self.update(|s| {
            if s.user(&username).is_some() {
                return Err(AuthError::UserExists(username.clone()));
            }
            let user = StoredUser {
                display_name: if display_name.trim().is_empty() {
                    username.clone()
                } else {
                    display_name.trim().to_string()
                },
                username: username.clone(),
                role,
                password_hash: hash,
                disabled: false,
                created_unix_s: now_unix_s(),
            };
            let shown = view(&user);
            s.users.push(user);
            Ok(shown)
        })
    }

    /// Change an account. `None` leaves a field as it is.
    pub fn update_user(
        &self,
        username: &str,
        display_name: Option<&str>,
        role: Option<Role>,
        disabled: Option<bool>,
        password: Option<&str>,
    ) -> Result<UserView, AuthError> {
        if let Some(p) = password {
            check_password(p)?;
        }
        let hash = password.map(hash_password).transpose()?;
        let shown = self.update(|s| {
            let user = s
                .users
                .iter_mut()
                .find(|u| u.username == username)
                .ok_or_else(|| AuthError::NoSuchUser(username.into()))?;
            if let Some(name) = display_name {
                if !name.trim().is_empty() {
                    user.display_name = name.trim().to_string();
                }
            }
            if let Some(role) = role {
                user.role = role;
            }
            if let Some(disabled) = disabled {
                user.disabled = disabled;
            }
            if let Some(hash) = hash {
                user.password_hash = hash;
            }
            let shown = view(user);
            if s.enabled_admins() == 0 {
                return Err(AuthError::LastAdmin);
            }
            Ok(shown)
        })?;
        if password.is_some() {
            self.later_word_holds(username);
        }
        if shown.disabled || password.is_some() {
            self.end_sessions_except(username, None);
        }
        Ok(shown)
    }

    pub fn delete_user(&self, username: &str) -> Result<(), AuthError> {
        self.update(|s| {
            let before = s.users.len();
            s.users.retain(|u| u.username != username);
            if s.users.len() == before {
                return Err(AuthError::NoSuchUser(username.into()));
            }
            if s.enabled_admins() == 0 {
                return Err(AuthError::LastAdmin);
            }
            s.tokens.retain(|t| t.username != username);
            Ok(())
        })?;
        self.end_sessions_except(username, None);
        self.later_word_holds(username);
        Ok(())
    }

    // ---- access tokens -------------------------------------------------------------------

    pub fn tokens_of(&self, username: &str) -> Vec<TokenView> {
        self.read(|s| {
            s.tokens
                .iter()
                .filter(|t| t.username == username)
                .map(|t| TokenView {
                    id: t.id.clone(),
                    name: t.name.clone(),
                    created_unix_s: t.created_unix_s,
                    last_used_unix_s: t.last_used_unix_s,
                })
                .collect()
        })
    }

    /// Make an access token for `username`. Returns it with the token itself, which is never
    /// shown again.
    pub fn create_token(
        &self,
        username: &str,
        name: &str,
    ) -> Result<(TokenView, String), AuthError> {
        let name = name.trim();
        if name.is_empty() || name.len() > 100 {
            return Err(AuthError::BadTokenName);
        }
        let secret = format!("{TOKEN_PREFIX}{}", random_hex(32));
        let stored = StoredToken {
            id: random_hex(6),
            username: username.to_string(),
            name: name.to_string(),
            sha256: sha256_hex(&secret),
            created_unix_s: now_unix_s(),
            last_used_unix_s: None,
        };
        let shown = TokenView {
            id: stored.id.clone(),
            name: stored.name.clone(),
            created_unix_s: stored.created_unix_s,
            last_used_unix_s: None,
        };
        self.update(|s| {
            if s.user(username).is_none() {
                return Err(AuthError::NoSuchUser(username.into()));
            }
            s.tokens.push(stored);
            Ok(())
        })?;
        Ok((shown, secret))
    }

    pub fn revoke_token(&self, username: &str, id: &str) -> Result<(), AuthError> {
        self.update(|s| {
            let before = s.tokens.len();
            s.tokens.retain(|t| !(t.username == username && t.id == id));
            if s.tokens.len() == before {
                return Err(AuthError::NoSuchToken(id.into()));
            }
            Ok(())
        })
    }
}

fn view(u: &StoredUser) -> UserView {
    UserView {
        username: u.username.clone(),
        display_name: u.display_name.clone(),
        role: u.role,
        disabled: u.disabled,
        created_unix_s: u.created_unix_s,
    }
}

pub const GITHUB_INSTALL_URL: &str =
    "https://github.com/apps/firmansyahco-mythos/installations/new";

/// Only these provider URLs may leave the CLI or the desktop shell through
/// the system browser. A controller response is never an arbitrary open target.
pub fn github_login_url(value: &str) -> bool {
    if value == "https://github.com/login/device" {
        return true;
    }
    value.starts_with("https://github.com/login/oauth/authorize?")
        && value.len() < 4096
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b":/.%_-?=&~".contains(&b))
        && url::Url::parse(value).is_ok_and(|url| {
            ["client_id", "state", "code_challenge", "redirect_uri"]
                .iter()
                .all(|field| url.query_pairs().any(|(k, v)| k == *field && !v.is_empty()))
                && url
                    .query_pairs()
                    .any(|(k, v)| k == "code_challenge_method" && v == "S256")
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A password lost, the reset asked for beside a running server. Whatever the running
    /// server writes afterwards (a use of an access token, a new account) does not undo it:
    /// when the server next starts the account has the new password and not the old, and the
    /// rest of it is as it was. Made once: a password changed after that start holds over
    /// the next.
    #[test]
    fn a_reset_asked_beside_a_running_server_is_made_when_it_next_starts() {
        let (dir, server) = auth();
        let code = server.setup_code().unwrap().to_string();
        server
            .set_up(&code, "root", "Root", "a long password")
            .unwrap();
        let (_, token) = server.create_token("root", "ci").unwrap();

        let new = ask_password_reset(dir.path(), " Root ").unwrap();
        assert!(new.len() >= 24, "{new}");
        assert_eq!(
            ask_password_reset(dir.path(), "nobody"),
            Err(AuthError::NoSuchUser("nobody".into()))
        );
        // The running server writes its accounts back, twice.
        assert!(server.from_token(&token).is_some());
        server
            .create_user("op", "Operator", Role::Operator, "another long one")
            .unwrap();
        assert!(
            server.sign_in("root", "a long password").is_ok(),
            "until it restarts, the running server knows the old one"
        );

        let restarted = Auth::open(dir.path()).unwrap();
        assert_eq!(
            restarted.sign_in("root", "a long password").unwrap_err(),
            AuthError::BadCredentials
        );
        let (who, _) = restarted.sign_in("root", &new).unwrap();
        assert_eq!((who.username.as_str(), who.role), ("root", Role::Admin));
        assert!(
            restarted.from_token(&token).is_some(),
            "its tokens are kept"
        );
        assert!(restarted.sign_in("op", "another long one").is_ok());
        assert!(!dir.path().join(RESETS_FILE).exists());
        let stored = std::fs::read_to_string(dir.path().join("users.json")).unwrap();
        assert!(!stored.contains(&new), "kept as a hash only");
        #[cfg(unix)]
        assert!(owner_only(&dir.path().join("users.json")));

        restarted
            .change_own_password("root", &new, "chosen after the reset", None)
            .unwrap();
        let again = Auth::open(dir.path()).unwrap();
        assert!(again.sign_in("root", "chosen after the reset").is_ok());
        assert!(again.sign_in("root", &new).is_err());
    }

    /// The later word holds. A reset asked for twice: the second password is the account's
    /// and the first is not. A password set through the running server after a reset, by the
    /// account itself or by an administrator, is the account's at the next start, and the
    /// reset's is not. An account removed and made again under the same name keeps the
    /// password it was made with. A reset nobody overtook still waits beside them.
    #[test]
    fn a_reset_is_overtaken_by_a_later_reset_a_later_password_or_the_accounts_removal() {
        let (dir, server) = auth();
        let code = server.setup_code().unwrap().to_string();
        server
            .set_up(&code, "root", "Root", "a long password")
            .unwrap();
        for name in ["twice", "own", "set", "gone", "waits"] {
            server
                .create_user(name, name, Role::Operator, "made with this one")
                .unwrap();
        }
        let first = ask_password_reset(dir.path(), "twice").unwrap();
        let second = ask_password_reset(dir.path(), "twice").unwrap();
        let own = ask_password_reset(dir.path(), "own").unwrap();
        let set = ask_password_reset(dir.path(), "set").unwrap();
        let gone = ask_password_reset(dir.path(), "gone").unwrap();
        let waits = ask_password_reset(dir.path(), "waits").unwrap();

        server
            .change_own_password("own", "made with this one", "chosen by its owner", None)
            .unwrap();
        server
            .update_user("set", None, None, None, Some("set by an administrator"))
            .unwrap();
        server.delete_user("gone").unwrap();
        server
            .create_user("gone", "another", Role::Viewer, "another account's own")
            .unwrap();
        assert!(dir.path().join(RESETS_FILE).exists(), "two still wait");

        let restarted = Auth::open(dir.path()).unwrap();
        let signs_in = |name: &str, password: &str| restarted.sign_in(name, password).is_ok();
        assert!(signs_in("twice", &second) && !signs_in("twice", &first));
        assert!(signs_in("own", "chosen by its owner") && !signs_in("own", &own));
        assert!(signs_in("set", "set by an administrator") && !signs_in("set", &set));
        assert!(signs_in("gone", "another account's own") && !signs_in("gone", &gone));
        assert!(signs_in("waits", &waits) && !signs_in("waits", "made with this one"));
        assert!(!dir.path().join(RESETS_FILE).exists());
    }

    /// The reset asked for is kept as a hash, in a file its owner's alone; one asked of no
    /// account, or where no account is kept, makes no file; a file of resets that cannot be
    /// read stops the start and is named.
    #[test]
    fn a_reset_asked_for_is_kept_as_a_hash_and_an_unreadable_one_is_named() {
        let (dir, auth) = auth();
        let resets = dir.path().join(RESETS_FILE);
        assert!(ask_password_reset(dir.path(), "root").is_err());
        assert_eq!(accounts_kept(dir.path()), Ok(None));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);

        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "Root", "a long password")
            .unwrap();
        let before = std::fs::read(dir.path().join("users.json")).unwrap();
        let new = ask_password_reset(dir.path(), "root").unwrap();
        assert!(!std::fs::read_to_string(&resets).unwrap().contains(&new));
        #[cfg(unix)]
        assert!(owner_only(&resets));
        assert_eq!(
            std::fs::read(dir.path().join("users.json")).unwrap(),
            before,
            "the server's own file is not written by the ask"
        );
        let listed = accounts_kept(dir.path()).unwrap().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].username, "root");

        std::fs::write(&resets, "not json").unwrap();
        let said = Auth::open(dir.path()).err().unwrap().to_string();
        assert!(
            said.contains(RESETS_FILE) && said.contains("is not a list of password resets"),
            "{said}"
        );
    }

    /// The file is its owner's alone.
    #[cfg(unix)]
    fn owner_only(path: &std::path::Path) -> bool {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777 == 0o600
    }

    /// The temporary file of a save is that one save's own, not one name for every save of
    /// the process: something of the name used before (`.users.json.<process id>.tmp`) is in
    /// no save's way. And the file, which holds the password hashes, is its owner's alone.
    #[test]
    fn the_users_are_kept_whatever_holds_the_name_the_writer_used_before() {
        let (dir, auth) = auth();
        let before = dir
            .path()
            .join(format!(".users.json.{}.tmp", std::process::id()));
        std::fs::create_dir(&before).unwrap();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "Root", "a long password")
            .unwrap();
        let reopened = Auth::open(dir.path()).unwrap();
        assert!(!reopened.setup_required());
        assert!(before.is_dir());
        #[cfg(unix)]
        assert!(owner_only(&dir.path().join("users.json")));
    }

    fn auth() -> (tempfile::TempDir, Auth) {
        let dir = tempfile::tempdir().unwrap();
        let auth = Auth::open(dir.path()).unwrap();
        (dir, auth)
    }

    #[test]
    fn roles_are_ordered_so_a_higher_one_includes_the_lower() {
        assert!(Role::Viewer < Role::Operator);
        assert!(Role::Operator < Role::Engineer);
        assert!(Role::Engineer < Role::Admin);
    }

    #[test]
    fn the_first_administrator_needs_the_setup_code_and_only_once() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        assert_eq!(
            auth.set_up("wrong", "root", "Root", "a long password")
                .unwrap_err(),
            AuthError::BadSetupCode
        );
        let (me, _cookie) = auth
            .set_up(&code, "root", "Root", "a long password")
            .unwrap();
        assert_eq!(me.role, Role::Admin);
        assert_eq!(auth.setup_code(), None);
        assert_eq!(
            auth.set_up(&code, "second", "", "a long password")
                .unwrap_err(),
            AuthError::AlreadySetUp
        );
    }

    #[test]
    fn accounts_survive_a_restart_and_passwords_are_not_stored() {
        let dir = tempfile::tempdir().unwrap();
        {
            let auth = Auth::open(dir.path()).unwrap();
            let code = auth.setup_code().unwrap().to_string();
            auth.set_up(&code, "root", "", "a long password").unwrap();
        }
        let text = std::fs::read_to_string(dir.path().join("users.json")).unwrap();
        assert!(!text.contains("a long password"));
        assert!(text.contains("$argon2id$"));
        let auth = Auth::open(dir.path()).unwrap();
        assert!(!auth.setup_required());
        auth.sign_in("root", "a long password").unwrap();
    }

    #[test]
    fn repeated_wrong_passwords_lock_the_account_for_a_while() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        for _ in 0..LOCK_AFTER_FAILURES {
            assert_eq!(
                auth.sign_in("root", "nope").unwrap_err(),
                AuthError::BadCredentials
            );
        }
        assert!(matches!(
            auth.sign_in("root", "a long password"),
            Err(AuthError::Locked(_))
        ));
    }

    /// A session locked to the operator runtime acts as an operator at most, says so, and stays
    /// locked: only signing in again starts a session with the account's own role.
    #[test]
    fn a_locked_session_acts_as_an_operator_until_someone_signs_in_again() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        auth.create_user("vera", "Vera", Role::Viewer, "another password")
            .unwrap();
        let (_, cookie) = auth.sign_in("root", "a long password").unwrap();
        assert!(!auth.from_session(&cookie).unwrap().locked);

        let locked = auth.lock_session(&cookie).unwrap();
        assert_eq!((locked.role, locked.locked), (Role::Operator, true));
        let again = auth.from_session(&cookie).unwrap();
        assert_eq!(
            (again.username.as_str(), again.role, again.locked),
            ("root", Role::Operator, true)
        );
        assert_eq!(
            auth.lock_session(&cookie).unwrap().role,
            Role::Operator,
            "locking again changes nothing"
        );

        // A lock never raises a role: a viewer's locked session stays a viewer's.
        let (_, low) = auth.sign_in("vera", "another password").unwrap();
        assert_eq!(auth.lock_session(&low).unwrap().role, Role::Viewer);

        // Signing in again starts a session of its own, with the account's role.
        let (me, fresh) = auth
            .sign_in_as("root", "a long password", Role::Engineer)
            .unwrap();
        assert_eq!((me.role, me.locked), (Role::Admin, false));
        assert_eq!(auth.from_session(&fresh).unwrap().role, Role::Admin);
        assert!(auth.from_session(&cookie).unwrap().locked);

        assert!(auth.lock_session("no such session").is_none());
    }

    /// Leaving the runtime asks for an engineer: a lower account is refused with its right
    /// password too and gets no session, and wrong passwords still lock the account.
    #[test]
    fn signing_in_as_at_least_a_role_refuses_a_lower_account() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        auth.create_user("otto", "Otto", Role::Operator, "another password")
            .unwrap();
        let sessions = || auth.sessions.lock().unwrap().len();
        let before = sessions();
        assert_eq!(
            auth.sign_in_as("otto", "another password", Role::Engineer)
                .unwrap_err(),
            AuthError::RoleTooLow {
                username: "otto".into(),
                role: Role::Operator,
                needed: Role::Engineer
            }
        );
        assert_eq!(sessions(), before, "no session is started for it");
        assert!(auth
            .sign_in_as("otto", "another password", Role::Operator)
            .is_ok());

        for _ in 0..LOCK_AFTER_FAILURES {
            assert_eq!(
                auth.sign_in_as("root", "nope", Role::Engineer).unwrap_err(),
                AuthError::BadCredentials
            );
        }
        assert!(matches!(
            auth.sign_in_as("root", "a long password", Role::Engineer),
            Err(AuthError::Locked(_))
        ));
    }

    #[test]
    fn the_last_enabled_administrator_cannot_be_removed_disabled_or_demoted() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        assert_eq!(auth.delete_user("root").unwrap_err(), AuthError::LastAdmin);
        assert_eq!(
            auth.update_user("root", None, Some(Role::Viewer), None, None)
                .unwrap_err(),
            AuthError::LastAdmin
        );
        assert_eq!(
            auth.update_user("root", None, None, Some(true), None)
                .unwrap_err(),
            AuthError::LastAdmin
        );
        // Nothing was changed by the refusals.
        assert_eq!(auth.users()[0].role, Role::Admin);
        assert!(!auth.users()[0].disabled);
    }

    #[test]
    fn a_disabled_account_loses_its_session_and_cannot_sign_in() {
        let (_d, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        auth.create_user("ana", "Ana", Role::Engineer, "another password")
            .unwrap();
        let (_, cookie) = auth.sign_in("ana", "another password").unwrap();
        assert!(auth.from_session(&cookie).is_some());
        auth.update_user("ana", None, None, Some(true), None)
            .unwrap();
        assert!(auth.from_session(&cookie).is_none());
        assert_eq!(
            auth.sign_in("ana", "another password").unwrap_err(),
            AuthError::BadCredentials
        );
    }

    #[test]
    fn a_token_acts_as_its_owner_until_revoked_and_is_stored_only_as_a_hash() {
        let (dir, auth) = auth();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "", "a long password").unwrap();
        let (shown, secret) = auth.create_token("root", "claude").unwrap();
        assert!(secret.starts_with(TOKEN_PREFIX));
        let me = auth.from_token(&secret).unwrap();
        assert_eq!(
            (me.username.as_str(), me.via.as_str()),
            ("root", "token:claude")
        );
        let stored = std::fs::read_to_string(dir.path().join("users.json")).unwrap();
        assert!(!stored.contains(&secret));
        auth.revoke_token("root", &shown.id).unwrap();
        assert!(auth.from_token(&secret).is_none());
    }
}

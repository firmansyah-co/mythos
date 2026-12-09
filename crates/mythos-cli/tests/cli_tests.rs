//! Integration tests for mythos-cli lifecycle management and packaging.

use mythos_cli::channel::ChannelManager;
use mythos_cli::config::{CliConfig, ReleaseChannel};
use mythos_cli::Parser;
use mythos_cli::{execute_command, Cli, Commands};

#[test]
fn test_cli_channel_default_and_switch() {
    let tmp = tempfile::tempdir().unwrap();
    let mythos_dir = tmp.path().join(".mythos");

    // 1. Initial channel defaults to Release
    let ch = ChannelManager::get_channel(&mythos_dir).unwrap();
    assert_eq!(ch, ReleaseChannel::Release);

    // 2. Switch to RC
    ChannelManager::switch_channel(&mythos_dir, ReleaseChannel::Rc).unwrap();
    let ch_rc = ChannelManager::get_channel(&mythos_dir).unwrap();
    assert_eq!(ch_rc, ReleaseChannel::Rc);

    // 3. Switch to Dev
    ChannelManager::switch_channel(&mythos_dir, ReleaseChannel::Dev).unwrap();
    let ch_dev = ChannelManager::get_channel(&mythos_dir).unwrap();
    assert_eq!(ch_dev, ReleaseChannel::Dev);

    // Verify config file content directly
    let cfg = CliConfig::load_from(&mythos_dir).unwrap();
    assert_eq!(cfg.channel, ReleaseChannel::Dev);
}

#[tokio::test]
async fn test_cli_subcommand_dispatch_and_argument_parsing() {
    let tmp = tempfile::tempdir().unwrap();
    let mythos_dir = tmp.path().join(".mythos");

    let dir_arg = format!("--mythos-dir={}", mythos_dir.display());

    // Test channel command parsing
    let cli = Cli::try_parse_from(["mythos", &dir_arg, "channel"]).unwrap();
    assert!(matches!(cli.command, Commands::Channel { action: None }));
    execute_command(cli.command, &mythos_dir).await.unwrap();

    // Test channel switch
    let cli_sw = Cli::try_parse_from(["mythos", &dir_arg, "channel", "switch", "rc"]).unwrap();
    execute_command(cli_sw.command, &mythos_dir).await.unwrap();
    assert_eq!(
        ChannelManager::get_channel(&mythos_dir).unwrap(),
        ReleaseChannel::Rc
    );

    // update, versions --remote and rollback are exercised against a real feed in
    // updater_tests.rs.
}

/// `mythos account reset-password`: the account kept in a storage root gets a new password,
/// said once, made when the server next starts on that root; until then the server's own
/// file is as it was. A root that keeps no account, and a username that is not there, are
/// refused in words, and nothing is made in the root.
#[test]
fn a_lost_password_is_replaced_from_the_command_line() {
    use mythos_cli::{execute_account, AccountCommands};
    use mythos_core::auth::{Auth, AuthError};

    let root = tempfile::tempdir().unwrap();
    let asked = |action| execute_account(action);
    let reset = |username: &str| AccountCommands::ResetPassword {
        username: username.into(),
        storage: Some(root.path().to_path_buf()),
    };

    let none = asked(reset("root")).unwrap_err();
    assert!(none.contains("no accounts are kept in"), "{none}");
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

    let system = root.path().join(".mythos-system");
    {
        let auth = Auth::open(&system).unwrap();
        let code = auth.setup_code().unwrap().to_string();
        auth.set_up(&code, "root", "Root", "a long password")
            .unwrap();
    }
    let users = system.join("users.json");
    let before = std::fs::read(&users).unwrap();
    let listed = asked(AccountCommands::List {
        storage: Some(root.path().to_path_buf()),
    })
    .unwrap();
    assert_eq!(listed, "root (admin)\n");

    let unknown = asked(reset("rot")).unwrap_err();
    assert!(
        unknown.contains("there is no account 'rot'") && unknown.contains("the accounts are: root"),
        "{unknown}"
    );
    assert_eq!(std::fs::read_dir(&system).unwrap().count(), 1, "{unknown}");

    // As sign-in takes a username: any letter case, spaces around it.
    let said = asked(reset(" Root ")).unwrap();
    let password = said
        .lines()
        .next()
        .and_then(|l| l.strip_prefix("New password of 'root': "))
        .unwrap_or_else(|| panic!("{said}"))
        .to_string();
    assert!(said.contains("next starts: restart"), "{said}");
    assert_eq!(std::fs::read(&users).unwrap(), before);

    // As the server does when it starts on that root.
    let auth = Auth::open(&system).unwrap();
    assert_eq!(
        auth.sign_in("root", "a long password").unwrap_err(),
        AuthError::BadCredentials
    );
    assert!(auth.sign_in("root", &password).is_ok());

    // The command line itself reaches it.
    let cli = Cli::parse_from([
        "mythos",
        "account",
        "reset-password",
        "root",
        "--storage",
        root.path().to_str().unwrap(),
    ]);
    assert!(matches!(
        cli.command,
        Commands::Account {
            action: AccountCommands::ResetPassword { .. }
        }
    ));
}

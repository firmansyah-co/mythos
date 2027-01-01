# Version a plant with Git and GitHub

Open the plant as an administrator. Choose **Project → Version Control** or
**Version Control** in the project tree. Select **Enable version control**.
The connected engineering host needs Git on its PATH with support for
`--config-env` for GitHub operations. Local history works offline.

Each saved plant ID owns one managed Git repository with a local `main`
branch. A commit includes the root and its owned device projects in their
existing directories. The plant can link to one GitHub repository and branch.
Other plants have independent history and bindings.

For the CLI, connect directly to the same trusted host. Use
`mythosctl --controller HOST:PORT` with a verified `MYTHOS_FINGERPRINT` and an
administrator `MYTHOS_TOKEN`. These are MythOS credentials. Both clients use
`POST /api/v1/vcs` for explicit operations. Passive status and inline blame
use the read-only `GET /api/v1/vcs` endpoint. Peer forwarding and MCP access are unavailable.

## Commit and compare

1. Save open editors. In **Changes**, refresh the saved files, review the
   exclusions and select **Review diff**. Unsaved editor buffers stay local.
2. Enter a one-line description and select **Commit locally**. The server
   checks the saved bytes and previous commit again. If either changed,
   refresh and review the new version.
3. In **History**, select a commit to see its changes against its first
   parent. Pick a comparison base to compare two versions. With the logic
   module loaded, compatible LD, FBD and SFC changes have a graphical view
   alongside the [XML diff](plant-recovery.md#diff-and-validation-limits).
   The CLI returns the patch and available XML pairs.

The examples use a saved plant named `line`. Copy the `revision` from the
latest status into `REVISION` after reviewing it. Use a full commit ID from
the log for `COMMIT`.

```sh
mythosctl vcs init line
mythosctl vcs status line
mythosctl vcs diff line
mythosctl vcs commit line -m "Adjust mixer timing" --revision "$REVISION"
mythosctl vcs log line
mythosctl vcs diff line --base "$COMMIT" --reference HEAD
```

The log shows the latest 100 commits. The review covers saved logic sources,
project and plant configuration, I/O, runtimes, tags, tasks, data definitions,
HMI screens, faceplates and text notes on the engineering file allowlist.
Unknown files are excluded. Host credentials, GitHub bindings and runtime
state stay outside the staged snapshot. Embedded credentials and common
secret patterns can block a commit. Inspect all changes yourself, including
notes, URLs, network addresses and commit messages. Automated checks can
miss sensitive information.

## Inspect a single file in the IDE

Once enabled, the editor header shows the current branch and the number of
saved changes. Select it to review the project. The tree marks added, modified
and deleted backing files with **A**, **M** or **D** when the object is still
present. The unsaved asterisk is independent. The full deletion list is in
**Changes**. Status refreshes after a local save or when the window regains
focus. Use **Refresh version control** to check changes from another client.

Open **File history** from an editor header or a tree context menu. Modules
declare their relevant files. **Files** in Version Control also lists every
tracked path, including owned device files. Data types live in
`data/types/*.st`. Many objects share one JSON document, such as HMI screens
or data blocks. Their history covers that entire document.

- **Diff** compares the saved file against the last commit. Select an earlier
  revision to see that commit against its first parent.
- **Blame** shows the Git author and revision for each line. Select a hash to
  open the change. An ST program or library editor shows the selected line's
  author, hash and summary inline. Click the annotation to open its file.
  Unsaved edits suppress attribution. Saved lines outside Git read
  **Uncommitted**. The editor accounts for declarations hidden above the body.
- Diagrams use the visual comparison. Blame on XML describes physical XML
  lines. It cannot establish authorship of a graphical symbol. The file log
  covers up to 100 commits at the chosen path. Look up earlier names separately
  after a rename. Blame supports UTF-8 source up to 512 KiB and 10,000 lines.

Use repository-relative paths from `vcs status`, including the owning project ID.
Plain CLI blame prints the abbreviated commit ID, author, line number and code.
With `--json`, `lines` maps physical line numbers to commit IDs or null, alongside
the full source and commit metadata.

```sh
mythosctl vcs log line --path line/logic/programs/Mixer.st
mythosctl vcs diff line --path line/logic/programs/Mixer.st
mythosctl vcs blame line line/logic/programs/Mixer.st
mythosctl --json vcs blame line line/logic/programs/Mixer.st --reference HEAD
```

## Connect a GitHub account

Create or use a GitHub App with [device flow enabled](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token).
Grant the app and user access to the intended repositories. Allow read access
to contents for fetch, write access for push, and the appropriate permissions
for [repository creation](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user)
or [pull requests](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)
when needed. Organization policies, app installation scope and branch rules
can restrict an operation.

- **In the IDE**, choose **GitHub**, enter the public GitHub App client ID
  and choose **Sign in to GitHub**.
- **In the CLI**, use `mythosctl vcs auth login --client-id "$CLIENT_ID"`.
  The CLI also reads `MYTHOS_GITHUB_CLIENT_ID` when the flag is omitted.
- **On the host**, set `MYTHOS_GITHUB_CLIENT_ID` in the environment of the
  process serving the project. This setting takes precedence for all clients
  and hides the ID field in the IDE.

Enter the displayed code at [GitHub device login](https://github.com/login/device).
Check the app and account before approving. Never enter an access token or
client secret in MythOS. Interactive clients wait for approval.
`mythosctl --json vcs auth login` returns a pending code. Call
`mythosctl --json vcs auth poll` at the advertised interval.

The host keeps credentials in memory for up to eight hours or the shorter
GitHub lifetime. A restart clears them. Each MythOS browser session or API
token has its own login. Call `mythosctl vcs auth status` to check it.
Use **Sign out of GitHub** or `mythosctl vcs auth logout` to forget it on
this host. To revoke GitHub access, use GitHub account settings.

## Publish or link

**Publish to GitHub** creates a repository and pushes committed history.
Private is the default. Choose an owner or organization, name, branch and
visibility. **Link existing** lists available repositories or accepts an
owner and name. An existing branch must contain a compatible plant with
the same ID. Linking preserves the repository's visibility and the saved files.

Each command below previews an operation. Check the target, branch, commits
and paths. Repeat the same command with `--confirm "$REVIEW"` using the
returned `revision` for that operation. Choose either publish or link.

```sh
mythosctl vcs repositories --page 1
mythosctl vcs publish line team/line
mythosctl vcs link line team/line --branch main
```

A public repository exposes the full outgoing history, including deleted
files. For every public publish, push or pull request, type the exact
`owner/repository` in the drawer or pass `--confirm-public` on confirmation.

```sh
mythosctl vcs publish line team/line --visibility public
mythosctl vcs publish line team/line --visibility public --confirm "$REVIEW" --confirm-public team/line
```

If creation succeeds and the first push fails, check the binding. If linked,
review **Push** again after resolving access or branch restrictions. If GitHub
created the repository without returning a usable receipt, verify it on GitHub
and use **Link existing**.

## Synchronize and restore

| IDE action | CLI | Effect |
| --- | --- | --- |
| Fetch | `mythosctl vcs fetch line` | Refresh the upstream commit without applying it. |
| Compare upstream | `mythosctl vcs diff line --base HEAD --reference upstream` | Inspect the fetched change. Omit the base before the first local commit. |
| Push | `mythosctl vcs push line` | Review and send local commits without force. |
| Pull request | `mythosctl vcs request line --branch review/mixer --title "Review mixer"` | Publish a work branch and open a PR against the linked branch. |
| Pull as copy | `mythosctl vcs pull line --as incoming` | Fast-forward Git history and create an inactive copy under an unused ID. |
| Restore a copy | `mythosctl vcs restore line --reference "$COMMIT" --as check` | Create an inactive copy without moving local history. |
| Unlink | `mythosctl vcs unlink line` | Remove the binding and keep both repositories. |

Push, pull request, pull, restore and unlink require a second confirmation.
A pull requires clean saved files when a local commit exists. The original
files stay unchanged and can therefore differ from the new Git head. Inspect
**Changes** before making another commit. A restored copy starts with device
assignments cleared, automatic RUN disabled and no inherited GitHub binding.
Deployment and commissioning are separate operations.

For diverged histories, fetch and inspect the upstream revision, then restore
a copy if needed. Resolve conflicts outside MythOS. The IDE does not merge
branches or force push. Remote identity or visibility changes require a new
binding review. Publication accepts at most 500 new commits at once and
requires locally reviewed outgoing history. A failed PR creation may leave
the work branch on GitHub. Check for an existing PR before retrying.

The engineering host stores unencrypted Git objects under
`.mythos-system/vcs/<project>.git`. Protect the host and monitor disk space.
The plant size limits do not cap downloaded Git packs. Git history omits
files outside the allowlist and does not provide signed, encrypted disaster
recovery. Keep a separate [plant recovery policy](plant-recovery.md).

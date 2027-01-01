# Recover a saved plant

Use **Settings → Deployment Center → Recovery** as an administrator. The page works
on an empty engineering controller, without opening or activating a project.
`mythosctl recovery` uses the same API. Connect directly to the trusted host with
`--controller HOST:PORT`, its verified `MYTHOS_FINGERPRINT` and an administrator
`MYTHOS_TOKEN`. Keep the offline kit on separate, access-controlled media.

## Prepare before a failure

1. Save the plant and its device projects. Select the plant root in Recovery.
2. Open **Configure**. Generate and download a kit on the engineering controller,
   then select the saved file. The policy stores the public recipient. Keep each
   old kit while you still have archives created for it. Losing the matching kit
   makes those archives unusable.
3. Select a placement and choose whether single-device and whole-plant downloads
   must first obtain a complete backup. A failed required copy blocks that download.
   Each remote destination needs a pairing granting at least Engineer there.
4. Select **Back up now**. Check the receipt, select a peer under **Source** to
   check its inventory and **Export archive** to save an independent copy. Test **Verify and
   preview** on a separate trusted controller before relying on the backup.

| Placement | CLI mode | Required copies |
| --- | --- | --- |
| Local only | `local` | Source only |
| Local + one assigned remote node | `replicated` | Source and first successful distinct remote in node ID order |
| Local + all assigned remote nodes | `mirror` | Source and every distinct assigned remote, at least one |
| Local + selected paired nodes | `custom` | Source and each selected peer, at least one |

The policy is opt-in. The GUI preselects replication and the deployment guard.
The CLI defaults to replication and requires `--before-deploy` for the guard.
Use repeated `--peer NODE_ID` with `--mode custom`. A partial backup leaves any
successful copies in place. The CLI exits unsuccessfully and reports the local
archive ID. Repair the failed destination and retry.

```sh
mythosctl recovery key --out kit.json
mythosctl recovery configure Line --key kit.json --mode replicated --before-deploy
mythosctl recovery policy Line
mythosctl recovery backup Line
mythosctl recovery list
mythosctl recovery export "$ARCHIVE_ID" --out archive.json
```

## Recover after loss of the engineering workstation or one device

Connect to a trusted replacement. Pair it with a surviving node that holds
the archive. Select that source, then **Restore**. Alternatively choose
**Restore from file** with the encrypted export. Select the matching kit,
choose a new project ID and leave Device ID blank for the entire plant.
For a single device enter its original ID. The full preview lists original
device IDs and assignments. The connected destination receives the private
kit for decryption. The archive peer only sends ciphertext and inventory
metadata. Use loopback or authenticated HTTPS and protect the destination.

```sh
mythosctl recovery list --from "$PEER"
mythosctl recovery restore --from "$PEER" --id "$ARCHIVE_ID" --key kit.json --as Recovered
# Use the revision returned by the preceding preview.
mythosctl recovery restore --from "$PEER" --id "$ARCHIVE_ID" --key kit.json --as Recovered --confirm "$REVISION"

# Alternatively, extract one device from an exported file.
mythosctl recovery restore --file archive.json --key kit.json --as Spare --device mixer
mythosctl recovery restore --file archive.json --key kit.json --as Spare --device mixer --confirm "$DEVICE_REVISION"
```

**Verify and preview** checks the signed archive, kit, format, project layout,
descriptors, runtime configuration shape and destination availability without
writing projects. Review the new project IDs, original assignments, versions,
file counts and disabled RUN flags. **Restore inactive copy** rechecks the
archive and the reviewed selection. It leaves the active project alone, clears
plant assignments and sets configured runtime instances to STOP on load.
It never installs software, pairs nodes, activates a project or deploys it.
Rebuild and validate programs and libraries, check installed modules, I/O,
symbol permissions and hardware, assign replacement nodes, then compare and
commission separately. Opening a project can activate it. Configure a fresh
backup policy on the replacement.

## Storage and limits

- Each archive contains the saved root and its directly owned device projects.
  Program sources, drafts, library packages, data, HMI assets, I/O, symbols and
  runtime/task definitions travel as project files. Unsaved changes, hidden files,
  temporary files, locks, WALs and generated device routing tables are excluded.
  Node accounts, pairing secrets, platform signing keys, system alarms, historian
  and RETAIN values live outside project storage. Any secrets entered directly
  into a project file are part of its encrypted contents.
- Inventory exposes project ID, source node ID, time, host version, key identifier,
  size and archive ID. Trust the original signer only after kit verification.
  This version supports archive format 1 and a single plant level. It rejects
  unsupported formats, incomplete layouts, links and unsafe paths. No automatic
  schema migration or hardware compatibility check is performed.
- Up to 30 MiB saved data, 16,384 entries and 60 MiB encrypted JSON per archive.
  Up to 128 archives or 512 MiB per node. No automatic deletion. Export first,
  then **Remove archive** locally or run `mythosctl recovery remove "$ARCHIVE_ID" --yes`
  on the node storing the copy. **Configure → Disable backups** or `mythosctl recovery disable Line --yes`
  removes the policy and preserves existing archives.
- Staged directories are published children first. A failed move attempts rollback.
  A power loss across multiple directory moves can leave inactive projects to
  inspect. Replication protects saved engineering files. It does not provide live
  state failover or an external repository service.

In **Deployment Center → Recovery**, use **Configure** to set or disable the
backup policy. Search archives by project, archive ID, source or key ID.
**Restore** opens the selected archive. **Restore from file** opens a local
archive with a recovery kit. To compare source changes, use **Git / GitHub**.

## Git and GitHub recovery source

An administrator can use **Deployment Center → Recovery → Git / GitHub**
or `mythosctl recovery git`. Supply an absolute path on the connected host. The
host needs Git on its trusted PATH and a trusted, standalone SHA-1 checkout with
a normal `.git` directory and files-based refs. Keep the checkout and object
store under the operator's control and avoid concurrent local changes during review.
Linked worktrees, object alternates, Git LFS expansion and submodules are unsupported.

1. Choose the plant directory relative to the checkout, for example `plants/plant_a`.
   Each device project must be a sibling. Select HEAD, a literal branch, tag,
   remote-tracking ref or commit ID. Use a full commit ID for reproducible review.
2. **Inspect** checks the selected commit. The checkout branch is shown separately.
   **Show diff** compares that commit to its tracked working files. Untracked files
   are excluded. To compare commits, choose **Another commit**
   and enter the older ref. Changes
   in owned device projects appear alongside the root. Select a file to read its
   changes. Binary content is summarized.
3. Select **Restore a copy**, enter a new project ID and choose **Preview Git restore**.
   The drawer checks the destination and shows the projects and
   disabled RUN flags. Verify the producer and commit independently. The review
   digest binds the canonical repository path, node ID when available, plant path,
   ref, resolved commit, file contents and destination. **Restore inactive copy**
   rechecks them. Only committed data is restored. Assignments are cleared.
   Follow the commissioning steps above. A Git source has no recovery-kit signature.

```sh
mythosctl recovery git inspect --repo /engineering/line plants/plant_a --reference HEAD
mythosctl recovery git diff --repo /engineering/line plants/plant_a --base origin/main
mythosctl --json recovery git diff --repo /engineering/line plants/plant_a --include-xml
mythosctl recovery git fetch --repo /engineering/line main --remote origin
# REF is the fetched/<commit> reference returned by fetch, or a local ref.
mythosctl recovery git restore --repo /engineering/line plants/plant_a --reference "$REF" --as recovered
mythosctl recovery git restore --repo /engineering/line plants/plant_a --reference "$REF" --as recovered --confirm "$REVISION"
```

### GitHub access

Fetch reads one named remote from the checkout's local config with includes disabled.
Supported forms are `https://github.com/OWNER/REPO.git`, `git@github.com:OWNER/REPO.git`
and `ssh://git@github.com/OWNER/REPO.git`. Other hosts, embedded credentials, query
strings and URL rewrites are unsupported. The GUI uses origin. The CLI can select
a remote. Git runs in a private bare repository without checkout hooks, diff drivers
or credential helpers configured by the checkout. HTTPS can use a preconfigured
Git Credential Manager executable. SSH needs an agent and a known host key.
Credentials belong to the host account running MythOS. For interactive GitHub login,
publishing and pull requests, use [Project → Version Control](version-control.md).
The Recovery checkout uses its own host access. Never paste a token into a field.

Fetch caches a shallow copy under `.mythos-system/recovery/git` and returns
`fetched/<commit>` for that checkout. This leaves the original refs, index and
working files unchanged. The cache contains unencrypted Git objects. Protect this
directory like the original source and monitor available disk space. The archive
quota and restore size limit do not bound the remote pack or expire this cache.

### Diff and validation limits

The logic module can display PLCopen TC6 v2.01 Ladder, FBD and SFC changes
side by side. **Before** is the base commit and **After** the selected commit.
For a working comparison, **Before** is the selected commit and **After** the
tracked working files. Only the selected commit can be restored. **Diagram**
matches symbols by local ID within a single POU. It highlights additions,
removals, moves and modifications, including rewiring at the receiving symbol.
Changing IDs can look like removal and addition. The drawings have no live data.
Use **XML** for the exact text, including declarations and named action bodies.

The GUI requests complete validated revisions using `include_xml`. The CLI
option `--include-xml` returns them under `xml_sources` by path, with a null
side for a missing file. The two documents together are limited to 512 KiB per
pair and all pairs share a 1,500,000 byte budget. Missing modules, unsupported
diagrams, duplicate local IDs, more than 512 symbols per side, or unavailable
pairs fall back to text. These limits do not affect restoration.

The text diff shows escaped lines with additions and removals. It is capped
at 1,500,000 bytes and 10,000 lines. Large changes may be omitted with a warning.
The Git path checks UTF-8 XML syntax on both
sides of a comparison, rejects DTDs and unknown entities and limits nesting to
256 levels and input to 100,000 parser events per file. Predefined and numeric
references remain usable. There is no PLCopen schema check or verification of program behavior here. Rebuild and review before commissioning.

The selected plant shares one 30 MiB and 16,384 entry budget. Git commands have a
45-second deadline per operation and bounded output. At most two Git requests run
at once. Only the Git recovery route applies these Git-specific checks.

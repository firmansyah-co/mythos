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
   check its inventory and **Export** an independent copy. Test **Verify and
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
  then **Remove** locally or run `mythosctl recovery remove "$ARCHIVE_ID" --yes`
  on the node storing the copy. **Disable** or `mythosctl recovery disable Line --yes`
  removes the policy and preserves existing archives.
- Staged directories are published children first. A failed move attempts rollback.
  A power loss across multiple directory moves can leave inactive projects to
  inspect. Replication protects saved engineering files. It does not provide live
  state failover or an external repository service.

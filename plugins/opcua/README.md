# OPC UA server for a MythOS runtime

This experimental gateway runs separately on the host of **one** runtime. It serves selected
public tags from one active device project to one approved client certificate. It does not
install a service, pair nodes, forward another device's values or run inside the IDE.

## Commissioning

1. On the owner, open **Project → Global Tag Browser**. Choose a tag's OPC UA rule and save
   `R` (read), `W` (write) or `RW` (both). New projects expose nothing. In an engineering
   copy, deploy the device's project to its owner. Check the active project and effective
   exports with `mythosctl --controller "$owner" tags`.
2. Supply an OPC UA server certificate in DER with application URI `urn:mythos:opcua:gateway`
   and a corresponding private key in PEM. Include the host in the certificate. Protect the
   key and token with service-account permissions. Obtain the approved client's DER certificate
   out of band. The client must use it for its application and X.509 user identity.
3. Set `MYTHOS_FINGERPRINT` to the verified SHA-256 hex fingerprint of the owner's **HTTPS**
   certificate and `MYTHOS_TOKEN` to a dedicated viewer token. These are independent of the
   OPC UA certificates. Supply the owner's HTTPS port and the exact active project ID.
   From the repository root, with uv and Python 3.11 or newer, run

   ```sh
   uv run --script plugins/opcua/gateway.py --runtime-port "$https_port" --project "$project" --cert server.der --key server.pem --client-cert client.der
   ```

4. Connect to `opc.tcp://127.0.0.1:4840/mythos/` using Basic256Sha256, SignAndEncrypt and
   the trusted server certificate. Use `--bind` and `--port` only for an explicitly selected
   interface and port. Browse **Objects → MythOS** or resolve the namespace `urn:mythos:tags`
   and use the full local tag URI as the string NodeId. A namespace index can vary by server.
5. To enable commands, separately provision an operator token and start with `--allow-writes`.
   The credential has the controller privileges of its account. Keep it private to the gateway.
   Only Boolean and numeric values with the matching OPC UA type and a read/write owner are
   eligible. The owner rechecks the active project, current rule and command conditions for each
   request. A communication failure leaves the result uncertain. Check the device before retrying.

## Timing, quality and revocation

The gateway requests a snapshot after each 100 ms sleep. Request time and scheduling add
latency. The per-tag 100–60,000 ms interval limits publication of ordinary samples. It does
not change the PLC task, driver scan, command throughput or a client's requested subscription
interval. The first sample, a rule change, quality loss and recovery can update sooner.
This interface is unsuitable for hard real-time control.

Read-only is the startup default. With writes disabled, `RW` becomes `R` and `W` has no
access. Text is read-only. The gateway forwards only GOOD values of supported types.
A detected outage or project switch invalidates cached values. Removing a rule denies new
commands at the owner and invalidates the OPC UA value on the next snapshot. Existing NodeIds
can remain browsable without values until restart. Restart for a changed data type or client
certificate. Stop the gateway to terminate existing client sessions immediately.

## Integration test

After building the workbench, workspace binaries and the `runtime_program` example, run
`uv run --script plugins/opcua/test_gateway.py` from the repository root on Linux. The test
creates private temporary runtimes, certificates and a live Logic program. It exercises deployment,
pairing, link revocation, subscriptions, interval changes, command permissions and project changes.

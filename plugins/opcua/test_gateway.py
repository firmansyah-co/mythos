# /// script
# requires-python = ">=3.11"
# dependencies = ["asyncua==3.0.1"]
# ///
"""Linux integration proof using temporary controllers, real packages and an OPC UA client."""
import asyncio
import json
from pathlib import Path
import runpy
import secrets
import socket
import subprocess
import tempfile
from types import SimpleNamespace

from asyncua import Client, ua
from asyncua.crypto.cert_gen import setup_self_signed_certificate
from asyncua.crypto.security_policies import SecurityPolicyBasic256Sha256
from cryptography.x509.oid import ExtendedKeyUsageOID

import gateway

fixture = runpy.run_path("scripts/test-managed-deployment.py")
COUNT = "Line01.Counter.count"
SETPOINT = "Line01.Counter.setpoint"
PLANT = "plant_a"


def commission(work, cli, api):
    api("projects", dict(id=PLANT, name="Line 01", author="test", description=""))
    api(f"projects/{PLANT}/activate", method="POST")
    nodes = []
    for profile, device in (("logic-runtime", "this"), ("hmi-runtime", "panel")):
        archive, digest = fixture["package"](work, "1.0.0", profile)
        cli("install", "--profile", profile, "--source", str(work / "feed" / archive), "--sha256", digest)
        started = cli("start", profile)
        endpoint = started["runtime"]["endpoint"]
        child = fixture["local_api"](endpoint["http_port"])
        child("auth/setup", {"username": "fixture", "password": secrets.token_hex(14) + "Aa1!",
                             "setup_code": started["setup_code"]})
        code = child("pairing/code", {"role": "admin"})["code"]
        cli("pair", "--address", f"127.0.0.1:{endpoint['https_port']}",
            "--peer-fingerprint", endpoint["fingerprint"], code=code)
        api(f"projects/{PLANT}/plant/devices/{device}", dict(name=device, node=endpoint["id"]), "PUT")
        nodes.append((endpoint, child))

    source = work / "counter.st"
    source.write_text("PROGRAM Tick\nVAR_INPUT setpoint : DINT := 25; END_VAR\n"
                      "VAR_OUTPUT count : DINT; END_VAR\ncount := count + 1;\nEND_PROGRAM\n")
    program = json.loads(subprocess.check_output([fixture["BIN"] / "examples/runtime_program", source, "pc"]))
    program.update(version="test", interval_ms=50, inputs=[], outputs=[], published=[
        dict(variable="count", tag=COUNT, writable=False),
        dict(variable="setpoint", tag=SETPOINT, writable=True),
    ])
    api(f"projects/{PLANT}/runtimes", {"instances": [dict(id="tick", module="vm", run=True, program=program)]}, "PUT")
    cli("share-tag", PLANT, COUNT, "--access", "R", "--interval-ms", "200")
    cli("share-tag", PLANT, SETPOINT, "--access", "RW", "--interval-ms", "100")
    cli("share-tag", PLANT, COUNT, "--access", "R", "--interval-ms", "99", fails="HTTP 422")
    assert cli("tag-exports", PLANT)[COUNT]["interval_ms"] == 200
    assert len(cli("symbols", PLANT, "--search", COUNT)["symbols"]) == 1
    cli("configure-symbol", PLANT, COUNT, "--name", "Logic_Line1.Main.Count", "--scope", "public",
        "--consumer", nodes[1][0]["id"])
    assert cli("symbols", PLANT, "--search", "Logic_Line1")["symbols"][0]["id"] == COUNT
    cli("link-symbol", PLANT, COUNT, "--from", "this", "--to", "panel", "--name", "Line1.Count")
    receiver = next(d["project"] for d in api(f"projects/{PLANT}/plant")["devices"] if d["id"] == "panel")
    imported = cli("symbols", receiver)["symbols"]
    assert imported[0]["uri"] == "this:" + COUNT and imported[0]["name"] == "Line1.Count"
    cli("share-tag", PLANT, SETPOINT, "--access", "RW", "--interval-ms", "100", "--mode", "on_change")
    assert cli("tag-exports", PLANT)[SETPOINT]["mode"] == "on_change"
    print("PASS CLI owner names, stable keys, allowed peer, typed link and on-change rule")
    assert api(f"projects/{PLANT}/plant/download", {"confirm": True})["complete"]
    (ep, logic), (panel, hmi) = nodes
    args = ("connect-runtimes", PLANT, "--logic", ep["id"], "--hmi", panel["id"])
    cli(*args, fails="confirm")
    cli(*args[:-1], ep["id"], "--yes", fails="HTTP 409")
    assert not cli(*args, "--yes")["existing"]
    assert cli(*args, "--yes")["existing"]
    def remote_counter():
        return next((r for r in hmi("global-tags")["tags"] if r["uri"] == "this:" + COUNT), None)

    row = fixture["wait_for"](remote_counter)
    assert row["access_mode"] == "READ_ONLY" and row["export"] is None
    assert row["sample"]["value"] > 0
    assert cli("tags")["project_id"] == PLANT
    print("PASS managed Logic and HMI, deploy, approved viewer pairing, idempotence and remote tags")
    policy = f"projects/{PLANT}/symbols"
    change = dict(operation="configure", uri=COUNT, name="Logic_Line1.Main.Count", scope="public")
    logic(policy, dict(change, consumers=["other"]), "PUT")
    fixture["wait_for"](lambda: remote_counter() is None)
    logic(policy, dict(change, consumers=[panel["id"]]), "PUT")
    fixture["wait_for"](remote_counter)
    print("PASS a consumer change revokes and restores live subscription access")
    assert logic("pairings/" + panel["id"], method="DELETE")["removed"] == panel["id"]

    def revoked():
        row = remote_counter()
        return row is None or (row["sample"]["value"] is None and row["sample"]["quality_name"] != "GOOD")

    fixture["wait_for"](revoked)
    print("PASS revoking the pairing ends live data on the existing link")
    return ep, logic


async def verify(work, ep, logic, cli):
    token = logic("auth/me/tokens", {"name": "gateway"})["secret"]
    runtime = gateway.Runtime(ep["https_port"], PLANT, ep["fingerprint"], token)
    args = SimpleNamespace(bind="127.0.0.1", port=fixture["port"](), cert=work / "server.der",
                           key=work / "server.pem", client_cert=work / "client.der", allow_writes=False)
    key = work / "client.pem"
    app = "urn:mythos:opcua:test"
    other_cert, other_key = work / "other.der", work / "other.pem"
    for private, cert, uri, use in (
        (args.key, args.cert, gateway.APP_URI, ExtendedKeyUsageOID.SERVER_AUTH),
        (key, args.client_cert, app, ExtendedKeyUsageOID.CLIENT_AUTH),
        (other_key, other_cert, app, ExtendedKeyUsageOID.CLIENT_AUTH),
    ):
        await setup_self_signed_certificate(private, cert, uri, socket.gethostname(), [use], {})
    task = asyncio.create_task(gateway.serve(args, runtime))
    try:
        client = Client(f"opc.tcp://127.0.0.1:{args.port}/mythos/")
        client.application_uri = app
        await client.set_security(SecurityPolicyBasic256Sha256, args.client_cert, key, server_certificate=args.cert)
        await client.load_client_certificate(args.client_cert)
        await client.load_private_key(key)
        for _ in range(150):
            if task.done():
                await task
            try:
                await client.connect()
                break
            except ConnectionRefusedError:
                await asyncio.sleep(.1)
        else:
            raise TimeoutError("gateway not ready")
        try:
            other = Client(f"opc.tcp://127.0.0.1:{args.port}/mythos/")
            other.application_uri = app
            await other.set_security(SecurityPolicyBasic256Sha256, other_cert, other_key, server_certificate=args.cert)
            await other.load_client_certificate(other_cert)
            await other.load_private_key(other_key)
            await rejected(other.connect())
            print("PASS unapproved application certificate rejected")
            ns = await client.get_namespace_index(gateway.NAMESPACE)
            count = client.get_node(ua.NodeId(COUNT, ns))
            target = client.get_node(ua.NodeId(SETPOINT, ns))
            samples = asyncio.Queue()

            class Handler:
                def datachange_notification(self, node, value, data):
                    samples.put_nowait(value)

            sub = await client.create_subscription(100, Handler())
            try:
                await sub.subscribe_data_change(count)
                first = await asyncio.wait_for(samples.get(), 5)
                later = await asyncio.wait_for(samples.get(), 5)
                assert later > first
                await rejected(sub.subscribe_data_change(client.get_node(ua.NodeId("Absent.Tag.name", ns))))
            finally:
                await sub.delete()
            print("PASS OPC UA monitored item delivers changing Logic values")
            assert await target.read_value() == 25
            await rejected(count.write_value(99, ua.VariantType.Int32))
            await rejected(target.write_value(48, ua.VariantType.Int32))
            print("PASS gateway defaults to read only even for RW tags")
            args.allow_writes = True
            await asyncio.sleep(.5)
            await target.write_value(48, ua.VariantType.Int32)
            await asyncio.sleep(.5)
            assert await target.read_value() == 48
            print("PASS X509 OPC UA, typed live counter, read-only denial and confirmed setpoint write")
            logic("runtimes/tick/force", {"variable": "setpoint", "value": 71})
            await asyncio.sleep(.5)
            await rejected(target.write_value(53, ua.VariantType.Int32))
            assert await target.read_value() == 71
            logic("runtimes/tick/release", {"variable": "setpoint"})
            print("PASS forced setpoint cannot be overridden through OPC UA")
            path = f"projects/{PLANT}/tag-exports"
            logic(path, dict(uri=COUNT, access="R", interval_ms=100, mode="on_demand"), "PUT")
            await asyncio.sleep(.5)
            initial = await count.read_value()
            await asyncio.sleep(.4)
            assert await count.read_value() > initial
            print("PASS on-demand reads follow the current owner sample")
            logic(path, dict(uri=COUNT, access="R", interval_ms=60000), "PUT")
            await asyncio.sleep(.5)
            frozen = await count.read_value()
            await asyncio.sleep(.5)
            assert await count.read_value() == frozen
            logic(path, dict(uri=COUNT, access="R", interval_ms=100), "PUT")
            await asyncio.sleep(.5)
            assert await count.read_value() > frozen
            print("PASS per-tag throttling and shortening the interval during operation")
            logic(path, dict(uri=SETPOINT, access="W", interval_ms=200), "PUT")
            await asyncio.sleep(.4)
            await rejected(target.read_value())
            sub = await client.create_subscription(100, Handler())
            try:
                await rejected(sub.subscribe_data_change(target))
            finally:
                await sub.delete()
            await target.write_value(50, ua.VariantType.Int32)
            logic(path, dict(uri=SETPOINT, access="off"), "PUT")
            await rejected(target.write_value(51, ua.VariantType.Int32))
            await asyncio.sleep(.4)
            await rejected(target.read_value())
            print("PASS write-only, revoked writes and revoked reads")
            logic("projects", dict(id="another", name="Another", author="test", description=""))
            logic("projects/another/activate", method="POST")
            await asyncio.sleep(.5)
            bad = await count.read_data_value(raise_on_bad_status=False)
            assert bad.StatusCode.is_bad() and (bad.Value is None or bad.Value.Value is None)
            print("PASS changing active project invalidates previously exported samples")
            logic(f"projects/{PLANT}/activate", method="POST")
            logic(path, dict(uri=SETPOINT, access="RW", interval_ms=100), "PUT")
            for _ in range(50):
                await asyncio.sleep(.1)
                if (await target.read_data_value(raise_on_bad_status=False)).StatusCode.is_good():
                    break
            else:
                raise TimeoutError("commissioned project did not recover")
            await asyncio.to_thread(cli, "stop", "logic-runtime")
            await asyncio.sleep(1)
            for node in (target, count):
                bad = await node.read_data_value(raise_on_bad_status=False)
                assert bad.StatusCode.is_bad() and (bad.Value is None or bad.Value.Value is None)
            await rejected(target.write_value(54, ua.VariantType.Int32))
            print("PASS recovering the project then stopping Logic invalidates values and blocks commands")
        finally:
            await client.disconnect()
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


async def rejected(operation):
    try:
        await operation
    except ua.UaStatusCodeError:
        return
    raise AssertionError("an unauthorized OPC UA operation succeeded")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        fixture["prepare"](root)
        with fixture["controller"](root, "edge") as (cli, _, _, _, api):
            ep, logic = commission(root, cli, api)
            asyncio.run(verify(root, ep, logic, cli))

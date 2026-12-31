# /// script
# requires-python = ">=3.11"
# dependencies = ["asyncua==3.0.1"]
# ///
"""Opt-in OPC UA server for one MythOS runtime and one trusted client certificate."""

import argparse
import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
import hashlib
import http.client
import json
import logging
import os
from pathlib import Path
import ssl
import time
from urllib.parse import quote

from asyncua import Server, ua
from asyncua.common.utils import ServiceError
from asyncua.crypto.permission_rules import User, UserRole
from asyncua.server.address_space import AttributeService
from asyncua.server.user_managers import CertificateUserManager
from cryptography import x509
from cryptography.hazmat.primitives import serialization

NAMESPACE = "urn:mythos:tags"
APP_URI = "urn:mythos:opcua:gateway"
TYPES = {
    "BOOL": ua.VariantType.Boolean,
    "BYTE": ua.VariantType.Byte,
    "INT": ua.VariantType.Int16,
    "DINT": ua.VariantType.Int32,
    "LINT": ua.VariantType.Int64,
    "UINT": ua.VariantType.UInt16,
    "UDINT": ua.VariantType.UInt32,
    "ULINT": ua.VariantType.UInt64,
    "REAL": ua.VariantType.Float,
    "LREAL": ua.VariantType.Double,
    "TEXT": ua.VariantType.String,
}


class Runtime:
    """The controller is local. Verify the configured pin before sending any token."""

    def __init__(self, port, project, pin, token):
        self.port = port
        self.project = project
        self.token = token
        self.pin = bytes.fromhex(pin)
        if len(self.pin) != 32 or not token or not project:
            raise ValueError("Set MYTHOS_FINGERPRINT, MYTHOS_TOKEN and --project")
        cert = ssl.get_server_certificate(("127.0.0.1", port), timeout=3)
        self.check_pin(ssl.PEM_cert_to_DER_cert(cert))
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        self.context.check_hostname = False  # Identity is the commissioned certificate.
        self.context.load_verify_locations(cadata=cert)

    def check_pin(self, cert):
        if hashlib.sha256(cert).digest() != self.pin:
            raise ssl.SSLError("Runtime certificate mismatch")

    def request(self, path, body=None):
        conn = http.client.HTTPSConnection("127.0.0.1", self.port, timeout=2, context=self.context)
        try:
            conn.connect()
            self.check_pin(conn.sock.getpeercert(binary_form=True))
            headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"}
            data = None if body is None else json.dumps(body, allow_nan=False)
            conn.request("GET" if data is None else "PUT", "/api/v1/" + path, data, headers)
            reply = conn.getresponse()
            return reply.status, json.load(reply)
        finally:
            conn.close()

    def snapshot(self):
        status, data = self.request("global-tags")
        if status != 200 or data.get("project_id") != self.project:
            raise RuntimeError("Global tags unavailable or the commissioned project is inactive")
        return data["tags"]

    def write(self, uri, value):
        status, reply = self.request("tags/" + quote(uri, safe="") + "/value",
                                     {"value": value, "opcua_project": self.project})
        if status == 200 and reply.get("written") is True and reply.get("uri") == uri:
            return ua.StatusCodes.Good
        if status in (401, 403):
            return ua.StatusCodes.BadUserAccessDenied
        if reply.get("written") is False:
            return ua.StatusCodes.BadNotWritable
        return ua.StatusCodes.BadCommunicationError


@dataclass
class Entry:
    node: object
    kind: ua.VariantType
    access: str = ""
    interval_ms: int = 0
    due: float = 0
    valid: bool = False
    mode: str = "cyclic"
    last: ua.DataValue | None = None
    latest: ua.DataValue | None = None


class Commands(AttributeService):
    """A client cannot update the OPC UA cache. Confirm writes at the owner."""

    def __init__(self, server, runtime, entries):
        super().__init__(server.iserver.aspace)
        self.runtime = runtime
        self.entries = entries

    def read(self, params, user=User(role=UserRole.Admin)):
        # On-demand nodes keep their subscription cache empty. Only an authorized
        # Read request can pull the latest GOOD sample from the local snapshot.
        result = super().read(params, user)
        now = time.monotonic()
        for i, item in enumerate(params.NodesToRead):
            entry = self.entries.get(item.NodeId)
            if (not entry or entry.mode != "on_demand" or not entry.valid or entry.latest is None
                    or "R" not in entry.access or item.AttributeId != ua.AttributeIds.Value
                    or self.read_denial(item, user) is not None):
                continue
            if entry.last is None or now >= entry.due:
                entry.last = entry.latest
                entry.due = now + entry.interval_ms / 1000
            result[i] = entry.last
        return result

    async def write(self, params, user=None):
        if user is None or user.role == UserRole.Admin:  # internal server updates
            return await super().write(params, User(role=UserRole.Admin))
        results = []
        for item in params.NodesToWrite:
            entry = self.entries.get(item.NodeId)
            value = item.Value.Value
            if (not entry or "W" not in entry.access or not entry.valid
                    or item.AttributeId != ua.AttributeIds.Value or item.IndexRange):
                code = ua.StatusCodes.BadNotWritable
            elif (not value or value.is_array or value.VariantType != entry.kind
                  or item.Value.StatusCode is None or not item.Value.StatusCode.is_good()):
                code = ua.StatusCodes.BadTypeMismatch
            else:
                try:
                    code = await asyncio.to_thread(self.runtime.write, item.NodeId.Identifier, value.Value)
                except (OSError, ValueError, http.client.HTTPException):
                    # The owner may already have acted. Never automatically retry a command.
                    code = ua.StatusCodes.BadCommunicationError
            results.append(ua.StatusCode(code))
        return results


async def permissions(entry, access):
    if access == entry.access:
        return
    entry.access = access
    entry.due = 0
    mask = (1 if "R" in access else 0) | (2 if "W" in access else 0)
    for attr in (ua.AttributeIds.AccessLevel, ua.AttributeIds.UserAccessLevel):
        await entry.node.write_attribute(attr, ua.DataValue(ua.Variant(mask, ua.VariantType.Byte)))


async def unavailable(entry, code):
    if entry.valid or entry.due == 0:
        await entry.node.write_data_value(ua.DataValue(StatusCode=ua.StatusCode(code)))
    entry.valid = False
    entry.latest = entry.last = None


async def publish(folder, ns, entries, rows, writes):
    now = time.monotonic()
    seen = set()
    for row in rows:
        uri = row["uri"]
        rule = row.get("export")
        sample = row.get("sample") or {}
        kind = TYPES.get(sample.get("type"))
        if not rule or not kind or ":" in uri or "." not in uri or uri.partition(".")[0].lower() in {"internal", "external", "kernel"}:
            continue
        access = rule["access"]
        if not writes or kind == ua.VariantType.String or row["access_mode"] != "READ_WRITE":
            access = access.replace("W", "")
        if not access:
            continue
        key = ua.NodeId(uri, ns)
        if key not in entries:
            node = await folder.add_variable_with_id(
                key, ua.QualifiedName(uri, ns), ua.Variant(), ua.NodeId(kind.value, 0))
            entries[key] = Entry(node, kind)
        entry = entries[key]
        if entry.kind != kind:
            continue  # Fail closed until a restart recreates this NodeId with its new type.
        seen.add(key)
        await permissions(entry, access)
        mode = rule.get("mode", "cyclic")
        if entry.interval_ms != rule["interval_ms"] or entry.mode != mode:
            entry.interval_ms = rule["interval_ms"]
            entry.mode = mode
            entry.due = 0
            entry.last = entry.latest = None
            if mode == "on_demand":
                await unavailable(entry, ua.StatusCodes.BadNoData)
        if sample.get("quality_name") != "GOOD" or sample.get("value") is None:
            await unavailable(entry, ua.StatusCodes.BadNoData)
            continue
        if "R" not in access:
            if entry.due == 0:
                await unavailable(entry, ua.StatusCodes.BadNotReadable)
        elif entry.mode == "on_demand" or not entry.valid or now >= entry.due:
            timestamp = sample.get("timestamp_ns")
            source = datetime.fromtimestamp(timestamp / 1e9, UTC) if timestamp else None
            value = ua.DataValue(ua.Variant(sample["value"], kind), SourceTimestamp=source)
            if entry.mode == "on_demand":
                entry.latest = value
            elif entry.mode != "on_change" or entry.last is None or entry.last.Value != value.Value:
                await entry.node.write_data_value(value)
                entry.last = value
        entry.valid = True
        if entry.mode != "on_demand" and now >= entry.due:
            entry.due = now + entry.interval_ms / 1000
    for key, entry in entries.items():
        if key not in seen:
            await permissions(entry, "")
            await unavailable(entry, ua.StatusCodes.BadOutOfService)


async def serve(args, runtime):
    users = CertificateUserManager()
    await users.add_user(args.client_cert, "commissioned-client")
    server = Server(user_manager=users)
    await server.init()
    await server.set_application_uri(APP_URI)
    server.set_endpoint(f"opc.tcp://{args.bind}:{args.port}/mythos/")
    await server.load_certificate(args.cert)
    await server.load_private_key(args.key)
    server.set_security_policy([ua.SecurityPolicyType.Basic256Sha256_SignAndEncrypt])
    server.set_identity_tokens([ua.X509IdentityToken])
    trusted = x509.load_der_x509_certificate(args.client_cert.read_bytes())

    async def validate(cert, _application):
        if (cert.public_bytes(serialization.Encoding.DER) != trusted.public_bytes(serialization.Encoding.DER)
                or not trusted.not_valid_before_utc <= datetime.now(UTC) <= trusted.not_valid_after_utc):
            raise ServiceError(ua.StatusCodes.BadCertificateUntrusted)

    server.set_certificate_validator(validate)
    ns = await server.register_namespace(NAMESPACE)
    folder = await server.nodes.objects.add_folder(ns, "MythOS")
    entries = {}
    server.iserver.attribute_service = Commands(server, runtime, entries)
    await publish(folder, ns, entries, await asyncio.to_thread(runtime.snapshot), args.allow_writes)
    async with server:
        print(f"OPC UA ready for {runtime.project} on {args.bind}:{args.port}", flush=True)
        failed = False
        while True:
            await asyncio.sleep(0.1)
            try:
                rows = await asyncio.to_thread(runtime.snapshot)
            except (OSError, ValueError, RuntimeError, http.client.HTTPException):
                if not failed:
                    logging.warning("Runtime unavailable. Invalidating all OPC UA values.")
                failed = True
                for entry in entries.values():
                    await unavailable(entry, ua.StatusCodes.BadCommunicationError)
                continue
            failed = False
            await publish(folder, ns, entries, rows, args.allow_writes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--runtime-port", type=int, required=True)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4840)
    parser.add_argument("--cert", type=Path, required=True, help="Server application certificate (DER)")
    parser.add_argument("--key", type=Path, required=True, help="Server key (PEM)")
    parser.add_argument("--client-cert", type=Path, required=True, help="Approved client certificate (DER)")
    parser.add_argument("--allow-writes", action="store_true")
    args = parser.parse_args()
    runtime = Runtime(args.runtime_port, args.project, os.environ["MYTHOS_FINGERPRINT"], os.environ["MYTHOS_TOKEN"])
    asyncio.run(serve(args, runtime))


if __name__ == "__main__":
    main()

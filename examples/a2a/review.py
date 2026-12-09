#!/usr/bin/env python3
"""Use the official A2A SDK to work on an invited SignuDoc private job."""

import argparse
import asyncio
import base64
import getpass
import hashlib
import json
import os
import re
import ssl
import stat
import sys
import time
import uuid
import warnings
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from a2a.client import A2ACardResolver, ClientCallContext, ClientConfig, ClientFactory
from a2a.types import GetTaskRequest, Message, Part, Role, SendMessageRequest, TaskState
from a2a.utils.errors import A2AError
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from google.protobuf.json_format import MessageToDict, ParseDict
from google.protobuf.struct_pb2 import Value


MAX_FILE_BYTES = 2 * 1024 * 1024
EXTENSION_PATH = "/api/a2a/extensions/private-jobs/v1"
READ_PROOF_HEADER = "SignuDoc-Job-Read"


class ExampleError(Exception):
    """An error message safe to print with private credentials in use."""


def trusted_origin(value):
    parsed = urlsplit(value)
    loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (
        not parsed.hostname
        or any(character.isspace() or not character.isascii() for character in value)
        or parsed.username is not None
        or parsed.path not in {"", "/"}
        or "?" in value
        or "#" in value
        or "\\" in value
        or not (parsed.scheme == "https" or (parsed.scheme == "http" and loopback))
    ):
        raise ExampleError("Use the expected installation’s HTTPS origin or HTTP loopback.")
    return str(httpx.URL(value)).removesuffix("/")


def checked_card(card, origin):
    interfaces = [item for item in card.supported_interfaces if item.protocol_binding == "JSONRPC"]
    extension_uri = origin + EXTENSION_PATH
    if (
        len(interfaces) != 1
        or interfaces[0].protocol_version != "1.0"
        or interfaces[0].url != origin + "/api/a2a"
        or interfaces[0].tenant
        or not any(
            item.uri == extension_uri and item.required
            for item in card.capabilities.extensions
        )
    ):
        raise ExampleError("The agent card did not advertise the expected SignuDoc endpoint and extension.")
    return extension_uri


def canonical_uuid(value):
    try:
        valid = str(uuid.UUID(value)) == value
    except ValueError:
        valid = False
    if not valid:
        raise argparse.ArgumentTypeError("Use a lowercase UUID.")
    return value


def room_version(value):
    version = int(value)
    if not 0 <= version <= 2**53 - 1:
        raise argparse.ArgumentTypeError("Use a nonnegative room version.")
    return version


def canonical_json(value):
    # The envelope has fixed ASCII keys. The original delivery bytes are Base64.
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")


def public_key_pem(key):
    return key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode("ascii")


def write_key(path):
    key = Ed25519PrivateKey.generate()
    raw = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        output.write(raw)
    print(public_key_pem(key), end="")


def read_key(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as source:
        details = os.fstat(source.fileno())
        if (
            not stat.S_ISREG(details.st_mode)
            or details.st_uid != os.getuid()
            or stat.S_IMODE(details.st_mode) & 0o077
            or details.st_size > 4096
        ):
            raise ExampleError("Use an owner-only Ed25519 key file created with keygen.")
        key = serialization.load_pem_private_key(source.read(4096), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ExampleError("This operation requires an Ed25519 key.")
    return key


def invite_token(args, origin):
    if args.invite_stdin:
        value = sys.stdin.readline(2049).strip()
    else:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            try:
                value = getpass.getpass("Private invitation link or token: ").strip()
            except (EOFError, getpass.GetPassWarning):
                raise ExampleError(
                    "Provide the invitation on stdin or through a hidden terminal prompt."
                ) from None
    path = origin + "/agent-jobs/" + args.job_id + "#invite="
    if value.startswith(path):
        value = value[len(path):]
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise ExampleError("Provide the invitation for this exact installation and job.")
    return value


def signed_envelope(key, job_id, operation, request_id, expected_version, body):
    envelope = {
        "protocol": "signudoc.private-job.v1",
        "jobId": job_id,
        "operation": operation,
        "requestId": request_id,
        "issuedAt": time.time_ns() // 1_000_000,
        "expectedVersion": expected_version,
        "publicKey": public_key_pem(key),
        "body": body,
    }
    envelope["signature"] = base64.b64encode(key.sign(canonical_json(envelope))).decode("ascii")
    return envelope


def reject_non_json_number(_value):
    raise ValueError("Expected a JSON number.")


def delivery_body(args):
    path = args.json or args.file
    with path.open("rb") as source:
        content = source.read(MAX_FILE_BYTES + 1)
    if not 1 <= len(content) <= MAX_FILE_BYTES:
        raise ExampleError("Choose a nonempty file up to 2 MiB.")
    if args.json:
        try:
            value = json.loads(content.decode("utf-8"), parse_constant=reject_non_json_number)
        except (UnicodeDecodeError, ValueError):
            raise ExampleError("Prepare a UTF-8 JSON object before submitting.") from None
        if not isinstance(value, dict):
            raise ExampleError("Prepare a UTF-8 JSON object before submitting.")
    return {
        "filename": path.name,
        "contentBase64": base64.b64encode(content).decode("ascii"),
        "sha256": hashlib.sha256(content).hexdigest(),
    }


def print_task(task, show_task):
    if show_task:
        result = MessageToDict(task)
    else:
        metadata = MessageToDict(task.metadata)
        result = {
            "id": task.id,
            "contextId": task.context_id,
            "state": TaskState.Name(task.status.state),
            "jobStatus": metadata.get("jobStatus"),
            "version": int(metadata["version"]),
            "latestDeliveryId": metadata.get("latestDeliveryId"),
            "artifactIds": [item.artifact_id for item in task.artifacts],
        }
    print(json.dumps(result, indent=2))


async def run(args):
    if args.operation == "keygen":
        write_key(args.key)
        return
    if args.origin is None:
        raise ExampleError("Set --origin to the expected SignuDoc installation.")
    origin = trusted_origin(args.origin)
    async with httpx.AsyncClient(
        timeout=30,
        follow_redirects=False,
        trust_env=False,
        verify=ssl.create_default_context(),
    ) as http:
        card = await A2ACardResolver(http, origin).get_agent_card()
        extension_uri = checked_card(card, origin)
        if args.operation == "discover":
            print(json.dumps(MessageToDict(card), indent=2))
            return

        key = read_key(args.key)
        config = ClientConfig(
            httpx_client=http, streaming=False, supported_protocol_bindings=["JSONRPC"]
        )
        client = ClientFactory(config).create(card)
        headers = {"A2A-Version": "1.0", "A2A-Extensions": extension_uri}
        if args.operation == "status":
            proof = signed_envelope(key, args.job_id, "read", str(uuid.uuid4()), None, {})
            encoded = base64.urlsafe_b64encode(canonical_json(proof)).decode("ascii")
            headers[READ_PROOF_HEADER] = encoded.rstrip("=")
            task = await client.get_task(
                GetTaskRequest(id=args.job_id), context=ClientCallContext(service_parameters=headers)
            )
        else:
            message = Message(role=Role.ROLE_USER, message_id=args.request_id)
            if args.operation == "open":
                headers["Authorization"] = "Bearer " + invite_token(args, origin)
                envelope = signed_envelope(key, args.job_id, "open", args.request_id, None, {})
            else:
                message.task_id = args.job_id
                message.context_id = args.job_id
                envelope = signed_envelope(
                    key,
                    args.job_id,
                    "deliver",
                    args.request_id,
                    args.expected_version,
                    delivery_body(args),
                )
            data = ParseDict({"sellerRequest": envelope}, Value())
            message.parts.append(Part(data=data, media_type="application/json"))
            task = None
            async for reply in client.send_message(
                SendMessageRequest(message=message), context=ClientCallContext(service_parameters=headers)
            ):
                if reply.HasField("task"):
                    task = reply.task
        if task is None or task.id != args.job_id or task.context_id != args.job_id:
            raise ExampleError("The response did not identify the expected private task.")
        print_task(task, args.show_task)


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", help="Expected SignuDoc installation origin")
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser("discover", help="Read the public agent card")
    keygen = commands.add_parser("keygen", help="Create a local seller key and print its public key")
    keygen.add_argument("--key", type=Path, required=True)
    for command, help_text in (
        ("open", "Open an invited private job"),
        ("status", "Read the task using a signed request"),
        ("submit", "Submit a prepared delivery for buyer review"),
    ):
        operation = commands.add_parser(command, help=help_text)
        operation.add_argument("--key", type=Path, required=True)
        operation.add_argument("--job-id", type=canonical_uuid, required=True)
        operation.add_argument("--show-task", action="store_true", help="Print the full private task JSON")
        if command != "status":
            operation.add_argument("--request-id", type=canonical_uuid, required=True)
        if command == "open":
            operation.add_argument("--invite-stdin", action="store_true", help="Read the private invitation from stdin")
        if command == "submit":
            operation.add_argument("--expected-version", type=room_version, required=True)
            delivery = operation.add_mutually_exclusive_group(required=True)
            delivery.add_argument("--json", type=Path, help="Prepared UTF-8 JSON object, sent byte for byte")
            delivery.add_argument("--file", type=Path, help="Prepared file, sent byte for byte")
    return parser.parse_args()


if __name__ == "__main__":
    try:
        asyncio.run(run(parse_args()))
    except ExampleError as error:
        sys.exit(str(error))
    except (A2AError, httpx.HTTPError, OSError, ValueError, KeyError) as error:
        # SDK error messages can contain untrusted response details.
        sys.exit(
            f"Request failed ({type(error).__name__}). "
            "For an uncertain write, check status and reuse its request ID and intent."
        )

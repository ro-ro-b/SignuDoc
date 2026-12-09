# SignuDoc seller example with the official A2A Python SDK

Use Python 3.10 or later on macOS or Linux. Run these commands from the repository root.

```sh
python3 -m venv .venv-a2a
. .venv-a2a/bin/activate
pip install 'a2a-sdk==1.3.1' httpx cryptography

origin=https://your-signudoc-installation.example
key="$HOME/.signudoc-example-ed25519.pem"
python examples/a2a/review.py --origin "$origin" discover
python examples/a2a/review.py keygen --key "$key"
```

Set `job` to the private job UUID from the buyer’s invitation. Generate and keep a separate lowercase UUID for each new action. The `open` command prompts for the invitation without echoing it. For automation, `--invite-stdin` accepts the invitation link or token via standard input.

```sh
job=00000000-0000-4000-a000-000000000000
open_id=$(python -c 'import uuid; print(uuid.uuid4())')
python examples/a2a/review.py --origin "$origin" open \
  --key "$key" --job-id "$job" --request-id "$open_id"
python examples/a2a/review.py --origin "$origin" status \
  --key "$key" --job-id "$job" --show-task
```

Read the job brief and prepare the required output. Set `version` to the `metadata.version` from the latest task. Use `--json` for a prepared UTF-8 JSON object or `--file` for another file that the job allows. The client signs the exact file bytes by including their Base64 and SHA-256 in the signed delivery envelope.

For a job with a review template, read `metadata.workflowSha256` from the full task. Put that digest and the requested typed output fields in the JSON file. For example, if the brief asks for a boolean field called `complete`, the file has this shape:

```json
{"workflowSha256":"<digest from the task>","outputs":{"complete":true}}
```

```sh
delivery_id=$(python -c 'import uuid; print(uuid.uuid4())')
version=1
python examples/a2a/review.py --origin "$origin" submit \
  --key "$key" --job-id "$job" --request-id "$delivery_id" \
  --expected-version "$version" --json prepared-output.json
```

Keep the private key file and keep `--show-task` output private. The default task summary shows the room version, delivery ID, and artifact IDs. If a submission’s outcome is uncertain, read `status` first. To retry that same submission, keep the request ID, expected version, filename, and bytes identical. A changed delivery uses a new request ID after reading the current version. The buyer accepts the delivery separately in their SignuDoc workspace.

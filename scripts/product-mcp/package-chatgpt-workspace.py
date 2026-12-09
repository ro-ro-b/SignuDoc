"""Build the private ChatGPT workspace plugin from committed package assets."""

import argparse
import io
import json
from pathlib import Path
import re
import subprocess
import zipfile


PRODUCTS = ("issuance", "agreements", "agents")
REPOSITORY = Path(__file__).resolve().parents[2]


def registered_app_id(value):
    app_id = value.removeprefix("plugin_")
    if not re.fullmatch(r"asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*", app_id):
        raise argparse.ArgumentTypeError("expected a ChatGPT SDK app ID")
    return app_id


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for product in PRODUCTS:
        parser.add_argument(
            f"--{product}", required=True, type=registered_app_id, metavar="APP_ID"
        )
    parser.add_argument("--output", required=True, type=Path, metavar="ZIP")
    args = parser.parse_args()
    app_ids = [getattr(args, product) for product in PRODUCTS]
    if len(set(app_ids)) != len(PRODUCTS):
        parser.error("provide a different registered app ID for each product")

    committed = subprocess.check_output(
        ["git", "archive", "--format=zip", "HEAD:plugins/signudoc-sandbox"],
        cwd=REPOSITORY,
    )
    app_manifest = {
        "apps": {
            f"signudoc-{product}": {"id": app_id, "required": True}
            for product, app_id in zip(PRODUCTS, app_ids)
        }
    }

    with zipfile.ZipFile(io.BytesIO(committed)) as source:
        manifest = json.loads(source.read("plugin.json"))
        manifest["extensions"]["com.openai"]["apps"] = "./.app.json"
        try:
            with zipfile.ZipFile(args.output, "x", zipfile.ZIP_DEFLATED) as target:
                target.writestr("plugin.json", json.dumps(manifest, indent=2) + "\n")
                target.writestr(".app.json", json.dumps(app_manifest, indent=2) + "\n")
                # Bundled MCP declarations can make a workspace plugin desktop-only.
                for name in source.namelist():
                    if not name.endswith("/") and (
                        name == "LICENSE" or name.startswith(("assets/", "skills/"))
                    ):
                        target.writestr(name, source.read(name))
        except FileExistsError:
            parser.exit(1, "An archive already exists at the output path.\n")

    print(args.output)


if __name__ == "__main__":
    main()

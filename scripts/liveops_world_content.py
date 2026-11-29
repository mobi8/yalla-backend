"""Read-only Addressables inventory and opening verification for DEV LiveOps."""
import argparse
import json
from pathlib import Path
import re
import tempfile

from publish_myshelter_content import BUCKET, REGION, ContentStore
from verify_myshelter_activation import DEV_CONTENT, MANIFEST, https_sha256, require, verify_world_opening


def load_releases(registry):
    if not registry:
        return []
    registry = Path(registry).resolve()
    return [(entry, json.loads((registry.parent / entry["proof"]).read_text()))
            for entry in json.loads(registry.read_text())["targets"]]


def status(prefix, version, ids):
    store = ContentStore(BUCKET, prefix, "yalla-dev", REGION)
    with tempfile.TemporaryDirectory(prefix="liveops-worlds-") as directory:
        temp = Path(directory)
        stem = f"catalog_{version}"
        marker = temp / f"{stem}.hash"
        if not store.read_optional(marker.name, marker):
            return set()
        catalog = temp / f"{stem}.bin"
        if not store.read_optional(catalog.name, catalog):
            catalog = temp / f"{stem}.json"
            store.read(catalog.name, catalog)
        store.verify_https(marker)
        store.verify_https(catalog)
        found = store.catalog_bundles(catalog.read_bytes(), ids)
        listing = json.loads(store.aws("s3api", "list-objects-v2", "--bucket", BUCKET,
                                       "--prefix", prefix + "/", "--output", "json"))
        files = {row["Key"].removeprefix(prefix + "/") for row in listing.get("Contents", []) if row["Size"] > 0}
        check = temp / "marker-check"
        store.read(marker.name, check)
        require(check.read_bytes() == marker.read_bytes(), "Catalog changed during status check")
        return {world for world, names in found.items() if len(names) == 2 and
                sum("thumbnail_assets_" in name.lower() for name in names) == 1 and set(names) <= files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("status", "verify"))
    parser.add_argument("--registry")
    parser.add_argument("--world", action="append", default=[])
    args = parser.parse_args()
    releases = load_releases(args.registry)
    registrations = json.loads(MANIFEST.read_text())["worlds"]
    if args.mode == "verify":
        require(args.world, "Specify worlds to open")
        verify_world_opening([{"id": id, "order": 2, "enabled": True} for id in args.world],
                             registrations, releases, https_sha256)
        print(json.dumps({"verified": args.world}))
        return
    targets = [("myshelter/dev/ios-pilot-v1/iOS", "1.0")]
    if releases:
        targets = []
        for target, _ in releases:
            url = target["baseUrl"]
            require(DEV_CONTENT.fullmatch(url) and target["platform"] == "iOS", "Unexpected DEV content endpoint")
            require(re.fullmatch(r"[A-Za-z0-9._-]+", target["playerVersion"]), "Invalid Player catalog version")
            targets.append((url.split(".amazonaws.com/", 1)[1], target["playerVersion"]))
    outcomes = [status(prefix, version, args.world) for prefix, version in targets]
    published = set.intersection(*outcomes)
    print(json.dumps({"published": sorted(published), "registryConfigured": bool(releases)}))


if __name__ == "__main__":
    main()

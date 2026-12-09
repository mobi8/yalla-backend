"""Read-only Addressables inventory and opening verification for DEV LiveOps."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

from publish_myshelter_content import (BUCKET, REGION, BUNDLE_HOST, ContentStore, bundle_prefix_for,
                                        validate_catalog_bundle_prefix)
from verify_myshelter_activation import DEV_CONTENT, MANIFEST, https_sha256, require, verify_world_opening


def load_releases(registry):
    if not registry:
        return []
    registry = Path(registry).resolve()
    return [(entry, json.loads((registry.parent / entry["proof"]).read_text()))
            for entry in json.loads(registry.read_text())["targets"]]


def current_release(unity=MANIFEST.parents[3]):
    archives = unity / "Builds/Addressables"
    pointer = archives / "current"
    if not pointer.is_file():
        return None
    version = pointer.read_text().strip()
    require(re.fullmatch(r"ios-dev-[a-f0-9]{32}", version), "Invalid current Addressables Player archive")
    prefix = f"myshelter/dev/{version}/iOS"
    proof_path = unity / "Library/MyShelterDeployment/Releases" / prefix / f"catalog_{version}.json"
    if not proof_path.is_file():
        return None
    archive = archives / version
    original = json.loads((archive / "world-addresses.json").read_text())
    proof = json.loads(proof_path.read_text())
    digest = hashlib.sha256((archive / "addressables_content_state.bin").read_bytes()).hexdigest()
    require(proof.get("platform") == "iOS" and proof.get("playerVersion") == version and
            proof.get("baseUrl") == BUNDLE_HOST + prefix and proof.get("baselineSha256") == digest and
            all(proof.get(field) and proof[field] == original.get(field) for field in
                ("platform", "playerVersion", "appBuildVersion", "unityVersion", "addressablesVersion", "baselineSha256")) and
            bundle_prefix_for(original, prefix) == bundle_prefix_for(proof, prefix),
            "Current archive does not match the published Player proof")
    return proof


def query_target(target, proof):
    url = target["baseUrl"]
    require(DEV_CONTENT.fullmatch(url) and target["platform"] == "iOS", "Unexpected DEV content endpoint")
    version = target["playerVersion"]
    require(re.fullmatch(r"[A-Za-z0-9._-]+", version), "Invalid Player catalog version")
    require(all(target.get(field) == proof.get(field) for field in
                ("baseUrl", "platform", "playerVersion", "appBuildVersion", "unityVersion",
                 "addressablesVersion", "baselineSha256")), "Player registry does not match the publication proof")
    prefix = url.removeprefix(BUNDLE_HOST)
    bundle_prefix = bundle_prefix_for(proof, prefix)
    require(target.get("bundleBaseUrl", BUNDLE_HOST + bundle_prefix) == BUNDLE_HOST + bundle_prefix,
            "Bundle URL differs from the registered Player proof")
    return prefix, version, bundle_prefix


def published_fingerprints(prefix, version, catalog_hash, unity=MANIFEST.parents[3]):
    """Read the same catalog-scoped local fingerprints used by World Editor."""
    if not catalog_hash:
        return {}
    scope = f"{prefix}/catalog_{version}"
    deployment = unity / "Library/MyShelterDeployment"
    for path in (deployment / "Releases" / (scope + ".receipt.json"), deployment / "receipt.json"):
        try:
            receipt = json.loads(path.read_text())
            if receipt.get("scope") == scope and receipt.get("catalogHash") == catalog_hash:
                return {row["id"]: row["value"] for row in receipt["worlds"]}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    if re.fullmatch(r"ios-dev-[0-9a-f]{32}", version):
        archive = unity / "Builds/Addressables" / version
        try:
            if (archive / "catalog.hash").read_text().strip() == catalog_hash:
                snapshot = json.loads((archive / "world-fingerprints.json").read_text())
                return {row["id"]: row["value"] for row in snapshot["worlds"]}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
    return {}


def status(prefix, version, ids, bundle_prefix=None, proof=None):
    store = ContentStore(BUCKET, prefix, "yalla-dev", REGION)
    bundle_prefix = bundle_prefix or prefix
    bundles = ContentStore(BUCKET, bundle_prefix, "yalla-dev", REGION)
    stem = f"catalog_{version}"
    result = {"playerVersion": version, "appBuildVersion": (proof or {}).get("appBuildVersion"),
              "catalogUrl": store.url + "/" + (proof or {}).get("catalog", stem + ".bin"),
              "bundleBaseUrl": bundles.url, "worlds": {}}
    with tempfile.TemporaryDirectory(prefix="liveops-worlds-") as directory:
        temp = Path(directory)
        marker = temp / f"{stem}.hash"
        if not store.read_optional(marker.name, marker):
            return result
        catalog = temp / f"{stem}.bin"
        if not store.read_optional(catalog.name, catalog):
            catalog = temp / f"{stem}.json"
            store.read(catalog.name, catalog)
        store.verify_https(marker)
        store.verify_https(catalog)
        data = catalog.read_bytes()
        result["catalogUrl"] = store.url + "/" + catalog.name
        if proof is not None:
            require(proof.get("catalog") == catalog.name and proof.get("marker") == marker.name and
                    proof.get("catalogSha256") == hashlib.sha256(data).hexdigest() and
                    proof.get("markerSha256") == hashlib.sha256(marker.read_bytes()).hexdigest(),
                    "Published catalog does not match the Player proof")
        validate_catalog_bundle_prefix(data, bundle_prefix)
        found = store.catalog_bundles(data, ids)
        listing = json.loads(bundles.aws("s3api", "list-objects-v2", "--bucket", BUCKET,
                                       "--prefix", bundle_prefix + "/", "--output", "json"))
        files = {row["Key"].removeprefix(bundle_prefix + "/"): row
                 for row in listing.get("Contents", []) if row["Size"] > 0}
        check = temp / "marker-check"
        store.read(marker.name, check)
        require(check.read_bytes() == marker.read_bytes(), "Catalog changed during status check")
        fingerprints = published_fingerprints(prefix, version, marker.read_text().strip())
        costume_proof = {"costume-" + row["id"]: row for row in ((proof or {}).get("costumes") or [])}
        result["references"] = sorted({item for item, names in found.items() if names} | {
            item for item, row in costume_proof.items()
            if (not ids or item in ids) and row.get("policy") == "BuiltIn"
        })
        for world, names in found.items():
            row = costume_proof.get(world)
            if world.startswith("costume-"):
                if row and row.get("policy") == "BuiltIn":
                    result["worlds"][world] = {"bytes": 0, "publishedAt": "", "policy": "BuiltIn"}
                    continue
                complete = row and row.get("bundles") == names and len(names) == 1 and (
                    not world.startswith("costume-camel_shoes_") or (proof or {}).get("shoePlacementVersion") == 1)
            else:
                complete = len(names) == 2 and sum("thumbnail_assets_" in name.lower() for name in names) == 1
            if complete and all(name in files for name in names):
                result["worlds"][world] = {
                    "fingerprint": row.get("fingerprint") if row else fingerprints.get(world),
                    "bytes": sum(files[name]["Size"] for name in names),
                    "publishedAt": max(files[name]["LastModified"] for name in names),
                    **({"policy": row["policy"]} if row else {}),
                }
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("status", "verify"))
    parser.add_argument("--registry")
    parser.add_argument("--world", action="append", default=[])
    args = parser.parse_args()
    releases = load_releases(args.registry)
    if args.mode == "verify":
        registrations = json.loads(MANIFEST.read_text())["worlds"]
        require(args.world, "Specify worlds to open")
        verify_world_opening([{"id": id, "order": 2, "enabled": True} for id in args.world],
                             registrations, releases, https_sha256)
        print(json.dumps({"verified": args.world}))
        return
    current = current_release()
    supported = {query_target(target, proof): proof for target, proof in releases}
    targets = {}
    if current:
        targets[query_target(current, current)] = current
    targets.update(supported)
    if not targets:
        targets[("myshelter/dev/ios-pilot-v1/iOS", "1.0", None)] = None
    outcomes = {}
    for key, proof in targets.items():
        prefix, version, bundle_prefix = key
        try:
            outcomes[key] = status(prefix, version, args.world, bundle_prefix, proof)
        except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
            detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) and error.stderr else str(error)
            outcomes[key] = {"playerVersion": version, "appBuildVersion": (proof or {}).get("appBuildVersion"),
                             "catalogUrl": f"{BUNDLE_HOST}{prefix}/catalog_{version}.bin",
                             "bundleBaseUrl": BUNDLE_HOST + (bundle_prefix or prefix), "worlds": {}, "error": detail}
    displayed = next(iter(outcomes.values()))
    published = (set.intersection(*(set(outcomes[key]["worlds"]) for key in supported))
                 if supported else set(displayed["worlds"]))
    print(json.dumps({"published": sorted(published), "registryConfigured": bool(supported),
                      "currentPlayerVersion": current["playerVersion"] if current else None,
                      "targets": list(outcomes.values())}))


if __name__ == "__main__":
    main()

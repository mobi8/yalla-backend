"""Read-only publication check shared by Game Config publishing and future LiveOps."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import quote
from urllib.request import urlopen

from publish_myshelter_content import BUNDLE_HOST, bundle_prefix_for

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT.parent / "YallaJourney/Assets/YallaDrop/Resources/MyShelterRemoteWorlds.json"
DEV_CONTENT = re.compile(
    r"https://yalla-dev-myshelter-content-533266967583\.s3\.ap-south-1\.amazonaws\.com/"
    r"myshelter/dev/[A-Za-z0-9._-]+/iOS"
)
RELEASE_FIELDS = ("platform", "appBuildVersion", "playerVersion", "unityVersion", "addressablesVersion", "baselineSha256", "baseUrl")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def verify_world_opening(worlds, registrations, release_targets, digest_for_url):
    remote = {item["id"]: item for item in registrations}
    enabled = []
    for world in worlds:
        if not world["enabled"]:
            continue
        world_id = world["id"]
        info = remote.get(world_id)
        if world["order"] > 1:
            require(info and info.get("thumbnail") and len(info["stages"]) == 20,
                    f"{world_id}: complete remote world set has not been registered")
            enabled.append(info)
    if not enabled:
        return
    require(release_targets, "Provide the registry of supported Player releases before opening remote worlds.")

    locations = set()
    for target, proof in release_targets:
        require(all(target.get(field) and target[field] == proof.get(field) for field in RELEASE_FIELDS),
                "Release proof does not match its registered Player baseline")
        require(target["platform"] == "iOS" and DEV_CONTENT.fullmatch(target["baseUrl"]), "Unexpected dev Player endpoint")
        version = target["playerVersion"]
        require(re.fullmatch(r"[A-Za-z0-9._-]+", version), "Invalid Player catalog version")
        prefix = target["baseUrl"] + "/"
        identity = (prefix, version)
        require(identity not in locations, "Duplicate Player catalog in supported releases")
        locations.add(identity)

        bundle_prefix = bundle_prefix_for(proof, target["baseUrl"].removeprefix(BUNDLE_HOST))
        bundle_url = BUNDLE_HOST + bundle_prefix + "/"
        if target.get("bundleBaseUrl") is not None:
            require(target["bundleBaseUrl"] + "/" == bundle_url, "Bundle URL differs from the registered Player proof")

        def check(name, expected, base=prefix):
            require(re.fullmatch(r"[A-Za-z0-9._-]+", name or "") and
                    re.fullmatch(r"[a-f0-9]{64}", expected or ""), "Invalid release checksum descriptor")
            require(digest_for_url(base + quote(name)) == expected, f"Published content differs: {name}")

        catalog, marker = proof.get("catalog"), proof.get("marker")
        require(catalog in (f"catalog_{version}.bin", f"catalog_{version}.json") and marker == f"catalog_{version}.hash",
                "Catalog names differ from the original Player version")
        marker_url = prefix + marker
        check(marker, proof.get("markerSha256"))
        check(catalog, proof.get("catalogSha256"))
        published = {entry["id"]: entry for entry in proof["worlds"]}
        checked = set()
        for entry in enabled:
            world = published.get(entry["id"])
            require(world and all(world[field] == entry[field] for field in ("background", "stages", "thumbnail")),
                    f'{entry["id"]}: the verified catalog does not contain this complete world set')
            bundles = set(world["bundles"])
            require(len(bundles) >= 2, f'{entry["id"]}: expected separate world and thumbnail bundles')
            for bundle in bundles - checked:
                require(re.fullmatch(r"myshelterremote[A-Za-z0-9_-]+_[a-f0-9]{32}\.bundle", bundle),
                        "Unexpected bundle in release proof")
                check(bundle, proof["bundles"].get(bundle), bundle_url)
                checked.add(bundle)
        require(digest_for_url(marker_url) == proof["markerSha256"], "Catalog changed during the opening check")


def https_sha256(url):
    with urlopen(url, timeout=30) as response:
        require(response.status == 200 and response.geturl() == url, f"Unexpected response: {url}")
        digest = hashlib.sha256()
        for chunk in iter(lambda: response.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--release-targets", type=Path, help="JSON registry of every supported Player and its proof")
    a = p.parse_args()
    rows = json.loads((ROOT / "config/dev/world.json").read_text())["data"]["worlds"]
    registrations = json.loads(MANIFEST.read_text())["worlds"]
    releases = []
    if a.release_targets:
        for target in json.loads(a.release_targets.read_text())["targets"]:
            proof = (a.release_targets.parent / target["proof"]).resolve()
            releases.append((target, json.loads(proof.read_text())))

    verify_world_opening(rows, registrations, releases, https_sha256)
    print("MyShelter remote world opening check passed.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError, TypeError) as error:
        raise SystemExit(f"MyShelter opening blocked: {error}") from None

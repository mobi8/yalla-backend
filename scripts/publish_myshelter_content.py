"""Inspect or publish MyShelter dev Addressables content. No game config writes."""
import argparse
import concurrent.futures
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import quote
from urllib.request import urlopen

BUCKET = "yalla-dev-myshelter-content-533266967583"
CONFIG_BUCKET = "yalla-result-pools-533266967583"
REGION = "ap-south-1"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("build_dir", type=Path)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--region", default=REGION)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--publish", action="store_true")
    mode.add_argument("--status", action="store_true")
    parser.add_argument("--catalog-version")
    parser.add_argument("--expected-hash", help="Require this live catalog hash before an update")
    parser.add_argument("--catalog-evidence", type=Path)
    parser.add_argument("--release-proof", type=Path)
    parser.add_argument("--world", action="append", default=[])
    args = parser.parse_args()
    if bool(args.catalog_evidence) != bool(args.release_proof) or (args.catalog_evidence and not args.publish):
        parser.error("Catalog evidence and release proof must be supplied together for publishing")
    prefix = args.prefix.strip("/")
    if not re.fullmatch(r"myshelter/dev/[A-Za-z0-9._-]+/[A-Za-z0-9_-]+", prefix):
        parser.error("Expected myshelter/dev/<client-line>/<platform>")
    if args.bucket == CONFIG_BUCKET or ((args.publish or args.status) and
            (args.bucket, args.profile, args.region) != (BUCKET, "yalla-dev", REGION)):
        parser.error("Online operations require the approved dev content bucket, profile and region")
    if args.catalog_version and not re.fullmatch(r"[A-Za-z0-9._-]+", args.catalog_version):
        parser.error("Invalid catalog version")
    store = ContentStore(args.bucket, prefix, args.profile, args.region)
    if args.status:
        if not args.catalog_version:
            parser.error("--status requires --catalog-version")
        with tempfile.TemporaryDirectory(prefix="myshelter-status-") as temp:
            state = store.status(args.catalog_version, args.world, Path(temp))
        print(json.dumps(state), flush=True)
        return

    hashes = sorted(args.build_dir.glob("*.hash"))
    if len(hashes) != 1:
        parser.error("Expected one catalog hash in the platform output")
    marker = hashes[0]
    catalogs = [p for p in (marker.with_suffix(".json"), marker.with_suffix(".bin")) if p.is_file()]
    if len(catalogs) != 1 or (args.catalog_version and marker.stem != f"catalog_{args.catalog_version}"):
        parser.error("Build output does not match one catalog and its requested version")
    bundles = sorted(args.build_dir.glob("*.bundle"))
    if not bundles and not args.expected_hash:
        parser.error("A first upload requires at least one bundle")
    if any(not re.search(r"[0-9a-f]{32}\.bundle$", path.name, re.I) for path in bundles):
        parser.error("Bundle file names must end in their content hash")
    for path in [*bundles, catalogs[0], marker]:
        print(f"{path.name} -> s3://{args.bucket}/{prefix}/{path.name}", flush=True)
    if args.publish:
        with tempfile.TemporaryDirectory(prefix="myshelter-content-") as temp:
            proof = json.loads(args.catalog_evidence.read_text()) if args.catalog_evidence else None
            store.publish(bundles, catalogs[0], marker, args.expected_hash, Path(temp), proof, args.release_proof)


class ContentStore:
    def __init__(self, bucket, prefix, profile, region):
        self.bucket, self.prefix, self.profile, self.region = bucket, prefix, profile, region
        self.url = f"https://{bucket}.s3.{region}.amazonaws.com/{prefix}"

    def aws(self, *command):
        try:
            return subprocess.run(
                ["aws", "--profile", self.profile, "--region", self.region, "--no-cli-pager",
                 "--cli-connect-timeout", "10", "--cli-read-timeout", "30", *command],
                check=True, text=True, capture_output=True, timeout=90
            ).stdout
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f"AWS command timed out: {' '.join(command[:2])}") from error

    def object_args(self, name):
        return ("--bucket", self.bucket, "--key", f"{self.prefix}/{name}")

    def read(self, name, destination):
        return json.loads(self.aws("s3api", "get-object", *self.object_args(name), str(destination)))

    def read_optional(self, name, destination):
        try:
            return self.read(name, destination)
        except subprocess.CalledProcessError as error:
            if "NoSuchKey" in error.stderr or "(404)" in error.stderr:
                return None
            raise

    def write(self, name, source, *condition, immutable=False):
        cache = "public,max-age=31536000,immutable" if immutable else "no-cache"
        mime = {".json": "application/json", ".hash": "text/plain"}.get(Path(name).suffix, "application/octet-stream")
        return json.loads(self.aws("s3api", "put-object", *self.object_args(name), "--body", str(source),
                                   "--content-type", mime, "--cache-control", cache, *condition))

    def verify_https(self, path):
        url = f"{self.url}/{quote(path.name)}"
        for attempt in range(3):
            try:
                with urlopen(url, timeout=30) as response:
                    if response.status != 200 or response.read() != path.read_bytes():
                        raise RuntimeError(f"HTTPS readback differs: {url}")
                return
            except OSError:
                if attempt == 2:
                    raise

    @staticmethod
    def catalog_bundles(content, worlds):
        # Addressables 2.10 binary catalogs store the filename as a separate string.
        names = set(re.findall(rb"myshelterremote[a-zA-Z0-9_-]+_[0-9a-f]{32}\.bundle", content))
        names = {name.decode() for name in names}
        def group_key(name):
            return re.sub(r"[^a-z0-9]", "", name.split("_", 1)[0].lower())

        return {world: sorted(name for name in names if
                              group_key(name) in {
                                  "myshelterremote" + re.sub(r"[^a-z0-9]", "", world.lower()),
                                  "myshelterremote" + re.sub(r"[^a-z0-9]", "", world.lower()) + "thumbnail"
                              })
                for world in worlds}

    def status(self, version, worlds, temp):
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            config = executor.submit(self.world_config, temp)
            stem = f"catalog_{version}"
            marker = temp / f"{stem}.hash"
            marker_meta = self.read_optional(marker.name, marker)
            result = {"catalogHash": "", "worlds": []}
            matched = {}
            if marker_meta:
                result["catalogHash"] = marker.read_text().strip()
                catalog = temp / f"{stem}.bin"
                metadata = self.read_optional(catalog.name, catalog)
                if not metadata:
                    catalog = temp / f"{stem}.json"
                    self.read(catalog.name, catalog)
                self.verify_https(marker)
                self.verify_https(catalog)
                matched = self.catalog_bundles(catalog.read_bytes(), worlds)
                # A catalog loaded during another release is not a usable status snapshot.
                self.read(marker.name, temp / "marker-check")
                if (temp / "marker-check").read_bytes() != marker.read_bytes():
                    raise RuntimeError("Catalog changed during refresh; try again.")
            for world in worlds:
                files = matched.get(world, [])
                info = [json.loads(self.aws("s3api", "head-object", *self.object_args(name))) for name in files]
                complete = len(info) == 2 and sum("thumbnail_assets_" in name.lower() for name in files) == 1
                result["worlds"].append({"id": world, "published": complete,
                                         "bytes": sum(item["ContentLength"] for item in info),
                                         "publishedAt": max((item["LastModified"] for item in info), default="")})
            result.update(config.result())
            return result

    def world_config(self, temp):
        try:
            names = ("world", "world-buildings", "world-rewards")
            key = "game-config/dev/v1/economy-release.json"
            active = self.aws("s3api", "list-objects-v2", "--bucket", CONFIG_BUCKET, "--prefix", key,
                              "--max-keys", "1", "--query", "Contents[0].Key", "--output", "text").strip()
            if active == key:
                path = temp / "server-economy-release.json"
                self.aws("s3api", "get-object", "--bucket", CONFIG_BUCKET, "--key", key, str(path))
                configs = json.loads(path.read_text())["configs"]
                payloads = {name: configs[name]["data"] for name in names}
            else:
                payloads = {}
                for name in names:
                    path = temp / f"server-{name}.json"
                    self.aws("s3api", "get-object", "--bucket", CONFIG_BUCKET,
                             "--key", f"game-config/dev/v1/{name}.json", str(path))
                    payloads[name] = json.loads(path.read_text())["data"]
            versions = {item["releaseId"] for item in payloads.values()}
            if len(versions) != 1:
                raise RuntimeError("dev world configuration release mismatch")
            buildings = payloads["world-buildings"]
            rewards = {r["worldId"]: r for r in payloads["world-rewards"]["worlds"]}
            entries = []
            for world in payloads["world"]["worlds"]:
                override = world["overrides"]
                art = buildings["objectSets"].get(override.get("objectSetKey", world["objectSetKey"]))
                reward = rewards[world["id"]]
                details = buildings["worldOverrides"].get(world["id"], {}).get("buildingOverrides", {})
                ready = art and all(
                    (details.get(building["id"], {}).get("levelAssetKeys") or [None] * 5)[i] or
                    art["buildings"][int(building["id"].split("-")[-1]) - 1][level["spriteSlot"]]
                    for building in buildings["defaults"]["buildings"]
                    for i, level in enumerate(building["levels"]) if i > 0
                )
                playable = (world["enabled"] and world["contentState"] == "READY" and ready and
                            override.get("backgroundAssetKey", world["backgroundAssetKey"]) and
                            world["thumbnailAssetKey"] and world["thumbnailAssetKey"] != world["fallbackAssetKey"] and
                            (reward.get("boxId") in payloads["world-rewards"]["boxes"]
                             if "boxes" in payloads["world-rewards"] else reward["confirmed"] and all(r["type"] in {"ENERGY", "YALLA_POINT", "DIAMOND"} and
                                                        "amount" in r and not r.get("itemId")
                                                        for r in reward["completionRewards"])))
                entries.append({"id": world["id"], "open": bool(playable)})
            return {"configRelease": versions.pop(), "config": entries, "configError": ""}
        except (RuntimeError, OSError, subprocess.CalledProcessError, ValueError, KeyError, IndexError, TypeError) as error:
            detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
            return {"configRelease": "", "config": [], "configError": detail}

    def publish(self, bundles, catalog, marker, expected_hash, temp, proof=None, proof_path=None):
        previous = {}
        for path in (marker, catalog):
            backup = temp / path.name
            response = self.read_optional(path.name, backup)
            if response:
                previous[path] = (backup, response["ETag"])
        if expected_hash and (marker not in previous or catalog not in previous or
                              previous[marker][0].read_text().strip() != expected_hash):
            raise RuntimeError("Live catalog has changed or is missing. Refresh before retrying.")
        if expected_hash:
            def local_bundles(data):
                names = set(re.findall(rb"[A-Za-z0-9_-]+\.bundle", data))
                remote = {name for name in names if name.startswith(b"myshelterremote")}
                return names - remote - {name.split(b"_")[-1] for name in remote}

            if local_bundles(catalog.read_bytes()) != local_bundles(previous[catalog][0].read_bytes()):
                raise RuntimeError("Catalog would change non-MyShelter bundle dependencies. Keep the existing Player catalog.")
            if any(not path.name.startswith("myshelterremote") for path in bundles):
                raise RuntimeError("Content update contains a bundle outside the MyShelter remote groups.")

        verify_path = temp / "bundle-readback"
        for bundle in bundles:
            remote = self.read_optional(bundle.name, verify_path)
            if remote is None:
                try:
                    self.write(bundle.name, bundle, "--if-none-match", "*", immutable=True)
                except subprocess.CalledProcessError as error:
                    if "PreconditionFailed" not in error.stderr:
                        raise
                self.read(bundle.name, verify_path)
                print(f"Uploaded {bundle.name}", flush=True)
            else:
                print(f"Reused {bundle.name}", flush=True)
            if bundle.read_bytes() != verify_path.read_bytes():
                raise RuntimeError(f"Immutable bundle differs: {bundle.name}")
            self.verify_https(bundle)

        # Updates may reference unchanged bundles omitted from this build's output.
        if expected_hash:
            references = set(re.findall(rb"myshelterremote[a-zA-Z0-9_-]+_[0-9a-f]{32}\.bundle", catalog.read_bytes()))
            if not references:
                raise RuntimeError("Updated catalog does not identify a MyShelter remote bundle.")
            for name in sorted({item.decode() for item in references} - {b.name for b in bundles}):
                with urlopen(f"{self.url}/{quote(name)}", timeout=30) as response:
                    if response.status != 200 or not response.read(1):
                        raise RuntimeError(f"Previous bundle is unavailable: {name}")

        if proof is not None:
            if proof.get("platform") != "iOS" or marker.stem != f'catalog_{proof.get("playerVersion")}':
                raise RuntimeError("Release evidence does not match the platform and catalog.")
            names = {name for world in proof["worlds"] for name in world["bundles"]}
            declared = {item for files in self.catalog_bundles(
                catalog.read_bytes(), [world["id"] for world in proof["worlds"]]).values() for item in files}
            if not names <= declared:
                raise RuntimeError("Release evidence contains a bundle outside the built catalog.")
            hashes = {}
            for name in sorted(names):
                bundle = temp / name
                self.read(name, bundle)
                self.verify_https(bundle)
                hashes[name] = hashlib.sha256(bundle.read_bytes()).hexdigest()
            proof.update(baseUrl=self.url, catalog=catalog.name, marker=marker.name,
                         catalogSha256=hashlib.sha256(catalog.read_bytes()).hexdigest(),
                         markerSha256=hashlib.sha256(marker.read_bytes()).hexdigest(), bundles=hashes)

        published = {}
        try:
            for path in (catalog, marker):
                if path in previous and path.read_bytes() == previous[path][0].read_bytes():
                    self.verify_https(path)
                    continue
                condition = ("--if-match", previous[path][1]) if path in previous else ("--if-none-match", "*")
                published[path] = self.write(path.name, path, *condition)["ETag"]
                self.verify_https(path)
            if proof is not None:
                pending = proof_path.with_suffix(".tmp")
                pending.write_text(json.dumps(proof, indent=2) + "\n")
                pending.replace(proof_path)
            print("Published and verified over HTTPS.", flush=True)
        except Exception as original:
            errors = []
            # Restore catalog before restoring the marker.
            for path in (catalog, marker):
                if path not in published:
                    continue
                etag = published[path]
                try:
                    if path in previous:
                        self.write(path.name, previous[path][0], "--if-match", etag)
                    else:
                        self.aws("s3api", "delete-object", *self.object_args(path.name), "--if-match", etag)
                except Exception as error:
                    errors.append(f"{path.name}: {error}")
            if errors:
                raise RuntimeError(f"{original}; rollback needs attention: {'; '.join(errors)}") from original
            raise


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.stderr.strip() or str(error)) from None

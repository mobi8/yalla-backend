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


SHARED_BUNDLE_PREFIX = "myshelter/dev/ios-pilot-v1/iOS"
BUNDLE_HOST = f"https://{BUCKET}.s3.{REGION}.amazonaws.com/"
BUNDLE_NAME = re.compile(r"myshelterremote[A-Za-z0-9_-]+_[a-f0-9]{32}\.bundle")


def bundle_prefix_for(proof, catalog_prefix):
    url = (proof or {}).get("bundleBaseUrl")
    if not url:
        return catalog_prefix  # Existing Player proofs used a single URL.
    if url not in {BUNDLE_HOST + SHARED_BUNDLE_PREFIX, BUNDLE_HOST + catalog_prefix}:
        raise ValueError("Unapproved DEV bundle base URL")
    return url.removeprefix(BUNDLE_HOST)


def validate_catalog_bundle_prefix(catalog, bundle_prefix):
    # The binary serializer stores this common URL suffix as a separate string.
    # C# additionally validates each resolved bundle URL and binds that proof to catalog SHA-256.
    prefix_tail = bundle_prefix.removeprefix("myshelter/dev/").encode()
    if prefix_tail not in catalog:
        raise ValueError("Catalog does not reference its declared DEV bundle path")
    locations = set(re.findall(rb"(?:ios-pilot-v1|ios-dev-[a-f0-9]{32})/iOS", catalog))
    if locations and locations != {prefix_tail}:
        raise ValueError("Catalog mixes DEV bundle paths")


def checked_artifacts(directory, manifest):
    files = {}
    for line in manifest.read_text().splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([A-Za-z0-9._/-]+)", line)
        if not match:
            raise ValueError("Invalid Addressables checksum entry")
        digest, name = match.groups()
        path = Path(name)
        if path.is_absolute() or any(part in ("", ".", "..") for part in name.split("/")) or name in files:
            raise ValueError("Invalid or duplicate Addressables artifact path")
        checksum = hashlib.sha256()
        with (directory / path).open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(chunk)
        if checksum.hexdigest() != digest:
            raise ValueError(f"Addressables artifact changed after the build: {name}")
        files[name] = directory / path
    if not files:
        raise ValueError("Empty Addressables checksum manifest")
    return files


def remote_ios_release(archive, version, *, full):
    remote = archive / "Remote"
    files = checked_artifacts(remote, archive / "Remote.SHA256SUMS")
    if set(files) != {str(path.relative_to(remote)) for path in remote.rglob("*") if path.is_file()}:
        raise ValueError("Remote output inventory differs from the verified iOS build")
    marker = files.get(f"catalog_{version}.hash")
    catalogs = [path for name in (f"catalog_{version}.bin", f"catalog_{version}.json") if (path := files.get(name))]
    if not marker or len(catalogs) != 1 or not re.fullmatch(r"[0-9a-f]{32}", marker.read_text().strip(), re.I):
        raise ValueError("Expected one verified catalog and hash pair")
    catalog = catalogs[0]
    bundles = [path for path in files.values() if path not in (catalog, marker)]
    if any(path.parent != remote or not re.fullmatch(r"[-_.A-Za-z0-9]*[0-9a-f]{32}\.bundle", path.name, re.I)
           for path in bundles):
        raise ValueError("Expected content-hashed remote bundles")
    if full:
        base_url = f"https://{BUCKET}.s3.{REGION}.amazonaws.com/myshelter/dev/{version}/iOS"
        if (not bundles or catalog.suffix != ".bin" or
                (archive / "catalog.bin").read_bytes() != catalog.read_bytes() or
                (archive / "catalog.hash").read_text().strip() != marker.read_text().strip() or
                base_url + "/" + marker.name not in (archive / "settings.json").read_text()):
            raise ValueError("The local Player and DEV catalog do not match")
    return sorted(bundles), catalog, marker


def publish_ios_archive(archive, store, version, expected, proof, proof_path, selected_world=None, worlds=None):
    bundles, catalog, marker = remote_ios_release(archive, version, full=expected is None)
    with tempfile.TemporaryDirectory(prefix="ios-content-") as directory:
        temp = Path(directory)
        if expected is not None:
            current = temp / "active.hash"
            if store.read_optional(marker.name, current) and current.read_bytes() == marker.read_bytes():
                expected = marker.read_text().strip()
        store.publish(bundles, catalog, marker, expected, temp, proof, proof_path,
                      immutable_catalog=expected is None, selected_world=selected_world)
    if proof_path is not None and worlds is not None:
        receipt = proof_path.with_suffix(".receipt.json")
        pending = receipt.with_suffix(".tmp")
        pending.write_text(json.dumps({
            "scope": f"{store.prefix}/{marker.stem}",
            "catalogHash": marker.read_text().strip(),
            "worlds": worlds,
        }, indent=2) + "\n")
        pending.replace(receipt)


def main():
    parser = argparse.ArgumentParser(description="Read-only DEV Addressables status")
    parser.add_argument("build_dir", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--bundle-prefix")
    parser.add_argument("--profile", required=True)
    parser.add_argument("--region", default=REGION)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--status", action="store_true")
    mode.add_argument("--publish-archive", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--release-proof", type=Path)
    parser.add_argument("--catalog-version", required=True)
    parser.add_argument("--world", action="append", default=[])
    args = parser.parse_args()
    prefix = args.prefix.strip("/")
    if (args.bucket, args.profile, args.region) != (BUCKET, "yalla-dev", REGION) or not re.fullmatch(
            r"myshelter/dev/[A-Za-z0-9._-]+/iOS", prefix):
        parser.error("Status is limited to the DEV iOS content bucket")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", args.catalog_version):
        parser.error("Invalid catalog version")
    store = ContentStore(args.bucket, prefix, args.profile, args.region)
    bundle_prefix = args.bundle_prefix or prefix
    if bundle_prefix not in (prefix, SHARED_BUNDLE_PREFIX):
        parser.error("Unapproved DEV bundle path")
    if args.publish_archive:
        if not args.release_proof:
            parser.error("--publish-archive requires --release-proof")
        plan = json.loads((args.build_dir / "update.json").read_text())
        if (plan["prefix"] != prefix or plan["version"] != args.catalog_version or
                not re.fullmatch(r"[0-9a-f]{32}", plan["expectedHash"], re.I)):
            parser.error("Staged content update does not match the approved DEV target")
        proof = json.loads((args.build_dir / "world-addresses.json").read_text())
        if bundle_prefix_for(proof, prefix) != bundle_prefix:
            parser.error("Staged content update references a different bundle path")
        publish_ios_archive(args.build_dir, store, args.catalog_version, plan["expectedHash"], proof, args.release_proof,
                            plan.get("selectedWorld"), plan["worlds"])
        return
    if args.release_proof:
        parser.error("--release-proof requires --publish-archive")
    with tempfile.TemporaryDirectory(prefix="myshelter-status-") as temp:
        print(json.dumps(store.status(args.catalog_version, args.world, Path(temp), bundle_prefix)), flush=True)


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
                    if response.status != 200 or response.geturl() != url or response.read() != path.read_bytes():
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

    @classmethod
    def validate_update_scope(cls, previous, staged, scope):
        remote_name = rb"myshelterremote[A-Za-z0-9_-]+_[a-f0-9]{32}\.bundle"
        old_names = set(re.findall(remote_name, previous))
        new_names = set(re.findall(remote_name, staged))
        if scope in ("costume-all", "worlds-all"):
            costume_scope = scope == "costume-all"
            allowed = {name for name in old_names | new_names
                       if name.lower().startswith(b"myshelterremotecostume") == costume_scope}
        else:
            allowed = {name.encode() for catalog in (previous, staged)
                       for name in cls.catalog_bundles(catalog, [scope])[scope]}
        if not allowed or (old_names ^ new_names) - allowed:
            raise RuntimeError("Other content bundles also changed. Publish only the selected scope or review the shared catalog update.")

    def status(self, version, worlds, temp, bundle_prefix=None):
        bundle_store = ContentStore(self.bucket, bundle_prefix or self.prefix, self.profile, self.region)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            config = executor.submit(self.world_config, temp, any(id.startswith("costume-") for id in worlds))
            stem = f"catalog_{version}"
            marker = temp / f"{stem}.hash"
            marker_meta = self.read_optional(marker.name, marker)
            result = {"catalogHash": "", "worlds": []}
            matched = {}
            if marker_meta:
                result["catalogHash"] = marker.read_text().strip()
                result["markerSha256"] = hashlib.sha256(marker.read_bytes()).hexdigest()
                catalog = temp / f"{stem}.bin"
                metadata = self.read_optional(catalog.name, catalog)
                if not metadata:
                    catalog = temp / f"{stem}.json"
                    self.read(catalog.name, catalog)
                self.verify_https(marker)
                self.verify_https(catalog)
                data = catalog.read_bytes()
                validate_catalog_bundle_prefix(data, bundle_store.prefix)
                matched = self.catalog_bundles(data, worlds)
                # A catalog loaded during another release is not a usable status snapshot.
                self.read(marker.name, temp / "marker-check")
                if (temp / "marker-check").read_bytes() != marker.read_bytes():
                    raise RuntimeError("Catalog changed during refresh; try again.")
            for world in worlds:
                files = matched.get(world, [])
                info = [json.loads(bundle_store.aws("s3api", "head-object", *bundle_store.object_args(name))) for name in files]
                complete = len(info) == 1 if world.startswith("costume-") else (
                    len(info) == 2 and sum("thumbnail_assets_" in name.lower() for name in files) == 1)
                result["worlds"].append({"id": world, "published": complete,
                                         "bytes": sum(item["ContentLength"] for item in info),
                                         "publishedAt": max((item["LastModified"] for item in info), default="")})
            result.update(config.result())
            return result

    def world_config(self, temp, include_costumes=False):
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
            result = {"configRelease": versions.pop(), "config": entries, "configError": ""}
            if include_costumes:
                if active == key:
                    raid = configs["raid"]["data"]
                else:
                    raid_path = temp / "server-raid.json"
                    self.aws("s3api", "get-object", "--bucket", CONFIG_BUCKET,
                             "--key", "game-config/dev/v1/raid.json", str(raid_path))
                    raid = json.loads(raid_path.read_text())["data"]
                costumes = {id: {"id": id, "enabled": True, "forSale": True}
                            for id in raid.get("costumePrices", {})}
                costumes.update({id: {"id": id, "enabled": row["enabled"], "forSale": row["forSale"]}
                                 for id, row in raid.get("costumes", {}).items()})
                result["costumes"] = list(costumes.values())
            return result
        except (RuntimeError, OSError, subprocess.CalledProcessError, ValueError, KeyError, IndexError, TypeError) as error:
            detail = error.stderr.strip() if isinstance(error, subprocess.CalledProcessError) else str(error)
            return {"configRelease": "", "config": [], "configError": detail}

    def publish(self, bundles, catalog, marker, expected_hash, temp, proof=None, proof_path=None, *,
                immutable_catalog=False, selected_world=None):
        previous = {}
        for path in (marker, catalog):
            backup = temp / path.name
            response = self.read_optional(path.name, backup)
            if response:
                previous[path] = (backup, response["ETag"])
        if immutable_catalog and any(path.read_bytes() != backup.read_bytes() for path, (backup, _) in previous.items()):
            raise RuntimeError("Published iOS release cannot be replaced. Generate a new Player build.")
        if expected_hash and (marker not in previous or catalog not in previous or
                              previous[marker][0].read_text().strip() != expected_hash):
            raise RuntimeError("Live catalog has changed or is missing. Refresh before retrying.")
        if expected_hash:
            def local_bundles(data):
                names = set(re.findall(rb"[A-Za-z0-9_-]+\.bundle", data))
                remote = {name for name in names if name.startswith(b"myshelterremote")}
                return names - remote - {name.split(b"_")[-1] for name in remote}

            staged_local = local_bundles(catalog.read_bytes())
            live_local = local_bundles(previous[catalog][0].read_bytes())
            if staged_local != live_local:
                added = ", ".join(name.decode() for name in sorted(staged_local - live_local)) or "(none)"
                removed = ", ".join(name.decode() for name in sorted(live_local - staged_local)) or "(none)"
                raise RuntimeError("Catalog would change non-MyShelter bundle dependencies. Keep the existing Player catalog."
                                   f" Added: {added}. Removed: {removed}.")
            if any(not path.name.startswith("myshelterremote") for path in bundles):
                raise RuntimeError("Content update contains a bundle outside the MyShelter remote groups.")

        data = catalog.read_bytes()
        if selected_world:
            if not expected_hash:
                raise ValueError("Single-world publishing requires an existing catalog")
            self.validate_update_scope(previous[catalog][0].read_bytes(), data, selected_world)
        bundle_prefix = bundle_prefix_for(proof, self.prefix)
        validate_catalog_bundle_prefix(data, bundle_prefix)
        if expected_hash:
            validate_catalog_bundle_prefix(previous[catalog][0].read_bytes(), bundle_prefix)
        if proof is not None:
            draft_hash = proof.get("catalogSha256")
            actual_hash = hashlib.sha256(data).hexdigest()
            if ((draft_hash is not None or bundle_prefix != self.prefix) and draft_hash != actual_hash):
                raise RuntimeError("Bundle evidence does not match the staged catalog SHA-256.")
            if proof.get("platform") != "iOS" or marker.stem != f'catalog_{proof.get("playerVersion")}':
                raise RuntimeError("Release evidence does not match the platform and catalog.")
            names = {name for world in proof["worlds"] for name in world["bundles"]}
            declared = {item for files in self.catalog_bundles(
                data, [world["id"] for world in proof["worlds"]]).values() for item in files}
            if not names or not names <= declared or any(not BUNDLE_NAME.fullmatch(name) for name in names):
                raise RuntimeError("Release evidence contains an invalid bundle or a bundle outside the built catalog.")
            costume_rows = proof.get("costumes") or []
            remote_costumes = [row for row in costume_rows if row["policy"] != "BuiltIn"]
            costume_keys = ["costume-" + row["id"] for row in remote_costumes]
            discovered = self.catalog_bundles(data, costume_keys)
            for row, key in zip(remote_costumes, costume_keys):
                if (row["policy"] not in ("Preload", "OnDemand") or row["address"] != f'costume/{row["id"]}' or
                        len(row["bundles"]) != 1 or row["bundles"] != discovered[key]):
                    raise RuntimeError("Costume evidence does not match the built catalog.")

        else:
            names = set()

        bundle_store = self if bundle_prefix == self.prefix else ContentStore(
            self.bucket, bundle_prefix, self.profile, self.region)
        references = {name.decode() for name in re.findall(rb"myshelterremote[A-Za-z0-9_-]+_[a-f0-9]{32}\.bundle", data)}
        if not references or any(path.name not in references for path in bundles):
            raise RuntimeError("Build contains bundles outside its MyShelter catalog.")
        # The on-disk files have already passed the archive SHA-256 manifest check.
        hashes = {}
        verify_path = temp / "bundle-readback"
        for bundle in bundles:
            local_hash = hashlib.sha256(bundle.read_bytes()).hexdigest()
            if bundle_store.read_optional(bundle.name, verify_path) is None:
                try:
                    bundle_store.write(bundle.name, bundle, "--if-none-match", "*", immutable=True)
                except subprocess.CalledProcessError as error:
                    if "PreconditionFailed" not in error.stderr:
                        raise
                bundle_store.read(bundle.name, verify_path)
                print(f"Uploaded {bundle.name}", flush=True)
            else:
                print(f"Reused {bundle.name}", flush=True)
            if hashlib.sha256(verify_path.read_bytes()).hexdigest() != local_hash:
                raise RuntimeError(f"Immutable bundle differs: {bundle.name}")
            bundle_store.verify_https(bundle)
            hashes[bundle.name] = local_hash

        for name in sorted(references - hashes.keys()):
            bundle = temp / name
            bundle_store.read(name, bundle)
            bundle_store.verify_https(bundle)
            hashes[name] = hashlib.sha256(bundle.read_bytes()).hexdigest()

        if proof is not None:
            proof.update(baseUrl=self.url, bundleBaseUrl=bundle_store.url, catalog=catalog.name, marker=marker.name,
                         catalogSha256=hashlib.sha256(data).hexdigest(),
                         markerSha256=hashlib.sha256(marker.read_bytes()).hexdigest(),
                         bundles={name: hashes[name] for name in sorted(names)})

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

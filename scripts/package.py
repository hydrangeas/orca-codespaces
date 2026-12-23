"""Create the offline plugin ZIP from explicitly allowed Git files."""
from hashlib import sha256
from json import loads
from pathlib import Path
from re import fullmatch
from subprocess import check_output
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
dist = root / "dist"
dist.mkdir(exist_ok=True)
manifest = loads((root / "orca-plugin.json").read_bytes())
version = manifest["version"]
if not fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise ValueError("Invalid plugin version")

required = {"LICENSE", "README.md", "SECURITY.md", "orca-plugin.json", "tsconfig.json",
            manifest["main"], "relay/cli.mjs"}
required.update(panel["entry"] for panel in manifest["contributes"]["panels"])
required.update(image["path"] for image in manifest.get("screenshots", []))
if "cover" in manifest:
    required.add(manifest["cover"]["path"])

tracked = check_output(["git", "ls-files", "-z"], cwd=root).decode().split("\0")
files = {path for path in tracked if path in required or
         fullmatch(r"(src|relay|tests)/[a-zA-Z0-9_./-]+\.(ts|tsx|mjs)", path)}
if required - files:
    raise ValueError(f"Missing release files: {sorted(required - files)}")

archive = dist / f"orca-codespaces-{version}.zip"
with ZipFile(archive, "w") as output:
    for name in sorted(files):
        path = root / name
        if path.resolve() != path or not path.is_file() or not path.is_relative_to(root):
            raise ValueError(name)
        entry = ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        output.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)

checksum = f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n"
(dist / "SHA256SUMS").write_bytes(checksum.encode())
print(checksum, end="")

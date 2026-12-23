"""Build the relay and write a plugin ZIP and SHA-256 checksums to dist/."""
from hashlib import sha256
from json import loads
from pathlib import Path
from re import fullmatch
from subprocess import check_output, run
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
plugin = root / "plugin"
dist = root / "dist"
dist.mkdir(exist_ok=True)
run(["dotnet", "publish", "relay", "-c", "Release"], cwd=plugin, check=True)

# Only tracked source files and the three required publish outputs are shipped.
tracked = check_output(["git", "ls-files", "-z", "src", "relay", "tests"], cwd=plugin)
docs = {"README.md", "SECURITY.md", "LICENSE"}
files = ["orca-plugin.json", "tsconfig.json"]
for name in tracked.decode().split("\0"):
    if name.endswith((".ts", ".tsx", ".mjs", ".cs", ".csproj")):
        files.append(name)
relay = "relay/runtime/CodespacesRelay"
files.extend(relay + suffix for suffix in (".dll", ".deps.json", ".runtimeconfig.json"))

version = loads((plugin / "orca-plugin.json").read_bytes())["version"]
if not fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise ValueError("Invalid plugin version")
archive = dist / f"orca-codespaces-{version}.zip"
with ZipFile(archive, "w") as output:
    for name in sorted([*docs, *files]):
        base = root if name in docs else plugin
        path = base / name
        if path.is_symlink() or not path.resolve().is_relative_to(base):
            raise ValueError(name)
        entry = ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        output.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)

with ZipFile(archive) as output:
    digest = sha256(output.read(relay + ".dll")).hexdigest()
checksums = f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n{digest}  {relay}.dll\n"
(dist / "SHA256SUMS").write_bytes(checksums.encode())
print(checksums, end="")

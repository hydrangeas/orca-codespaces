// Embedded in the remote Python bootstrap. Only pinned Linux x64 npm artifacts are accepted.
export const agents = String.raw`
import base64, time
packages={
    "codex":("@openai/codex/-/codex-0.179.0-linux-x64.tgz",161972582,
        "4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
        "vendor/x86_64-unknown-linux-musl/bin/codex","0.179.0"),
    "claude":("@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.353.tgz",164645468,
        "LLVrbo5J4D4//6I7dIgjByiWa11cKTS4Urj61LyE454PR8oa4jnp9xmDXqTihZ9qd6tvGhVaxwHvUBsM2htqcg==",
        "claude","2.1.353")
}
def setup_agent(tool,cancelled=lambda:None):
    home=Path.home()
    local=home/".local"
    dest=local/"bin"/tool
    url,size,signature,relative,version=packages[tool]
    phase="verify"
    # Do not pass GitHub or model credentials to installation and version checks.
    clean={k:os.environ[k] for k in ("HOME","PATH","LANG","SSL_CERT_FILE","SSL_CERT_DIR","HTTPS_PROXY","NO_PROXY") if k in os.environ}
    def run(argv,timeout):
        return sp.check_output(argv,env=clean,cwd=home,timeout=timeout,stdin=sp.DEVNULL,stderr=sp.DEVNULL)
    def probe(exe):
        for timeout in (12,25):
            cancelled()
            try:
                data=run([exe,"--version"],timeout).strip()
                if data: return data
            except (OSError,sp.SubprocessError): pass
            if timeout==12: time.sleep(1)
        return b""
    try:
        found=shutil.which(tool)
        if found:
            if Path(root).resolve() in Path(found).resolve().parents: return "conflict"
            return "existing" if probe(found) else "verify"
        if os.path.lexists(dest): return "conflict"
        phase="storage"
        base=local/"share"/"orca-pr-agents"
        for path in (dest.parent,base):
            resolved=path.resolve()
            if home.resolve() not in resolved.parents or Path(root).resolve() in resolved.parents or resolved==Path(root).resolve(): return "conflict"
            path.mkdir(mode=0o700,parents=True,exist_ok=True)
        if shutil.disk_usage(base).free<800*1024*1024: return phase
        with tempfile.TemporaryDirectory(dir=base) as folder:
            tmp=Path(folder)
            archive=tmp/"download.tgz"
            phase="download"
            run(["curl","-q","-fsSL","--proto","=https","--max-time","150","--max-filesize",str(size),"-o",archive,
                "https://registry.npmjs.org/"+url],155)
            cancelled()
            phase="integrity"
            if archive.stat().st_size!=size: return phase
            h=hashlib.sha512()
            with archive.open("rb") as f:
                for block in iter(lambda:f.read(1048576),b""): h.update(block)
            if h.digest()!=base64.b64decode(signature): return phase
            phase="extract"
            run(["tar","-xzf",archive,"-C",tmp],45)
            package=tmp/"package"
            phase="verify"
            if version.encode() not in probe(package/relative): return phase
            cancelled()
            phase="publish"
            final=base/(tool+"-"+version+"-"+tmp.name)
            package.rename(final)
            try: dest.symlink_to(final/relative)
            except BaseException:
                if not dest.is_symlink() or dest.resolve()!=(final/relative).resolve(): shutil.rmtree(final,ignore_errors=True)
                raise
        return "installed"
    except Exception: return phase
def auth_status(tool):
    try:
        exe=shutil.which(tool)
        if not exe or Path(root).resolve() in Path(exe).resolve().parents: return "unknown"
        args=["login","status"] if tool=="codex" else ["auth","status","--json"]
        r=sp.run([exe]+args,stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.STDOUT,cwd=Path.home(),timeout=10)
        if tool=="claude":
            value=json.loads(r.stdout).get("loggedIn")
            if value is False and r.returncode==1: return "out"
            if value is not True: return "unknown"
        elif r.returncode==1 and b"not logged in" in r.stdout.lower(): return "out"
        return "in" if r.returncode==0 else "unknown"
    except Exception: return "unknown"
def auth_states(results):
    return {k:auth_status(k) for k,v in results.items() if v in ("installed","existing")}
`

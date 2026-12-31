import base64
import fcntl
import json
import os
import pwd
from pathlib import Path
import signal
import subprocess
import sys
import tempfile


def check(command, **kwargs):
    print("MacBook:", *command, file=sys.stderr, flush=True)
    subprocess.run(command, stdout=sys.stderr, check=True, **kwargs)


def verify(tree, profile):
    if sys.platform != "darwin":
        raise RuntimeError("expected macOS")
    os.umask(0o077)
    home = Path.home()
    user = pwd.getpwuid(os.getuid()).pw_name
    temp = tempfile.gettempdir()
    os.environ.clear()
    os.environ.update(HOME=str(home), USER=user, LOGNAME=user, TMPDIR=temp,
                      PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                      LANG="en_US.UTF-8", GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1",
                      E2E_TELEMETRY_DISABLED="1", GOPROXY="off", GOFLAGS="-p=1")
    with open(home / ".nstack-verify.lock", "a") as lock, tempfile.TemporaryDirectory(prefix="nstack-") as work:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("MacBook verification already running")
        os.chdir(work)
        check(["xcodebuild", "-version"])
        check(["git", "init", "-q"])
        check(["git", "index-pack", "--stdin", "--strict"])
        check(["git", "read-tree", tree])
        check(["git", "checkout-index", "-au"])
        proof = Path("var/proof")
        if proof.exists():
            raise RuntimeError("expected an empty proof directory")
        if profile.get("npmCi"):
            check(["npm", "ci", "--prefix", profile["npmCi"], "--offline", "--ignore-scripts", "--no-audit", "--no-fund"])
        failed = []
        for target in profile["targets"]:
            try:
                check(["make", target])
            except subprocess.CalledProcessError:
                failed.append(target)
                print("MacBook: failed make", target, file=sys.stderr, flush=True)
        subprocess.run(["git", "add", "-u"], check=True)
        if subprocess.check_output(["git", "write-tree"], text=True).strip() != tree:
            raise RuntimeError("verification changed tracked inputs")
        size = 0
        for path in sorted(proof.rglob("*")):
            if not path.is_file() or (path.suffix.lower() not in {".png", ".jpg", ".jpeg"}
                                      and path.name not in {"doctor.json", "installation.json", "junit.xml"}):
                continue
            if path.resolve() != Path.cwd() / path or path.stat().st_nlink != 1:
                raise RuntimeError("linked proof file")
            size += path.stat().st_size
            if size > 160 * 1024 * 1024:
                raise RuntimeError("proof exceeds 160 MiB")
            data = base64.b64encode(path.read_bytes()).decode()
            print(json.dumps([str(path.relative_to(proof)), data]), flush=True)
        if failed:
            raise RuntimeError("failed MacBook targets: " + ", ".join(failed))


def interrupt(*_):
    raise InterruptedError("MacBook verification interrupted")


signal.signal(signal.SIGHUP, interrupt)
try:
    verify(sys.argv[1], json.loads(sys.argv[2]))
except Exception as error:
    sys.exit(str(error))

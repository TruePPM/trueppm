#!/usr/bin/env bash
# Self-test for scripts/check-publish-artifact-installs.py and scripts/ci/dist_digests.py.
#
# Each case is a small CI tree with one job that uploads and one that builds. The gate
# must reject every unverified way of installing something in either, and accept the
# spellings the real jobs use. Run by ci:static, in the image the gate runs in.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GATE="$REPO_ROOT/scripts/check-publish-artifact-installs.py"
DIGESTS="$REPO_ROOT/scripts/ci/dist_digests.py"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
pass=0
fail=0

expect() { # expect <exit code> <name> <command...>
  local want="$1" name="$2" got=0
  shift 2
  "$@" >"$tmp/out" 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL $name: exit $got, wanted $want"
    sed 's/^/     /' "$tmp/out"
  fi
}

tree() { # tree <build line> [upload line] [line before it]; writes $tmp/ci
  rm -rf "$tmp/ci"
  mkdir -p "$tmp/ci/scripts/ci" "$tmp/ci/.gitlab/ci"
  printf 'pip install --no-index --no-deps x.whl\n' >"$tmp/ci/scripts/floor.sh"
  printf 'python3 -m venv v\nv/bin/pip install pytest\n' >"$tmp/ci/scripts/smoke.sh"
  printf 'bash "$REPO_ROOT/scripts/smoke.sh"\n' >"$tmp/ci/scripts/outer.sh"
  cat >"$tmp/ci/.gitlab-ci.yml" <<YML
.floor:
  before_script:
    - bash scripts/floor.sh
.loose:
  before_script:
    - pip install build
pkg:build:
  before_script:
    - !reference [.floor, before_script]
    - pip install --require-hashes --no-deps -r build.txt --quiet
  script:
    - cd packages/x
    # pip install in-a-comment
    - ${1}
  artifacts:
    paths:
      - dist/
pkg:smoke:
  needs:
    - job: pkg:build
      artifacts: true
  script:
    - bash scripts/smoke.sh dist/*.whl
pkg:publish:
  needs:
    - job: pkg:build
      artifacts: true
    - job: pkg:smoke
      artifacts: false
  id_tokens:
    PYPI_ID_TOKEN:
      aud: pypi
  script:
    - ${3-python scripts/ci/dist_digests.py verify dist}
    - ${2:-twine upload dist/*}
YML
}

accepts() { local name="$1"; shift; tree "$@"; expect 0 "accepts $name" python3 "$GATE" "$tmp/ci"; }
rejects() { local name="$1"; shift; tree "$@"; expect 1 "rejects $name" python3 "$GATE" "$tmp/ci"; }

accepts "a hash-verified build, with an unpinned job that exports nothing" "python -m build --no-isolation"
accepts "a local wheel" "uv pip install --python v/bin/python --no-index --no-deps dist/*.whl"
accepts "a locked sync that builds nothing" "X=1 uv sync --frozen --no-install-project --no-build"
accepts "npm ci" "npm ci"
accepts "a script named in a message" "echo 'run scripts/smoke.sh first'"

rejects "pip install" "pip install pytest"
rejects "python -m pip install" "python3 -m pip install pytest"
rejects "pip with a global option" "pip3.11 --quiet install pytest"
rejects "pip from a venv path" '"v/bin/pip" install pytest'
rejects "uv pip install" "uv pip install pytest"
rejects "--no-index without --no-deps" "pip install --no-index dist/x.whl"
rejects "a second install on one line" "pip install --require-hashes -r a.txt && pip install b"
rejects "a sync that builds the project" "uv sync --frozen --no-editable"
rejects "a sync that may resolve again" "uv sync --no-install-project --no-build"
rejects "an isolated build" "python -m build"
rejects "uv build" "uv build"
rejects "uv add" "uv add requests"
rejects "pip wheel" "pip wheel requests"
rejects "pip download" "python3 -m pip --quiet download requests"
rejects "uvx" "uvx twine check dist/*"
rejects "npm install" "npm install left-pad"
rejects "an install in a script the job runs" "bash scripts/smoke.sh"
rejects "an install in a script that script runs" 'bash "$CI_PROJECT_DIR/scripts/outer.sh"'
rejects "an install in a !reference" "!reference [.loose, before_script]"
rejects "an install in the upload job itself" "true" "pip install requests"
rejects "an upload with no digest check" "true" "twine upload dist/*" "true"
rejects "a digest check that is a comment" "true" "twine upload dist/*" "true
    # python scripts/ci/dist_digests.py verify dist"
rejects "a digest check after the upload" "true" \
  "python scripts/ci/dist_digests.py verify dist" "twine upload dist/*"
rejects "a continued line" $'|\n      pip install \\\\\n        pytest'

tree "true"
python3 - "$tmp/ci/.gitlab-ci.yml" <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
open(path, "w").write(text.replace("pkg:smoke\n      artifacts: false", "pkg:smoke"))
PY
expect 1 "rejects an unpinned job once its artifacts are taken" python3 "$GATE" "$tmp/ci"

tree "true"
sed 's/PYPI_ID_TOKEN/OTHER/' "$tmp/ci/.gitlab-ci.yml" >"$tmp/ci/n" && mv "$tmp/ci/n" "$tmp/ci/.gitlab-ci.yml"
expect 2 "says so when no upload job is found" python3 "$GATE" "$tmp/ci"

# dist_digests.py: record in the build job, verify in the publish job.
dist() {
  rm -rf "$tmp/dist"
  mkdir "$tmp/dist"
  echo wheel >"$tmp/dist/a-1-py3-none-any.whl"
  echo sdist >"$tmp/dist/a-1.tar.gz"
  python3 "$DIGESTS" record "$tmp/dist" >/dev/null
  echo sbom >"$tmp/dist/sbom.cdx.json"
}
verify() { expect "$1" "verify: $2" python3 "$DIGESTS" verify "$tmp/dist"; }
dist; verify 0 "what was built"
dist; echo more >>"$tmp/dist/a-1.tar.gz"; verify 1 "a changed file"
dist; echo new >"$tmp/dist/b-1-py3-none-any.whl"; verify 1 "a file that was not built"
dist; rm "$tmp/dist/a-1.tar.gz"; verify 1 "a missing file"
dist; echo x >"$tmp/dist/a-1.tar.gz.publish.attestation"; verify 1 "an attestation made earlier"
dist; rm "$tmp/dist/SHA256SUMS"; verify 1 "no recorded digests"
dist; : >"$tmp/dist/SHA256SUMS"; verify 1 "empty recorded digests"
rm -f "$tmp/dist/"*; expect 1 "record: nothing built" python3 "$DIGESTS" record "$tmp/dist"
expect 2 "usage" python3 "$DIGESTS" verify "$tmp/none"

echo "check-publish-artifact-installs: $pass passed, $fail failed"
[ "$fail" -eq 0 ]

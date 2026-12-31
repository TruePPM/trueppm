"""PUT one file to this project's GitLab Generic Package Registry.

Usage: upload_generic_package.py <url> <file> [content-type]
       upload_generic_package.py --release-link <tag> <name> <url>

Authenticates with CI_JOB_TOKEN (scoped to this project). Used by scheduler:build
to publish the conformance-corpus tarball and its checksum (#4165); the SBOM upload
beside it predates this helper and is left as it was. Written in Python because the
publish image (python:3.11-slim) ships neither curl nor wget.

``--release-link`` adds an asset link to an existing GitLab Release, which is how
``scheduler:conformance-publish`` attaches the conformance report (#5114). It fails
on any refusal except "this exact link is already there" (a retried job).
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request


def release_link(tag: str, name: str, url: str) -> int:
    """Link ``url`` as ``name`` on the Release for ``tag``; return an exit code."""
    api = os.environ.get("CI_API_V4_URL", "").rstrip("/")
    project = os.environ.get("CI_PROJECT_ID", "")
    token = os.environ.get("CI_JOB_TOKEN", "")
    if not (api and project and token and tag and name and url):
        sys.stderr.write(
            "release link: CI_API_V4_URL, CI_PROJECT_ID, CI_JOB_TOKEN, tag, name "
            "and url are all required\n"
        )
        return 2
    links = (
        f"{api}/projects/{project}/releases/"
        f"{urllib.parse.quote(tag, safe='')}/assets/links"
    )
    body = json.dumps({"name": name, "url": url, "link_type": "other"}).encode()
    headers = {"JOB-TOKEN": token, "Content-Type": "application/json"}
    req = urllib.request.Request(links, data=body, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            print(f"release link added ({resp.status}): {url}")
        return 0
    except urllib.error.HTTPError as e:
        code, detail = e.code, e.read().decode("utf-8", "replace")
    if code == 400:
        # A retried job: accept only when the link already there is this one.
        listing = urllib.request.Request(links, headers={"JOB-TOKEN": token})
        with urllib.request.urlopen(listing, timeout=60) as resp:
            existing = json.loads(resp.read())
        if any(x.get("name") == name and x.get("url") == url for x in existing):
            print(f"release link already present: {url}")
            return 0
    sys.stderr.write(f"release link failed: HTTP {code}\n{detail}\n")
    return 1


def main(argv: list[str]) -> int:
    """Upload ``argv[1]`` to the URL ``argv[0]``; return a process exit code."""
    if len(argv) == 4 and argv[0] == "--release-link":
        return release_link(*argv[1:])
    if len(argv) not in (2, 3):
        sys.stderr.write(__doc__ or "")
        return 2
    url, path = argv[0], argv[1]
    api = os.environ.get("CI_API_V4_URL", "").rstrip("/")
    # CI_JOB_TOKEN is sent to this URL, so it must be this GitLab instance's API.
    if not api or not url.startswith(api + "/"):
        sys.stderr.write(
            "refusing to send CI_JOB_TOKEN to a URL outside CI_API_V4_URL\n"
        )
        return 2
    if not os.path.isfile(path) or not os.path.getsize(path):
        sys.stderr.write(f"refusing to publish a missing or empty file: {path}\n")
        return 2
    content_type = argv[2] if len(argv) == 3 else "application/octet-stream"
    with open(path, "rb") as fh:
        payload = fh.read()
    req = urllib.request.Request(
        url,
        data=payload,
        method="PUT",
        headers={"JOB-TOKEN": os.environ["CI_JOB_TOKEN"], "Content-Type": content_type},
    )
    try:
        with urllib.request.urlopen(req) as resp:
            print(f"published ({resp.status}): {url}")
    except urllib.error.HTTPError as e:
        sys.stderr.write(
            f"Generic Package Registry upload failed: HTTP {e.code} {e.reason}\n"
        )
        sys.stderr.write(e.read().decode("utf-8", "replace") + "\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

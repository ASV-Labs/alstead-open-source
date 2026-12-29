#!/usr/bin/env python3
"""Create or update a draft GitHub Release and upload the macOS artifacts.

usage: release-mac-draft-release.py <release-dir> [<runtime-dir>]

A production release also attaches the server runtime archives, their SHA256SUMS and its
SHA256SUMS.sig (which must verify with ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY) from
<runtime-dir>, which is required for production and refused for staging: staging apps bake no
runtime source, and their runtime files must never sit where the production ones are published.

This never publishes. A published release for the same tag is left untouched.
"""

import json
import os
import sys

import release_mac_runtime

try:
    from urllib.error import HTTPError, URLError
    from urllib.parse import quote
    from urllib.request import Request, urlopen
except ImportError:  # pragma: no cover
    HTTPError = URLError = Request = urlopen = None
    quote = None

# Only the merged latest-mac.yml is a release asset. The per-architecture latest-mac-<arch>.yml
# files stay workflow artifacts, so nothing that reads the release can mistake one for the feed.
ALLOWED_SUFFIXES = (".dmg", ".zip", ".blockmap")
REQUIRED_ARCHES = ("arm64", "x64")
# Outside the workshop-v* tag glob that starts a production release run.
STAGING_TAG = "workshop-staging-v%s"


def fail(message):
    print(message, file=sys.stderr)
    return 1


def api(method, url, token, payload=None, body=None, content_type=None, timeout=120):
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": "application/vnd.github+json",
        "User-Agent": "alstead-workshop-release-mac",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    data = body
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif content_type:
        headers["Content-Type"] = content_type
    request = Request(url, data=data, headers=headers, method=method)
    try:
        response = urlopen(request, timeout=timeout)
        try:
            raw = response.read()
            status = response.status
        finally:
            response.close()
    except HTTPError as error:
        raw = error.read()
        status = error.code
    except URLError as error:
        raise RuntimeError("GitHub API request failed: " + error.__class__.__name__)
    if not raw:
        return status, None
    try:
        return status, json.loads(raw.decode("utf-8"))
    except ValueError:
        return status, {"message": raw.decode("utf-8", "replace")[:300]}


def message_of(body):
    if isinstance(body, dict):
        text = body.get("message") or ""
        return str(text)[:300]
    return ""


def list_releases(repo, token):
    collected = []
    page = 1
    while page <= 10:
        status, body = api(
            "GET",
            "https://api.github.com/repos/%s/releases?per_page=100&page=%d" % (repo, page),
            token,
        )
        if status != 200 or not isinstance(body, list):
            raise RuntimeError("listing releases failed (%s): %s" % (status, message_of(body)))
        collected.extend(body)
        if len(body) < 100:
            break
        page += 1
    return collected


def release_for_tag(repo, token, tag):
    status, body = api(
        "GET",
        "https://api.github.com/repos/%s/releases/tags/%s" % (repo, quote(tag)),
        token,
    )
    matches = []
    if status == 200 and isinstance(body, dict):
        matches.append(body)
    elif status not in (404,):
        raise RuntimeError("looking up %s failed (%s): %s" % (tag, status, message_of(body)))
    for release in list_releases(repo, token):
        if release.get("tag_name") == tag and release.get("id") not in {item.get("id") for item in matches}:
            matches.append(release)
    published = [item for item in matches if not item.get("draft")]
    if published:
        raise RuntimeError("a published release already exists for %s; refusing to publish or modify it" % tag)
    drafts = [item for item in matches if item.get("draft")]
    return drafts[0] if drafts else None


def create_draft(repo, token, tag, sha, name=None, body=None, prerelease=False):
    status, body_json = api(
        "POST",
        "https://api.github.com/repos/%s/releases" % repo,
        token,
        payload={
            "tag_name": tag,
            "target_commitish": sha,
            "name": name or tag,
            "body": body or "Draft macOS arm64 and x64 build. Publishing is a separate step.",
            "draft": True,
            "prerelease": prerelease,
            "generate_release_notes": False,
        },
    )
    body = body_json
    if status == 201 and isinstance(body, dict) and body.get("draft") is True:
        return body
    raise RuntimeError("creating the draft release failed (%s): %s" % (status, message_of(body)))


def refresh_staging_draft(repo, token, release, sha, name, body):
    status, fresh = api(
        "PATCH",
        "https://api.github.com/repos/%s/releases/%s" % (repo, release["id"]),
        token,
        payload={"target_commitish": sha, "name": name, "body": body, "prerelease": True, "draft": True},
    )
    if status != 200 or not isinstance(fresh, dict):
        raise RuntimeError("updating the staging draft failed (%s): %s" % (status, message_of(fresh)))
    return fresh


def delete_asset(repo, token, asset_id):
    status, body = api(
        "DELETE",
        "https://api.github.com/repos/%s/releases/assets/%s" % (repo, asset_id),
        token,
    )
    if status not in (204, 404):
        raise RuntimeError("deleting an existing asset failed (%s): %s" % (status, message_of(body)))


def upload_asset(token, upload_url, path):
    name = os.path.basename(path)
    base = upload_url.split("{", 1)[0]
    url = base + "?name=" + quote(name)
    with open(path, "rb") as handle:
        payload = handle.read()
    status, body = api(
        "POST",
        url,
        token,
        body=payload,
        content_type="application/octet-stream",
        timeout=600,
    )
    if status != 201:
        raise RuntimeError("uploading %s failed (%s): %s" % (name, status, message_of(body)))
    print("uploaded %s" % name)


def artifact_paths(release_dir, include_feed=True):
    paths = []
    for name in sorted(os.listdir(release_dir)):
        path = os.path.join(release_dir, name)
        if not os.path.isfile(path):
            continue
        if name == "latest-mac.yml":
            if include_feed:
                paths.append(path)
        elif name.endswith(ALLOWED_SUFFIXES):
            paths.append(path)
    return paths


def main():
    if len(sys.argv) not in (2, 3):
        return fail("usage: release-mac-draft-release.py <release-dir> [<runtime-dir>]")
    release_dir = sys.argv[1]
    runtime_dir = sys.argv[2] if len(sys.argv) == 3 else None
    tag = os.environ.get("GITHUB_REF_NAME", "").strip()
    ref_type = os.environ.get("GITHUB_REF_TYPE", "").strip()
    ref = os.environ.get("GITHUB_REF", "")
    sha = os.environ.get("GITHUB_SHA", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    channel = os.environ.get("RELEASE_MAC_CHANNEL", "production").strip()
    staging = channel == "staging"
    release_name = None
    release_body = None
    if staging:
        # A staging build is cut by a manual run off any ref, so it has no
        # workshop-v tag. Its draft is a prerelease whose tag sits outside the
        # workshop-v* glob, so publishing it by mistake can never start a
        # production run, and its body warns it is not for the update feed.
        version = os.environ.get("RELEASE_VERSION", "").strip()
        if not version:
            return fail("RELEASE_VERSION must be set for a staging draft")
        tag = STAGING_TAG % version
        release_name = tag
        release_body = (
            "STAGING build \u2014 signs in with staging.alstead.asv-labs.com \u2014 "
            "not for testers' update feed. Built from %s." % sha
        )
    elif ref_type != "tag" or not ref.startswith("refs/tags/workshop-v"):
        return fail("refusing to create a release for %s %s" % (ref_type or "unknown", ref or tag))
    if not sha or not repo or "/" not in repo:
        return fail("GITHUB_SHA and GITHUB_REPOSITORY must be set")
    paths = artifact_paths(release_dir, include_feed=not staging)
    names = [os.path.basename(path) for path in paths]
    stray_runtime = [
        name
        for name in os.listdir(release_dir)
        if name.startswith("alstead-") or name in ("SHA256SUMS", "SHA256SUMS.sig")
    ]
    if stray_runtime:
        return fail("refusing to draft with runtime files in the app folder: %s" % ", ".join(sorted(stray_runtime)))
    for arch in REQUIRED_ARCHES:
        if not any(name.endswith(".dmg") and ("-%s" % arch) in name for name in names) or not any(
            name.endswith(".zip") and ("-%s" % arch) in name for name in names
        ):
            return fail("refusing to draft a release without a %s dmg and zip" % arch)
    if staging:
        # The feed file must never ship with a staging draft, and every file must say staging.
        if any(name.startswith("latest-mac") for name in os.listdir(release_dir)):
            return fail("refusing to draft a staging release while a latest-mac manifest is present")
        unmarked = [name for name in names if "-staging." not in name]
        if unmarked:
            return fail("refusing to draft a staging release with unmarked files: %s" % ", ".join(unmarked))
        if runtime_dir is not None:
            return fail("refusing to attach runtime archives to a staging draft")
    elif not any(name == "latest-mac.yml" for name in names):
        return fail("refusing to draft a release without latest-mac.yml")
    else:
        version = os.environ.get("RELEASE_VERSION", "").strip()
        if not version or runtime_dir is None:
            return fail("a production draft needs RELEASE_VERSION and the runtime folder")
        signing_key = os.environ.get("ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY", "").strip()
        if not signing_key:
            return fail("a production draft needs ALSTEAD_RELEASE_SIGNING_PUBLIC_KEY to check SHA256SUMS.sig")
        problems = release_mac_runtime.verify_sums(runtime_dir, version, signing_key)
        if problems:
            return fail("refusing to draft: " + "; ".join(problems))
        paths += release_mac_runtime.publish_paths(runtime_dir, version)
    if os.environ.get("RELEASE_MAC_DRY_RUN") == "1":
        print("dry run would draft %s with %d files" % (tag, len(paths)))
        return 0

    token = os.environ.get("GITHUB_TOKEN", "")
    if not token:
        return fail("GITHUB_TOKEN is not set")
    try:
        release = release_for_tag(repo, token, tag)
        if release is None:
            release = create_draft(
                repo, token, tag, sha, name=release_name, body=release_body, prerelease=staging
            )
        else:
            print("updating existing draft %s" % release.get("id"))
            if staging:
                release = refresh_staging_draft(repo, token, release, sha, release_name, release_body)
        if release.get("draft") is not True:
            return fail("refusing to upload because the release is not a draft")
        existing = {asset.get("name"): asset.get("id") for asset in release.get("assets") or []}
        if staging:
            # A reused staging draft keeps only this run's files.
            current = {os.path.basename(path) for path in paths}
            for asset_name, asset_id in list(existing.items()):
                if asset_name not in current and asset_id:
                    delete_asset(repo, token, asset_id)
                    print("removed stale %s" % asset_name)
                    del existing[asset_name]
        for path in paths:
            asset_id = existing.get(os.path.basename(path))
            if asset_id:
                delete_asset(repo, token, asset_id)
            upload_asset(token, release["upload_url"], path)
        status, fresh = api(
            "GET",
            "https://api.github.com/repos/%s/releases/%s" % (repo, release["id"]),
            token,
        )
        if status != 200 or not isinstance(fresh, dict) or fresh.get("draft") is not True:
            return fail("release %s is not a draft after upload" % release.get("id"))
    except RuntimeError as error:
        return fail(str(error))
    print("draft release ready: %s" % fresh.get("html_url", ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())

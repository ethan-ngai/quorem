"""Inventory and retire the Quorem migration stage and non-production Neon branches."""

import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

PRODUCTION_ID = "br-young-cherry-b7yax5dk"
PROJECT = "polished-haze-95724379"
STAGE = "quorem-hono-stage"
SERVICES = "quorem-hono-services-stage"
WORKERS = (f"{SERVICES}-verifier", STAGE, SERVICES)
HOSTS = {f"{name}hono-stage.quorem.app" for name in ("", "runner-", "verifier-", "case-", "image-")}
ACCOUNT = os.environ["CLOUDFLARE_ACCOUNT_ID"]
if not re.fullmatch(r"[a-f0-9]{32}", ACCOUNT) or os.environ["NEON_PROJECT_ID"] != PROJECT:
    raise SystemExit("Unexpected provider account or project")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


opener = urllib.request.build_opener(NoRedirect())


def request(base, key, path, method="GET", body=None):
    req = urllib.request.Request(
        base + path,
        data=None if body is None else json.dumps(body).encode(),
        method=method,
        headers={"Authorization": "Bearer " + os.environ[key], "Content-Type": "application/json"},
    )
    try:
        with opener.open(req, timeout=30) as response:
            data = response.read()
    except urllib.error.HTTPError as error:
        provider_body = error.read()
        try:
            codes = [row.get("code") for row in json.loads(provider_body).get("errors", [])]
        except (ValueError, AttributeError):
            codes = []
        raise SystemExit(f"{method} {path} failed with HTTP {error.code}, codes {codes}") from None
    return json.loads(data) if data else {}


def neon(path, method="GET", body=None):
    return request("https://console.neon.tech/api/v2", "NEON_API_KEY", f"/projects/{PROJECT}{path}", method, body)


def cf(path, method="GET", body=None):
    response = request("https://api.cloudflare.com/client/v4", "CLOUDFLARE_API_TOKEN", f"/accounts/{ACCOUNT}{path}", method, body)
    if response and not response.get("success"):
        raise SystemExit(f"{method} {path} failed")
    return response


def cf_list(path, key=None, paged=False):
    rows = []
    page = 1
    while True:
        response = cf(f"{path}?page={page}&per_page=100" if paged else path)
        result = response["result"]
        batch = result if key is None else result[key]
        rows.extend(batch)
        info = response.get("result_info") or {}
        if paged and (info.get("total_pages") or 0) > page:
            page += 1
            continue
        if info.get("cursor") or (info.get("total_count") or 0) > len(rows):
            raise SystemExit(f"Incomplete inventory for {path}")
        return rows


def neon_branches():
    branches = []
    cursor = None
    while True:
        suffix = "?" + urllib.parse.urlencode({"cursor": cursor}) if cursor else ""
        data = neon("/branches" + suffix)
        branches.extend(data["branches"])
        cursor = (data.get("pagination") or {}).get("cursor")
        if not cursor:
            break
    primary = [row for row in branches if row.get("primary") or row.get("default")]
    if len(primary) != 1 or primary[0]["id"] != PRODUCTION_ID or primary[0].get("parent_id"):
        raise SystemExit("Production branch identity or ancestry has changed")
    return branches


def inventory():
    branches = neon_branches()
    targets = {
        "branches": sorted(
            [{key: row.get(key) for key in ("id", "name", "parent_id", "protected")}
             for row in branches if row["id"] != PRODUCTION_ID], key=lambda row: row["id"],
        ),
        "domains": [],
        "containers": [],
        "queues": [],
        "consumers": [],
        "workers": [],
        "hyperdrive": [],
        "buckets": [],
    }
    for row in cf_list("/workers/domains"):
        if row["hostname"] in HOSTS:
            if row["service"] not in WORKERS:
                raise SystemExit("Staging hostname bound to an unexpected Worker")
            targets["domains"].append([row["hostname"], row["id"]])
        elif row["service"] in WORKERS:
            raise SystemExit("Staging Worker has an unexpected custom hostname")
    targets["workers"] = [name for name in WORKERS if name in {
        row["id"] for row in cf_list("/workers/scripts")
    }]
    for row in cf_list("/containers/applications", paged=True):
        if row["name"].startswith(f"{SERVICES}-"):
            targets["containers"].append([row["name"], row["id"]])
    for row in cf_list("/queues", paged=True):
        if row["queue_name"] in (f"{STAGE}-execution", f"{STAGE}-dead-letter"):
            targets["queues"].append([row["queue_name"], row["queue_id"]])
            consumers = cf_list(f"/queues/{row['queue_id']}/consumers")
            for consumer in consumers:
                script = consumer.get("script_name") or consumer.get("service")
                if isinstance(script, dict):
                    script = script.get("name")
                targets["consumers"].append([
                    row["queue_id"], consumer["consumer_id"], script or "",
                    consumer.get("type") or "",
                ])
    for row in cf_list("/hyperdrive/configs"):
        if row["name"] == f"{STAGE}-database":
            targets["hyperdrive"].append([row["name"], row["id"]])
    for row in cf_list("/r2/buckets", "buckets"):
        if row["name"] == f"{STAGE}-profile":
            targets["buckets"].append(row["name"])
    for key in targets.keys() - {"branches", "workers"}:
        targets[key].sort()
    return targets


def remove_branches(branches):
    # Remove leaf branches first so Neon can release parent history.
    pending = {row["id"]: row for row in branches}
    while pending:
        parents = {row["parent_id"] for row in pending.values()}
        leaves = sorted(set(pending) - parents)
        if not leaves:
            raise SystemExit("Branch ancestry is cyclic")
        for branch_id in leaves:
            row = pending.pop(branch_id)
            path = f"/branches/{branch_id}"
            if row["protected"]:
                neon(path, "PATCH", {"branch": {"protected": False}})
            neon(path, "DELETE")
            print(f"Deleted Neon branch {row['name']}", flush=True)


def remove_cloudflare(targets):
    paths = {
        "domains": "/workers/domains",
        "containers": "/containers/applications",
        "queues": "/queues",
        "hyperdrive": "/hyperdrive/configs",
    }
    if STAGE in targets["workers"]:
        cf(f"/workers/scripts/{STAGE}/schedules", "PUT", [])
        print("Removed staging cron", flush=True)
    # Remove trigger and ingress dependencies before asking Cloudflare to delete Workers.
    for queue, consumer, script, kind in targets["consumers"]:
        if (script and script not in WORKERS) or kind not in ("worker", "http_pull"):
            raise SystemExit("Staging queue has an unexpected consumer")
        cf(f"/queues/{queue}/consumers/{consumer}", "DELETE")
        print("Detached staging queue consumer", flush=True)
    for kind in ("domains", "containers", "workers", "queues", "hyperdrive", "buckets"):
        for item in targets[kind]:
            if kind == "workers":
                path = f"/workers/scripts/{item}"
                name = item
            elif kind == "buckets":
                path = f"/r2/buckets/{item}"
                name = item
            else:
                name, resource_id = item
                path = f"{paths[kind]}/{resource_id}"
            cf(path, "DELETE")
            print(f"Deleted {name}", flush=True)


targets = inventory()
plan = json.dumps(targets, sort_keys=True)
digest = hashlib.sha256(plan.encode()).hexdigest()
print(plan, flush=True)
print(f"Inventory SHA-256 {digest}", flush=True)
approved = os.environ.get("RETIRE_HONO_STAGE_PLAN", "")
if approved:
    if approved != digest:
        raise SystemExit("Inventory changed. Review a fresh plan.")
    remove_branches(targets["branches"])
    remove_cloudflare(targets)
    for attempt in range(12):
        remaining = inventory()
        if not any(remaining.values()):
            print(f"Verified only the production Neon branch remains ({PRODUCTION_ID}); no staging resources found.")
            break
        if attempt == 11:
            raise SystemExit(f"Retirement inventory is nonempty: {json.dumps(remaining, sort_keys=True)}")
        time.sleep(5)

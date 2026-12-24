#!/usr/bin/env python3
"""Keep the proxy's model catalogs current when upstream lags providers.

The proxy normally reads router-for-me/models from GitHub. New Claude, Codex,
and Antigravity (Gemini) models frequently launch before that catalog updates.
This script writes local copies of the upstream catalogs with any live models
missing from upstream merged in, then triggers an immediate catalog reload on
the local proxy:

- Claude: queried live from Anthropic's GET /v1/models via the local proxy's
  management api-call endpoint (using $TOKEN$ substitution, never touching raw
  OAuth tokens).
- Codex: queried live from OpenAI's /backend-api/codex/models via the local
  proxy AND read from local Codex / CodexVitals models_cache.json files.
- Antigravity (Gemini): read from the local proxy's live model definitions
  (/v8/management/routing/model-definitions/antigravity), adding concrete
  Google-served Gemini variants (leaving bare family IDs for the proxy to
  synthesize natively).

When upstream catches up, the merge adds nothing and the local copies match
upstream. If a live discovery source is temporarily unavailable, previously
merged entries from the last local copy are preserved. If upstream cannot be
fetched, the last good local copy is kept untouched.
"""
import copy
import datetime
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = Path.home() / ".local/share/cliproxy-hub"
OUT = BASE / "catalogs"
AUTH_DIR = Path.home() / ".cli-proxy-api"
PROXY_CONFIG = BASE / "guarded-config.yaml"
PROXY_ORIGIN = "http://127.0.0.1:8317"
UPSTREAM = "https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/"
FALLBACK = "https://models.router-for-me/"
CODEX_CACHES = [
    Path.home() / ".codex/models_cache.json",
    Path.home() / ".dittodub-provider-hub/codex/models_cache.json",
]
# OpenAI rolls new models out per account, so also read each CodexVitals
# account profile's cache (the first account to receive a model unlocks it).
CODEX_CACHES += sorted(
    (Path.home() / "Library/Application Support/CodexVitals/profiles").glob("*/models_cache.json")
)

CODEX_SLUG = re.compile(r"gpt-(\d+(?:\.\d+)?)-([a-z]+(?:-[a-z]+)*)")
CLAUDE_SLUG = re.compile(r"claude-([a-z]+)-(\d+(?:-\d+)*)(?:-(\d{8}))?$")
CLAUDE_UA_RE = re.compile(r'^\s+user-agent:\s*"(claude-cli/[^"]+)"', re.MULTILINE)
GEMINI_VARIANT_SUFFIX = re.compile(r"-(?:minimal|low|medium|high|xhigh|max|tiered)$")
EFFORT_ORDER = ("low", "medium", "high", "xhigh", "max")
DEFAULT_CLAUDE_UA = "claude-cli/2.1.354 (external, cli)"
DEFAULT_CODEX_VERSION = "0.179.0"


def fetch(name):
    for base in (UPSTREAM, FALLBACK):
        try:
            with urllib.request.urlopen(base + name, timeout=30) as response:
                return json.load(response)
        except (OSError, ValueError):
            continue
    return None


def read_local_catalog(name):
    try:
        data = json.loads((OUT / name).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def management_key():
    try:
        key = (AUTH_DIR / "management-key").read_text(encoding="utf-8").strip()
        return key or None
    except OSError:
        return None


def management_request(method, path, payload=None, key=None, timeout=20):
    token = key if key is not None else management_key()
    if not token:
        return None
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(PROXY_ORIGIN + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except (OSError, ValueError, urllib.error.URLError):
        return None


def enabled_auths(provider, auth_files=None):
    if auth_files is None:
        resp = management_request("GET", "/v0/management/auth-files")
        auth_files = resp.get("files") if isinstance(resp, dict) else None
    if not isinstance(auth_files, list):
        return []
    return [
        entry
        for entry in auth_files
        if isinstance(entry, dict)
        and entry.get("provider") == provider
        and not entry.get("disabled")
        and not entry.get("unavailable")
        and entry.get("auth_index")
    ]


def configured_claude_user_agent():
    try:
        text = PROXY_CONFIG.read_text(encoding="utf-8")
        match = CLAUDE_UA_RE.search(text)
        if match:
            return match.group(1)
    except OSError:
        pass
    return DEFAULT_CLAUDE_UA


def configured_codex_version():
    try:
        target = (BASE / "codex-current").resolve().name
        if re.fullmatch(r"\d+\.\d+\.\d+", target):
            return target
    except OSError:
        pass
    return DEFAULT_CODEX_VERSION


def parse_iso_timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
        return int(datetime.datetime.fromisoformat(normalized).timestamp())
    except ValueError:
        return None


# --- Codex discovery & merge -------------------------------------------------


def codex_version_tuple(slug):
    match = CODEX_SLUG.fullmatch(slug)
    return tuple(int(part) for part in match.group(1).split("."))


def codex_sibling(slug, known, allow_any_family=False):
    """The newest older model of the same family (gpt-6.2-sol -> gpt-6.1-sol)."""
    match = CODEX_SLUG.fullmatch(slug)
    if not match:
        return None
    family = match.group(2)
    older = [
        s
        for s in known
        if CODEX_SLUG.fullmatch(s)
        and CODEX_SLUG.fullmatch(s).group(2) == family
        and codex_version_tuple(s) < codex_version_tuple(slug)
    ]
    if older:
        return max(older, key=codex_version_tuple)
    if not allow_any_family:
        return None
    # Fall back to the newest known Codex gpt-* model only when a brand-new family launches.
    any_gpt = [s for s in known if CODEX_SLUG.fullmatch(s)]
    return max(any_gpt, key=codex_version_tuple, default=None)


MAX_LOCAL_CACHE_AGE_SECONDS = 7 * 86400


def codex_models_from_caches(caches=None, max_age_seconds=None):
    found = {}
    now = time.time()
    for path in CODEX_CACHES if caches is None else caches:
        try:
            if max_age_seconds is not None and (now - path.stat().st_mtime) > max_age_seconds:
                continue
            models = json.loads(path.read_text(encoding="utf-8"))["models"]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if not isinstance(models, list):
            continue
        for model in models:
            if (
                isinstance(model, dict)
                and model.get("visibility") == "list"
                and CODEX_SLUG.fullmatch(model.get("slug", ""))
            ):
                found.setdefault(model["slug"], model)
    return found


def codex_models_from_proxy(auth_files=None, client_version=None):
    """Query OpenAI's live Codex models endpoint via enabled proxy auths."""
    auths = enabled_auths("codex", auth_files=auth_files)
    if not auths:
        return None
    if client_version is None:
        client_version = configured_codex_version()
    found = {}
    any_ok = False
    for auth in auths:
        headers = {
            "Authorization": "Bearer $TOKEN$",
            "User-Agent": f"codex_cli_rs/{client_version}",
            "Accept": "application/json",
        }
        id_token = auth.get("id_token")
        account_id = (
            (id_token.get("chatgpt_account_id") if isinstance(id_token, dict) else None)
            or auth.get("account_id")
            or ""
        )
        if account_id:
            headers["Chatgpt-Account-Id"] = account_id
        resp = management_request(
            "POST",
            "/v0/management/api-call",
            {
                "auth_index": auth["auth_index"],
                "method": "GET",
                "url": f"https://chatgpt.com/backend-api/codex/models?client_version={urllib.parse.quote(client_version)}",
                "header": headers,
            },
        )
        if not isinstance(resp, dict) or resp.get("status_code") != 200:
            continue
        try:
            body = json.loads(resp.get("body", ""))
        except ValueError:
            continue
        models = body.get("models")
        if not isinstance(models, list):
            continue
        any_ok = True
        for model in models:
            if (
                isinstance(model, dict)
                and model.get("visibility") == "list"
                and CODEX_SLUG.fullmatch(model.get("slug", ""))
            ):
                found.setdefault(model["slug"], model)
    return found if any_ok else None


def codex_models(auth_files=None):
    """Newest Codex-listed models, by slug, across live proxy auths and local caches."""
    found = {}
    live = codex_models_from_proxy(auth_files=auth_files)
    if live:
        found.update(live)
    # When live OpenAI discovery succeeded, ignore stale (>7d) local caches so
    # retired models from abandoned ~/.codex/models_cache.json files aren't re-added.
    max_age = MAX_LOCAL_CACHE_AGE_SECONDS if live is not None else None
    for slug, model in codex_models_from_caches(max_age_seconds=max_age).items():
        found.setdefault(slug, model)
    return found, (live is not None or bool(found))


# --- Claude discovery & merge ------------------------------------------------


def claude_version_tuple(slug):
    match = CLAUDE_SLUG.fullmatch(slug)
    if not match:
        return (0,)
    parts = [int(part) for part in match.group(2).split("-")]
    if match.group(3):
        parts.append(int(match.group(3)))
    return tuple(parts)


def claude_family(slug, line=None):
    if isinstance(line, str) and line.strip():
        return line.strip().lower()
    match = CLAUDE_SLUG.fullmatch(slug)
    return match.group(1) if match else None


def claude_sibling(slug, known_ids, line=None):
    family = claude_family(slug, line=line)
    if family:
        same = [
            s
            for s in known_ids
            if claude_family(s) == family
        ]
        if same:
            older = [s for s in same if claude_version_tuple(s) < claude_version_tuple(slug)]
            return max(older, key=claude_version_tuple) if older else max(same, key=claude_version_tuple)
    # Brand-new family (e.g. a new model line): use the newest existing Claude model as template.
    parsed = [s for s in known_ids if CLAUDE_SLUG.fullmatch(s)]
    return max(parsed, key=claude_version_tuple, default=(known_ids[0] if known_ids else None))


def claude_models_from_proxy(auth_files=None):
    """Query Anthropic's live GET /v1/models via an enabled Claude proxy auth."""
    auths = enabled_auths("claude", auth_files=auth_files)
    if not auths:
        return None
    user_agent = configured_claude_user_agent()
    for auth in auths:
        collected = []
        after_id = None
        ok = True
        for _ in range(10):
            url = "https://api.anthropic.com/v1/models?limit=100"
            if after_id:
                url += "&after_id=" + urllib.parse.quote(after_id)
            resp = management_request(
                "POST",
                "/v0/management/api-call",
                {
                    "auth_index": auth["auth_index"],
                    "method": "GET",
                    "url": url,
                    "header": {
                        "Authorization": "Bearer $TOKEN$",
                        "anthropic-version": "2023-06-01",
                        "anthropic-beta": "oauth-2025-04-20",
                        "User-Agent": user_agent,
                    },
                },
            )
            if not isinstance(resp, dict) or resp.get("status_code") != 200:
                ok = False
                break
            try:
                body = json.loads(resp.get("body", ""))
            except ValueError:
                ok = False
                break
            data = body.get("data")
            if not isinstance(data, list):
                ok = False
                break
            collected.extend(m for m in data if isinstance(m, dict) and isinstance(m.get("id"), str))
            if not body.get("has_more") or not body.get("last_id"):
                break
            after_id = body["last_id"]
        if ok and collected:
            active = {}
            for model in collected:
                if model.get("lifecycle") == "retired":
                    continue
                if not model["id"].startswith("claude-"):
                    continue
                active[model["id"]] = model
            return active
    return None


def build_claude_catalog_entry(model, template=None):
    """Build a router-for-me/models Claude entry from Anthropic's /v1/models item."""
    entry = copy.deepcopy(template) if isinstance(template, dict) else {}
    model_id = model["id"]
    created = parse_iso_timestamp(model.get("created_at"))
    if created is None:
        created = max(entry.get("created", 0), int(time.time()) // 86400 * 86400)
    entry["id"] = model_id
    entry["object"] = "model"
    entry["created"] = created
    entry["owned_by"] = "anthropic"
    entry["type"] = "claude"
    entry["display_name"] = model.get("display_name") or model_id
    entry.setdefault("description", f"Anthropic {entry['display_name']} model")
    if isinstance(model.get("max_input_tokens"), int) and model["max_input_tokens"] > 0:
        entry["context_length"] = model["max_input_tokens"]
    if isinstance(model.get("max_tokens"), int) and model["max_tokens"] > 0:
        entry["max_completion_tokens"] = model["max_tokens"]

    caps = model.get("capabilities")
    if isinstance(caps, dict):
        web_search = caps.get("server_tools", {}).get("web_search", {}).get("supported")
        if isinstance(web_search, bool):
            entry["native_capabilities"] = {"web_search": web_search}

        image_in = caps.get("image_input", {}).get("supported")
        if isinstance(image_in, bool):
            entry["supportedInputModalities"] = ["text", "image"] if image_in else ["text"]
        entry.setdefault("supportedOutputModalities", ["text"])

        thinking_cap = caps.get("thinking")
        effort_cap = caps.get("effort")
        if isinstance(thinking_cap, dict) and thinking_cap.get("supported"):
            types = thinking_cap.get("types") if isinstance(thinking_cap.get("types"), dict) else {}
            thinking = {}
            disabled_sup = types.get("disabled", {}).get("supported")
            adaptive_sup = types.get("adaptive", {}).get("supported")
            between_sup = types.get("between_tools", {}).get("supported")
            thinking["zero_allowed"] = bool(disabled_sup) if isinstance(disabled_sup, bool) else False
            thinking["dynamic_allowed"] = bool(adaptive_sup) if isinstance(adaptive_sup, bool) else True
            if between_sup is True:
                thinking["disable_type"] = "between_tools"
            if isinstance(effort_cap, dict) and effort_cap.get("supported"):
                levels = [lvl for lvl in EFFORT_ORDER if effort_cap.get(lvl, {}).get("supported")]
                if levels:
                    thinking["levels"] = levels
            elif isinstance(entry.get("thinking"), dict) and "levels" in entry["thinking"]:
                thinking["levels"] = copy.deepcopy(entry["thinking"]["levels"])
            entry["thinking"] = thinking
        elif isinstance(thinking_cap, dict) and thinking_cap.get("supported") is False:
            entry.pop("thinking", None)

    return entry


# --- Antigravity (Gemini) discovery & merge ----------------------------------


def antigravity_models_from_proxy():
    """Read live Antigravity Gemini models from the local proxy's model definitions.

    Only returns concrete Google-served Gemini variants (skipping bare family
    IDs that have a suffixed concrete variant in the same response, so the
    proxy continues to synthesize bare Gemini families natively from live
    thinking groups).
    """
    resp = management_request("GET", "/v8/management/routing/model-definitions/antigravity")
    if not isinstance(resp, dict) or not isinstance(resp.get("models"), list):
        return None
    raw = [
        m
        for m in resp["models"]
        if isinstance(m, dict)
        and isinstance(m.get("id"), str)
        and m["id"].startswith("gemini-")
    ]
    if not raw:
        return None
    # Identify bare families that have concrete suffixed variants (e.g. gemini-helium-xhigh -> gemini-helium).
    synthesized_bare = set()
    for m in raw:
        mid = m["id"]
        if GEMINI_VARIANT_SUFFIX.search(mid):
            synthesized_bare.add(GEMINI_VARIANT_SUFFIX.sub("", mid))
    concrete = {}
    for m in raw:
        mid = m["id"]
        if mid in synthesized_bare:
            continue
        concrete[mid] = m
    return concrete


def build_antigravity_catalog_entry(model):
    model_id = model["id"]
    entry = {
        "id": model_id,
        "object": "model",
        "owned_by": "antigravity",
        "type": "antigravity",
        "display_name": model.get("display_name") or model_id,
        "name": model_id,
        "description": model.get("description") or model.get("display_name") or model_id,
    }
    for key in (
        "context_length",
        "max_completion_tokens",
        "thinking",
        "native_capabilities",
        "supportedInputModalities",
        "supportedOutputModalities",
    ):
        if key in model and model[key] is not None:
            entry[key] = copy.deepcopy(model[key])
    entry.setdefault("supportedInputModalities", ["text", "image"])
    entry.setdefault("supportedOutputModalities", ["text"])
    return entry


# --- Merging & preservation --------------------------------------------------


def preserve_missing(entries, previous_entries, predicate, label, added):
    """When live discovery failed, keep previously merged entries so outages never drop routes."""
    if not isinstance(entries, list) or not isinstance(previous_entries, list):
        return
    ids = {entry.get("id") for entry in entries if isinstance(entry, dict)}
    for prev in previous_entries:
        if not isinstance(prev, dict):
            continue
        mid = prev.get("id")
        if not mid or mid in ids or not predicate(mid):
            continue
        entries.append(copy.deepcopy(prev))
        ids.add(mid)
        added.append(f"{label}/{mid}(preserved)")


def merge_general(catalog, codex_found, claude_found=None, antigravity_found=None, previous=None, codex_ok=True):
    added = []
    # 1. Codex
    if codex_ok:
        known_codex_families = {
            CODEX_SLUG.fullmatch(entry.get("id", "")).group(2)
            for provider, entries in catalog.items()
            if provider.startswith("codex-") and isinstance(entries, list)
            for entry in entries
            if isinstance(entry, dict) and CODEX_SLUG.fullmatch(entry.get("id", ""))
        }
        for slug, source in sorted(codex_found.items(), key=lambda item: codex_version_tuple(item[0])):
            match = CODEX_SLUG.fullmatch(slug)
            if not match:
                continue
            brand_new_family = match.group(2) not in known_codex_families
            for provider, entries in catalog.items():
                if not provider.startswith("codex-") or not isinstance(entries, list):
                    continue
                ids = [entry.get("id") for entry in entries]
                if slug in ids:
                    continue
                allow_any = brand_new_family and provider != "codex-free"
                base_id = codex_sibling(slug, ids, allow_any_family=allow_any)
                if base_id is None:
                    continue
                entry = copy.deepcopy(entries[ids.index(base_id)])
                entry.update(
                    id=slug,
                    created=int(time.time()) // 86400 * 86400,
                    display_name=source.get("display_name", slug).replace("-", " "),
                    description=source.get("description", entry.get("description", "")),
                )
                entries.insert(ids.index(base_id), entry)
                added.append(f"{provider}/{slug}")
    elif isinstance(previous, dict):
        for provider, entries in catalog.items():
            if provider.startswith("codex-") and isinstance(entries, list):
                preserve_missing(entries, previous.get(provider), lambda mid: bool(CODEX_SLUG.fullmatch(mid)), provider, added)

    # 2. Claude
    claude_entries = catalog.get("claude")
    if isinstance(claude_entries, list):
        if claude_found is not None:
            for slug, model in sorted(
                claude_found.items(),
                key=lambda item: (parse_iso_timestamp(item[1].get("created_at")) or 0, item[0]),
            ):
                ids = [entry.get("id") for entry in claude_entries]
                if slug in ids:
                    continue
                base_id = claude_sibling(slug, ids, line=model.get("line"))
                template = claude_entries[ids.index(base_id)] if base_id in ids else None
                entry = build_claude_catalog_entry(model, template=template)
                insert_at = (ids.index(base_id) + 1) if base_id in ids else 0
                claude_entries.insert(insert_at, entry)
                added.append(f"claude/{slug}")
        elif isinstance(previous, dict):
            preserve_missing(
                claude_entries,
                previous.get("claude"),
                lambda mid: mid.startswith("claude-"),
                "claude",
                added,
            )

    # 3. Antigravity (Gemini)
    agy_entries = catalog.get("antigravity")
    if isinstance(agy_entries, list):
        if antigravity_found is not None:
            ids = {entry.get("id") for entry in agy_entries if isinstance(entry, dict)}
            for slug in sorted(antigravity_found):
                if slug in ids:
                    continue
                agy_entries.append(build_antigravity_catalog_entry(antigravity_found[slug]))
                ids.add(slug)
                added.append(f"antigravity/{slug}")
        elif isinstance(previous, dict):
            preserve_missing(
                agy_entries,
                previous.get("antigravity"),
                lambda mid: mid.startswith("gemini-"),
                "antigravity",
                added,
            )

    return added


def merge_codex_client(catalog, new, previous=None, codex_ok=True):
    models = catalog["models"]
    slugs = [model.get("slug") for model in models]
    added = []
    if codex_ok:
        for slug, source in new.items():
            if slug in slugs:
                continue
            base_id = codex_sibling(slug, slugs, allow_any_family=True)
            if base_id is None:
                continue
            # Start from the older sibling so fields a Codex cache omits (for example
            # base_instructions) stay valid, then take the new model's own values.
            entry = copy.deepcopy(models[slugs.index(base_id)])
            entry.update({key: copy.deepcopy(source[key]) for key in entry if key in source})
            models.append(entry)
            slugs.append(slug)
            added.append(slug)
        if added:
            # Follow Codex's own ordering so the newest models are listed first.
            for model in models:
                if model.get("slug") in new and "priority" in new[model["slug"]]:
                    model["priority"] = new[model["slug"]]["priority"]
            models.sort(key=lambda model: model.get("priority", 1 << 30))
    elif isinstance(previous, dict) and isinstance(previous.get("models"), list):
        known = set(slugs)
        for prev in previous["models"]:
            slug = prev.get("slug") if isinstance(prev, dict) else None
            if slug and slug not in known and CODEX_SLUG.fullmatch(slug):
                models.append(copy.deepcopy(prev))
                known.add(slug)
                added.append(f"{slug}(preserved)")
    return added


def write(name, data):
    OUT.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = OUT / name
    text = json.dumps(data, indent=2) + "\n"
    try:
        if target.read_text(encoding="utf-8") == text:
            return False
    except OSError:
        pass
    handle, temporary = tempfile.mkstemp(dir=OUT, prefix="." + name)
    with os.fdopen(handle, "w", encoding="utf-8") as output:
        output.write(text)
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)
    return True


def latest_models(catalog, count=3):
    """The newest coding models per app, for the job's log line."""
    def ids(match):
        return {
            entry["id"]
            for provider, entries in catalog.items()
            if match(provider) and isinstance(entries, list)
            for entry in entries
            if isinstance(entry, dict) and isinstance(entry.get("id"), str)
        }

    created = {e["id"]: e.get("created") or 0 for e in catalog.get("claude") or [] if isinstance(e, dict) and e.get("id")}
    gemini = {
        GEMINI_VARIANT_SUFFIX.sub("", mid)
        for mid in ids(lambda p: p == "antigravity")
        if re.match(r"gemini-\d", mid) and not re.search(r"image|banana|tiered|sonar", mid)
    }
    newest = {
        "Codex": sorted((s for s in ids(lambda p: p.startswith("codex-")) if CODEX_SLUG.fullmatch(s)),
                        key=lambda s: (codex_version_tuple(s), s), reverse=True),
        "Claude": sorted(created, key=lambda s: (created[s], s), reverse=True),
        "Gemini": sorted(gemini, key=lambda s: (tuple(int(n) for n in re.match(r"gemini-(\d+(?:\.\d+)?)", s).group(1).split(".")), s),
                         reverse=True),
    }
    return "Latest models: " + "; ".join(f"{app} {', '.join(found[:count]) or 'none'}" for app, found in newest.items())


def refresh_proxy_catalogs():
    """Tell the running proxy to reload local catalog files immediately."""
    resp = management_request("POST", "/v8/management/routing/model-definitions/refresh")
    return isinstance(resp, dict) and resp.get("ok") is True


def main():
    auth_resp = management_request("GET", "/v0/management/auth-files")
    auth_files = auth_resp.get("files") if isinstance(auth_resp, dict) else None

    new_codex, codex_ok = codex_models(auth_files=auth_files)
    new_claude = claude_models_from_proxy(auth_files=auth_files)
    new_antigravity = antigravity_models_from_proxy()

    failures = 0
    any_changed = False

    general_catalog = fetch("models.json")
    if general_catalog is None:
        failures += 1
        print("models.json: upstream unavailable; keeping the last local copy")
    else:
        prev_general = read_local_catalog("models.json")
        added = merge_general(
            general_catalog,
            new_codex,
            claude_found=new_claude,
            antigravity_found=new_antigravity,
            previous=prev_general,
            codex_ok=codex_ok,
        )
        changed = write("models.json", general_catalog)
        any_changed = any_changed or changed
        print(f"models.json: {'updated' if changed else 'unchanged'}; added {', '.join(added) or 'nothing'}")

    codex_catalog = fetch("codex_client_models.json")
    if codex_catalog is None:
        failures += 1
        print("codex_client_models.json: upstream unavailable; keeping the last local copy")
    else:
        prev_codex = read_local_catalog("codex_client_models.json")
        added = merge_codex_client(codex_catalog, new_codex, previous=prev_codex, codex_ok=codex_ok)
        changed = write("codex_client_models.json", codex_catalog)
        any_changed = any_changed or changed
        print(f"codex_client_models.json: {'updated' if changed else 'unchanged'}; added {', '.join(added) or 'nothing'}")

    if any_changed:
        refreshed = refresh_proxy_catalogs()
        print(f"proxy catalog refresh: {'ok' if refreshed else 'skipped (will reload on schedule)'}")

    current = read_local_catalog("models.json")
    if current:
        print(latest_models(current))

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

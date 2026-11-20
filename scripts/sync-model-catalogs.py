#!/usr/bin/env python3
"""Keep the proxy's model catalogs current when the upstream catalog lags OpenAI.

The proxy normally reads router-for-me/models from GitHub. New Codex models
(for example gpt-6.2-sol and gpt-6.2-astra) reach Codex's own model list
(~/.codex/models_cache.json, fetched by the personal Codex CLI) before they
reach that catalog. This script writes local copies of the upstream catalogs
with any listed Codex models that are missing added, and the proxy reads those
copies (guarded-config.yaml: models.catalog / models.codex-catalog).

When upstream catches up, the merge adds nothing and the copies equal upstream.
If upstream cannot be fetched, the last good local copy is kept.
"""
import copy
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
import urllib.request

BASE = Path.home() / ".local/share/cliproxy-hub"
OUT = BASE / "catalogs"
UPSTREAM = "https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/"
FALLBACK = "https://models.router-for.me/"
CODEX_CACHES = [Path.home() / ".codex/models_cache.json",
                Path.home() / ".dittodub-provider-hub/codex/models_cache.json"]
SLUG = re.compile(r"gpt-(\d+(?:\.\d+)?)-([a-z]+)")


def fetch(name):
    for base in (UPSTREAM, FALLBACK):
        try:
            with urllib.request.urlopen(base + name, timeout=30) as response:
                return json.load(response)
        except (OSError, ValueError):
            continue
    return None


def codex_models():
    """Newest Codex-listed models, by slug, across the available caches."""
    found = {}
    for path in CODEX_CACHES:
        try:
            models = json.loads(path.read_text(encoding="utf-8"))["models"]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        for model in models:
            if isinstance(model, dict) and model.get("visibility") == "list" and SLUG.fullmatch(model.get("slug", "")):
                found.setdefault(model["slug"], model)
    return found


def version(slug):
    return tuple(int(part) for part in SLUG.fullmatch(slug).group(1).split("."))


def sibling(slug, known):
    """The newest older model of the same family (gpt-6.2-sol -> gpt-6.1-sol)."""
    family = SLUG.fullmatch(slug).group(2)
    older = [s for s in known if SLUG.fullmatch(s) and SLUG.fullmatch(s).group(2) == family
             and version(s) < version(slug)]
    return max(older, key=version, default=None)


def merge_general(catalog, new):
    added = []
    for slug, source in sorted(new.items(), key=lambda item: version(item[0])):
        for provider, entries in catalog.items():
            if not provider.startswith("codex-") or not isinstance(entries, list):
                continue
            ids = [entry.get("id") for entry in entries]
            if slug in ids:
                continue
            base_id = sibling(slug, ids)
            if base_id is None:
                continue
            entry = copy.deepcopy(entries[ids.index(base_id)])
            entry.update(id=slug, created=int(time.time()) // 86400 * 86400,
                         display_name=source.get("display_name", slug).replace("-", " "),
                         description=source.get("description", entry.get("description", "")))
            entries.insert(ids.index(base_id), entry)
            added.append(f"{provider}/{slug}")
    return added


def merge_codex_client(catalog, new):
    models = catalog["models"]
    slugs = [model.get("slug") for model in models]
    added = []
    for slug, source in new.items():
        if slug in slugs:
            continue
        base_id = sibling(slug, slugs)
        if base_id is None:
            continue
        keys = models[slugs.index(base_id)].keys()
        models.append({key: copy.deepcopy(source[key]) for key in keys if key in source})
        added.append(slug)
    if added:
        # Follow Codex's own ordering so the newest models are listed first.
        for model in models:
            if model.get("slug") in new and "priority" in new[model["slug"]]:
                model["priority"] = new[model["slug"]]["priority"]
        models.sort(key=lambda model: model.get("priority", 1 << 30))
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


def main():
    new = codex_models()
    failures = 0
    for name, merge in (("models.json", merge_general), ("codex_client_models.json", merge_codex_client)):
        catalog = fetch(name)
        if catalog is None:
            failures += 1
            print(f"{name}: upstream unavailable; keeping the last local copy")
            continue
        added = merge(catalog, new)
        changed = write(name, catalog)
        print(f"{name}: {'updated' if changed else 'unchanged'}; added {', '.join(added) or 'nothing'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

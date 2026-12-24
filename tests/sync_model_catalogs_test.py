#!/usr/bin/env python3
"""Tests for live Claude, Codex, and Antigravity model catalog syncing."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("sync_model_catalogs", ROOT / "scripts/sync-model-catalogs.py")
SYNC = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SYNC)


def sample_upstream_general():
    return {
        "claude": [
            {
                "id": "claude-opus-5-5",
                "object": "model",
                "created": 1790035200,
                "owned_by": "anthropic",
                "type": "claude",
                "display_name": "Claude Opus 5.5",
                "description": "Latest premium model",
                "context_length": 1000000,
                "max_completion_tokens": 128000,
                "native_capabilities": {"web_search": True},
                "thinking": {
                    "zero_allowed": False,
                    "dynamic_allowed": True,
                    "levels": ["low", "medium", "high", "xhigh", "max"],
                },
                "supportedInputModalities": ["text", "image"],
                "supportedOutputModalities": ["text"],
            },
            {
                "id": "claude-sonnet-5-5",
                "object": "model",
                "created": 1790553600,
                "owned_by": "anthropic",
                "type": "claude",
                "display_name": "Claude Sonnet 5.5",
                "description": "Agentic Sonnet model",
                "context_length": 1000000,
                "max_completion_tokens": 128000,
                "native_capabilities": {"web_search": True},
                "thinking": {
                    "zero_allowed": True,
                    "dynamic_allowed": True,
                    "disable_type": "between_tools",
                    "levels": ["low", "medium", "high", "xhigh", "max"],
                },
                "supportedInputModalities": ["text", "image"],
                "supportedOutputModalities": ["text"],
            },
        ],
        "codex-pro": [
            {
                "id": "gpt-6.3-astra",
                "object": "model",
                "created": 1790000000,
                "owned_by": "openai",
                "type": "codex",
                "display_name": "gpt 6.3 astra",
                "description": "Codex Astra",
            }
        ],
        "antigravity": [
            {
                "id": "gemini-4-neon-xhigh",
                "object": "model",
                "owned_by": "antigravity",
                "type": "antigravity",
                "display_name": "Gemini 4 Neon",
                "name": "gemini-4-neon-xhigh",
                "description": "Gemini 4 Neon",
                "context_length": 1048576,
                "max_completion_tokens": 65536,
                "supportedInputModalities": ["text", "image"],
                "supportedOutputModalities": ["text"],
            }
        ],
    }


def sample_anthropic_model(model_id, display_name, line, disabled_thinking=False, between_tools=False):
    return {
        "type": "model",
        "id": model_id,
        "display_name": display_name,
        "created_at": "2026-12-21T00:00:00Z",
        "line": line,
        "max_input_tokens": 1000000,
        "max_tokens": 128000,
        "lifecycle": "active",
        "capabilities": {
            "effort": {
                "supported": True,
                "low": {"supported": True},
                "medium": {"supported": True},
                "high": {"supported": True},
                "xhigh": {"supported": True},
                "max": {"supported": True},
            },
            "image_input": {"supported": True},
            "server_tools": {"supported": True, "web_search": {"supported": True}},
            "thinking": {
                "supported": True,
                "types": {
                    "adaptive": {"supported": True},
                    "disabled": {"supported": disabled_thinking},
                    "between_tools": {"supported": between_tools},
                },
            },
        },
    }


class SyncModelCatalogsTests(unittest.TestCase):
    def test_claude_live_merge_adds_new_versions_and_new_family(self):
        catalog = sample_upstream_general()
        claude_live = {
            "claude-opus-5-5": sample_anthropic_model("claude-opus-5-5", "Duplicate Opus", "opus"),
            "claude-opus-5-6": sample_anthropic_model("claude-opus-5-6", "Claude Opus 5.6", "opus"),
            "claude-sonnet-5-6": sample_anthropic_model(
                "claude-sonnet-5-6", "Claude Sonnet 5.6", "sonnet", disabled_thinking=False, between_tools=False
            ),
            "claude-mythos-6": sample_anthropic_model("claude-mythos-6", "Claude Mythos 6", "mythos"),
        }

        added = SYNC.merge_general(catalog, {}, claude_found=claude_live, antigravity_found={})
        self.assertEqual(
            set(added),
            {"claude/claude-opus-5-6", "claude/claude-sonnet-5-6", "claude/claude-mythos-6"},
        )

        by_id = {m["id"]: m for m in catalog["claude"]}
        # Upstream entry wins for claude-opus-5-5.
        self.assertEqual(by_id["claude-opus-5-5"]["display_name"], "Claude Opus 5.5")
        # New Sonnet 5.6 uses live capabilities (no stale disable_type from 5.5).
        self.assertFalse(by_id["claude-sonnet-5-6"]["thinking"]["zero_allowed"])
        self.assertNotIn("disable_type", by_id["claude-sonnet-5-6"]["thinking"])
        self.assertEqual(
            by_id["claude-sonnet-5-6"]["thinking"]["levels"],
            ["low", "medium", "high", "xhigh", "max"],
        )
        # New family line works too.
        self.assertEqual(by_id["claude-mythos-6"]["display_name"], "Claude Mythos 6")
        self.assertEqual(by_id["claude-mythos-6"]["context_length"], 1000000)

    def test_claude_proxy_discovery_paginates_and_skips_retired(self):
        auths = [{"provider": "claude", "auth_index": "idx1", "disabled": False, "unavailable": False}]
        page1 = {
            "status_code": 200,
            "body": json.dumps(
                {
                    "data": [
                        sample_anthropic_model("claude-opus-5-7", "Claude Opus 5.7", "opus"),
                        {"id": "claude-old-1", "lifecycle": "retired"},
                    ],
                    "has_more": True,
                    "last_id": "claude-old-1",
                }
            ),
        }
        page2 = {
            "status_code": 200,
            "body": json.dumps(
                {
                    "data": [sample_anthropic_model("claude-sonnet-5-7", "Claude Sonnet 5.7", "sonnet")],
                    "has_more": False,
                }
            ),
        }
        with mock.patch.object(SYNC, "management_request", side_effect=[page1, page2]):
            found = SYNC.claude_models_from_proxy(auth_files=auths)
        self.assertEqual(set(found.keys()), {"claude-opus-5-7", "claude-sonnet-5-7"})

    def test_antigravity_discovery_keeps_concrete_variants_and_skips_bare_families(self):
        proxy_resp = {
            "channel": "antigravity",
            "models": [
                {"id": "claude-opus-5-5-high", "display_name": "Claude"},
                {"id": "tab_flash_lite_preview", "display_name": "Tab"},
                {
                    "id": "gemini-helium",
                    "display_name": "Gemini Helium",
                    "context_length": 1048576,
                    "max_completion_tokens": 262144,
                    "thinking": {"levels": ["low", "medium", "high", "xhigh"]},
                },
                {
                    "id": "gemini-helium-xhigh",
                    "display_name": "Gemini Helium (XHigh)",
                    "context_length": 1048576,
                    "max_completion_tokens": 262144,
                    "thinking": {"levels": ["xhigh"]},
                },
                {
                    "id": "gemini-helium-high",
                    "display_name": "Gemini Helium (High)",
                    "context_length": 1048576,
                    "max_completion_tokens": 262144,
                    "thinking": {"levels": ["high"]},
                },
                {
                    "id": "gemini-5-flash",
                    "display_name": "Gemini 5 Flash",
                    "context_length": 1048576,
                    "max_completion_tokens": 65536,
                },
            ],
        }
        with mock.patch.object(SYNC, "management_request", return_value=proxy_resp):
            found = SYNC.antigravity_models_from_proxy()
        # Bare synthesized family "gemini-helium" is excluded; concrete variants and standalone "gemini-5-flash" are kept.
        self.assertEqual(set(found.keys()), {"gemini-helium-xhigh", "gemini-helium-high", "gemini-5-flash"})

        catalog = sample_upstream_general()
        added = SYNC.merge_general(catalog, {}, claude_found={}, antigravity_found=found)
        self.assertEqual(
            set(added),
            {"antigravity/gemini-helium-xhigh", "antigravity/gemini-helium-high", "antigravity/gemini-5-flash"},
        )
        by_id = {m["id"]: m for m in catalog["antigravity"]}
        self.assertEqual(by_id["gemini-helium-xhigh"]["max_completion_tokens"], 262144)
        self.assertEqual(by_id["gemini-helium-xhigh"]["owned_by"], "antigravity")

    def test_codex_live_merge_handles_new_version_and_new_family(self):
        catalog = sample_upstream_general()
        catalog["codex-free"] = [
            {"id": "gpt-6.1-terra", "object": "model", "created": 1790000000, "owned_by": "openai", "type": "codex"}
        ]
        codex_live = {
            "gpt-6.4-astra": {"slug": "gpt-6.4-astra", "display_name": "gpt-6.4-astra", "description": "Next Astra"},
            "gpt-7.0-nova-mini": {
                "slug": "gpt-7.0-nova-mini",
                "display_name": "gpt-7.0-nova-mini",
                "description": "Brand new Codex family",
            },
        }
        added = SYNC.merge_general(catalog, codex_live, claude_found={}, antigravity_found={})
        # codex-free keeps its tier boundary (no paid-only astra or brand-new pro families).
        self.assertEqual(set(added), {"codex-pro/gpt-6.4-astra", "codex-pro/gpt-7.0-nova-mini"})

    def test_preserves_previous_merged_models_when_live_discovery_is_unavailable(self):
        upstream = sample_upstream_general()
        previous = copy.deepcopy(upstream)
        previous["claude"].append(
            SYNC.build_claude_catalog_entry(sample_anthropic_model("claude-opus-5-6", "Claude Opus 5.6", "opus"))
        )
        previous["antigravity"].append(
            SYNC.build_antigravity_catalog_entry({"id": "gemini-helium-xhigh", "display_name": "Gemini Helium (XHigh)"})
        )
        previous["codex-pro"].append({"id": "gpt-6.4-astra", "object": "model", "owned_by": "openai", "type": "codex"})

        added = SYNC.merge_general(
            upstream,
            {},
            claude_found=None,
            antigravity_found=None,
            previous=previous,
            codex_ok=False,
        )
        self.assertEqual(
            set(added),
            {
                "claude/claude-opus-5-6(preserved)",
                "antigravity/gemini-helium-xhigh(preserved)",
                "codex-pro/gpt-6.4-astra(preserved)",
            },
        )

    def test_stale_local_codex_cache_is_skipped_when_live_discovery_succeeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            stale = Path(tmp) / "models_cache.json"
            stale.write_text(
                json.dumps({"models": [{"slug": "gpt-5.3-codex-spark", "visibility": "list"}]}),
                encoding="utf-8",
            )
            old_ts = 1000000000
            import os
            os.utime(stale, (old_ts, old_ts))
            self.assertEqual(SYNC.codex_models_from_caches([stale], max_age_seconds=7 * 86400), {})
            self.assertIn("gpt-5.3-codex-spark", SYNC.codex_models_from_caches([stale], max_age_seconds=None))

    def test_main_triggers_proxy_refresh_only_when_catalog_changes(self):
        upstream_general = sample_upstream_general()
        upstream_codex = {"models": [{"slug": "gpt-6.3-astra", "priority": 1, "display_name": "gpt-6.3-astra"}]}
        claude_live = {"claude-opus-5-6": sample_anthropic_model("claude-opus-5-6", "Claude Opus 5.6", "opus")}

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp)
            with mock.patch.object(SYNC, "OUT", out_dir), \
                mock.patch.object(SYNC, "management_request", return_value={"files": []}), \
                mock.patch.object(SYNC, "codex_models", return_value=({}, True)), \
                mock.patch.object(SYNC, "claude_models_from_proxy", return_value=claude_live), \
                mock.patch.object(SYNC, "antigravity_models_from_proxy", return_value={}), \
                mock.patch.object(
                    SYNC,
                    "fetch",
                    side_effect=lambda name: copy.deepcopy(
                        upstream_general if name == "models.json" else upstream_codex
                    ),
                ), \
                mock.patch.object(SYNC, "refresh_proxy_catalogs", return_value=True) as refresh_mock:
                self.assertEqual(SYNC.main(), 0)
                self.assertEqual(refresh_mock.call_count, 1)
                # Second identical run should be unchanged and skip proxy refresh.
                self.assertEqual(SYNC.main(), 0)
                self.assertEqual(refresh_mock.call_count, 1)


if __name__ == "__main__":
    unittest.main()

"""Deterministic performance and memory baseline measurements (non-flaky assertions)."""

from __future__ import annotations

import time
import tracemalloc
import unittest
from pathlib import Path

from python_backend.models.base import GenerationOptions
from python_backend.models.composition import CompositionEngine
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


class PerformanceBaselineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.model = ModelLoader(MODELS_DIR).load("human")
        cls.registry = PluginRegistry()
        cls.registry.register_family(HumanFamilyPlugin())

    def test_generation_timing_memory_and_cache_hit_miss(self) -> None:
        engine = CompositionEngine(self.registry)
        defaults = self.model.default_values()
        matrix = [
            ("low", False),
            ("low", True),
            ("medium", False),
            ("medium", True),
            ("high", False),
            ("high", True),
        ]

        # Timing pass without tracemalloc overhead
        for res, inc_body in matrix:
            opts = GenerationOptions(
                resolution=res,
                enabled_components=("head", "body") if inc_body else ("head",),
                include_body=inc_body,
            )
            t0 = time.perf_counter()
            out = engine.generate(self.model, defaults, opts, use_cache=False)
            miss_ms = (time.perf_counter() - t0) * 1000.0
            self.assertGreater(out.vertex_count, 0)
            self.assertGreater(out.triangle_count, 0)
            print(
                f"[PERF] {res}_{'full' if inc_body else 'head'}: "
                f"miss={miss_ms:.1f}ms verts={out.vertex_count} tris={out.triangle_count}"
            )

        # Dedicated cache miss vs hit pass
        low_full = GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True)
        t0 = time.perf_counter()
        r_miss = engine.generate(self.model, defaults, low_full, use_cache=True)
        t_miss = (time.perf_counter() - t0) * 1000.0
        t1 = time.perf_counter()
        r_hit = engine.generate(self.model, defaults, low_full, use_cache=True)
        t_hit = (time.perf_counter() - t1) * 1000.0
        self.assertEqual(sorted(r_miss.cache_misses), ["body", "head"])
        self.assertEqual(sorted(r_hit.cache_hits), ["body", "head"])
        self.assertEqual(r_hit.cache_misses, [])
        print(f"[PERF] cache_low_full: miss={t_miss:.1f}ms hit={t_hit:.2f}ms")

        # Dedicated peak memory pass via tracemalloc (low_full only to keep routine test runs fast;
        # medium/high figures are recorded in docs/project/REGRESSION_BASELINE.md)
        for res, inc_body in [("low", True)]:
            opts = GenerationOptions(
                resolution=res,
                enabled_components=("head", "body"),
                include_body=inc_body,
            )
            tracemalloc.start()
            engine.generate(self.model, defaults, opts, use_cache=False)
            _, peak_bytes = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            peak_mb = peak_bytes / (1024.0 * 1024.0)
            self.assertGreater(peak_mb, 0.0)
            print(f"[MEM] {res}_full: peak={peak_mb:.2f}MiB")


if __name__ == "__main__":
    unittest.main()

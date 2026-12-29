"""Tests for ANAT-224D.1 read-only parameter dependency analysis and usage reporting."""

from __future__ import annotations

import hashlib
import json
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, Tuple
from urllib import error as urlerror
from urllib import request as urlrequest

from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.schemas.model_schema import (
    ORIGIN_USER_DEFINED,
    ComponentDescriptor,
    CoordinateSystemSpec,
    MigrationSpec,
    ModelDefinition,
    ModelPreset,
)
from python_backend.schemas.parameter_schema import (
    CategoryDefinition,
    ParameterDefinition,
)
from python_backend.server import AnatomiaHTTPServer, build_default_router
from python_backend.services.draft_service import ParameterNotFoundError
from python_backend.services.parameter_dependencies import (
    ParameterDependencyService,
    analyze_parameter_dependencies,
)
from python_backend.services.preset_service import PresetService


_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snapshot: Dict[str, str] = {}
    for path in sorted(directory.rglob("*")):
        if path.is_file():
            rel = str(path.relative_to(directory))
            snapshot[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return snapshot


def _http_get_json(url: str) -> Tuple[int, Dict[str, Any]]:
    req = urlrequest.Request(url, method="GET")
    try:
        with urlrequest.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urlerror.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def _make_synthetic_draft_model(
    *,
    model_id: str = "quadruped_draft",
    origin: str = ORIGIN_USER_DEFINED,
    status: str = "draft",
    parameters: Dict[str, ParameterDefinition] | None = None,
    components: Dict[str, ComponentDescriptor] | None = None,
    anatomy: Dict[str, Any] | None = None,
    presets: list[ModelPreset] | None = None,
    migrations: list[MigrationSpec] | None = None,
) -> ModelDefinition:
    default_components = components or {
        "torso": ComponentDescriptor(
            id="torso",
            label="Torso",
            plugin="quadruped_torso",
            parameter_groups=("body",),
        ),
        "tail": ComponentDescriptor(
            id="tail",
            label="Tail",
            plugin="quadruped_tail",
            optional=True,
            dependencies=("torso",),
            parameter_groups=("appendages",),
            toggle_key="enableTail",
        ),
    }
    default_params = parameters or {
        "spineLength": ParameterDefinition(
            id="spineLength",
            type="float",
            scope="component",
            default=1.0,
            category="torso",
            label="Spine Length",
            group="body",
            component="torso",
            affects_components=("torso",),
            min_value=0.5,
            max_value=2.0,
            step=0.05,
            binding_status="bound",
        ),
        "enableTail": ParameterDefinition(
            id="enableTail",
            type="boolean",
            scope="component",
            default=True,
            category="appendages",
            label="Enable Tail",
            group="appendages",
            component="tail",
            affects_components=(),
            binding_status="unbound",
        ),
        "tailCurl": ParameterDefinition(
            id="tailCurl",
            type="float",
            scope="component",
            default=0.25,
            category="appendages",
            label="Tail Curl",
            group="appendages",
            component="tail",
            affects_components=(),
            min_value=-1.0,
            max_value=1.0,
            step=0.05,
            visible_when={"parameter": "enableTail", "equals": True},
            dependencies=("spineLength",),
            binding_status="unbound",
        ),
        "mapDrivenFlag": ParameterDefinition(
            id="mapDrivenFlag",
            type="boolean",
            scope="global",
            default=False,
            category="torso",
            label="Map Driven Flag",
            group="body",
            component=None,
            affects_components=(),
            binding_status="unbound",
        ),
        "mapDependentSlider": ParameterDefinition(
            id="mapDependentSlider",
            type="float",
            scope="global",
            default=0.0,
            category="torso",
            label="Map Dependent Slider",
            group="body",
            component=None,
            affects_components=(),
            min_value=0.0,
            max_value=1.0,
            step=0.1,
            visible_when={"mapDrivenFlag": True},
            binding_status="unbound",
        ),
        "unusedDraftParam": ParameterDefinition(
            id="unusedDraftParam",
            type="string",
            scope="global",
            default="notes",
            category="torso",
            label="Unused Draft Param",
            group="body",
            component=None,
            affects_components=(),
            binding_status="unbound",
        ),
        "migratedParam": ParameterDefinition(
            id="migratedParam",
            type="float",
            scope="global",
            default=0.5,
            category="torso",
            label="Migrated Param",
            group="body",
            component=None,
            affects_components=(),
            min_value=0.0,
            max_value=1.0,
            step=0.1,
            binding_status="unbound",
        ),
        "unboundWithAffects": ParameterDefinition(
            id="unboundWithAffects",
            type="float",
            scope="component",
            default=0.0,
            category="torso",
            label="Unbound With Affects",
            group="body",
            component="torso",
            affects_components=("torso",),
            min_value=0.0,
            max_value=1.0,
            step=0.1,
            binding_status="unbound",
        ),
    }

    return ModelDefinition(
        schema_version="1.0",
        model_id=model_id,
        model_version="1.0.0",
        family="quadruped",
        label="Quadruped Draft",
        description="Synthetic model-independent test draft",
        plugin="quadruped",
        coordinate_system=CoordinateSystemSpec(),
        capabilities={},
        resolutions={"preview": {"segments": 16}},
        modes=[],
        categories=[
            CategoryDefinition(id="torso", label="Torso", group="body", order=0, component="torso"),
            CategoryDefinition(id="appendages", label="Appendages", group="appendages", order=1, component="tail"),
        ],
        parameters=default_params,
        components=default_components,
        anatomy=anatomy
        if anatomy is not None
        else {
            "derivedQuadrupedMetrics": {
                "base_span": "spineLength * 2.0",
                "stride_reach": "base_span * 1.15",
                "step_cadence": "stride_reach + 0.5",
                "unused_const": "3.14",
            },
            "metadataNotes": {
                "title": "Spine Length Reference",
                "badSyntax": "not a valid + * expr",
            },
        },
        profiles={},
        materials={},
        presets=presets
        if presets is not None
        else [
            ModelPreset(
                id="hound",
                model_id=model_id,
                model_version="1.0.0",
                name="Hound",
                subtitle="Built-in quadruped preset",
                values={"spineLength": 1.35},
                custom=False,
            )
        ],
        migrations=migrations
        if migrations is not None
        else [
            MigrationSpec(
                from_version="0.9.0",
                to_version="1.0.0",
                renames={"oldMigrated": "migratedParam"},
                removed=("legacyRemoved",),
                defaults={"migratedParam": 0.4},
            )
        ],
        status=status,
        origin=origin,
        draft_id=model_id if origin == ORIGIN_USER_DEFINED else None,
        manifest_revision="a" * 64,
        model_revision="b" * 64,
    )


class ParameterDependencyAnalysisTests(unittest.TestCase):
    def test_packaged_human_bound_parameter_with_direct_and_transitive_expressions(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        model = loader.load("human")

        report = analyze_parameter_dependencies(model, "headScaleY")

        self.assertTrue(report["readOnlyAnalysis"])
        self.assertEqual(report["model"]["modelId"], "human")
        self.assertEqual(report["model"]["origin"], "packaged")
        self.assertFalse(report["model"]["isDraft"])
        self.assertEqual(report["parameter"]["id"], "headScaleY")
        self.assertEqual(report["bindingStatus"], "bound")

        # Direct expression: head_sy; transitive expressions include crown_y, brow_y, eye_y, nose_top_y, ear_top_y, etc.
        expr_by_metric = {e["metric"]: e for e in report["referencingExpressions"]}
        self.assertIn("head_sy", expr_by_metric)
        self.assertEqual(expr_by_metric["head_sy"]["referenceType"], "direct")
        self.assertEqual(expr_by_metric["head_sy"]["via"], [])

        self.assertIn("brow_y", expr_by_metric)
        self.assertEqual(expr_by_metric["brow_y"]["referenceType"], "transitive")
        self.assertEqual(expr_by_metric["brow_y"]["via"], ["head_sy"])

        self.assertIn("ear_top_y", expr_by_metric)
        self.assertEqual(expr_by_metric["ear_top_y"]["referenceType"], "transitive")
        self.assertEqual(expr_by_metric["ear_top_y"]["via"], ["brow_y", "head_sy"])

        self.assertEqual(report["counts"]["directExpressions"], 1)
        self.assertGreater(report["counts"]["transitiveExpressions"], 5)

        # Component dependencies include head and downstream head components (e.g. eyes/eyebrows/eyelashes)
        comp_ids = {c["componentId"] for c in report["componentDependencies"]}
        self.assertIn("head", comp_ids)
        self.assertTrue(
            any(c["relationship"] == "downstream_component" for c in report["componentDependencies"])
        )

        # Deletion safety must be strictly blocked
        safety = report["deletionSafety"]
        self.assertFalse(safety["potentiallySafeToDelete"])
        self.assertEqual(safety["safetyStatus"], "blocked")
        blocker_codes = {b["code"] for b in safety["blockingReasons"]}
        self.assertIn("read_only_model", blocker_codes)
        self.assertIn("bound_parameter", blocker_codes)
        self.assertIn("referenced_by_expression", blocker_codes)

    def test_packaged_human_bound_parameter_without_expression_is_still_blocked(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        model = loader.load("human")

        # browThickness is read directly in plugins/human/eyebrows.py rather than anatomy.yaml expressions
        report = analyze_parameter_dependencies(model, "browThickness")

        self.assertEqual(report["bindingStatus"], "bound")
        self.assertEqual(report["referencingExpressions"], [])
        self.assertFalse(report["deletionSafety"]["potentiallySafeToDelete"])
        self.assertEqual(report["deletionSafety"]["safetyStatus"], "blocked")
        blocker_codes = {b["code"] for b in report["deletionSafety"]["blockingReasons"]}
        self.assertIn("bound_parameter", blocker_codes)
        self.assertIn("read_only_model", blocker_codes)

    def test_packaged_human_builtin_preset_references_reported_and_blocked(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        model = loader.load("human")

        report = analyze_parameter_dependencies(model, "gender")

        builtin_presets = [p for p in report["presetReferences"] if p["source"] == "built-in"]
        self.assertGreaterEqual(len(builtin_presets), 2)
        self.assertEqual(report["counts"]["builtInPresets"], len(builtin_presets))
        blocker_codes = {b["code"] for b in report["deletionSafety"]["blockingReasons"]}
        self.assertIn("referenced_by_builtin_preset", blocker_codes)

    def test_model_independent_synthetic_draft_all_dependency_categories(self) -> None:
        model = _make_synthetic_draft_model()

        # 1. Bound parameter referenced by expressions (direct + 2-hop transitive),
        #    another parameter's `dependencies`, built-in preset, and component + downstream component.
        spine = analyze_parameter_dependencies(model, "spineLength")
        self.assertEqual(spine["bindingStatus"], "bound")
        self.assertEqual(spine["counts"]["parameterDependencies"], 1)
        self.assertEqual(spine["referencingDefinitions"][0]["parameterId"], "tailCurl")

        expr_map = {e["metric"]: e for e in spine["referencingExpressions"]}
        self.assertEqual(set(expr_map.keys()), {"base_span", "stride_reach", "step_cadence"})
        self.assertEqual(expr_map["base_span"]["referenceType"], "direct")
        self.assertEqual(expr_map["stride_reach"]["via"], ["base_span"])
        self.assertEqual(expr_map["step_cadence"]["via"], ["stride_reach", "base_span"])

        self.assertEqual(spine["counts"]["builtInPresets"], 1)
        self.assertEqual(spine["presetReferences"][0]["presetId"], "hound")

        comp_map = {c["componentId"]: c for c in spine["componentDependencies"]}
        self.assertIn("torso", comp_map)
        self.assertIn("tail", comp_map)
        self.assertEqual(comp_map["tail"]["relationship"], "downstream_component")
        self.assertEqual(comp_map["tail"]["via"], ["torso"])

        blocker_codes = {b["code"] for b in spine["deletionSafety"]["blockingReasons"]}
        self.assertEqual(
            blocker_codes,
            {
                "bound_parameter",
                "referenced_by_expression",
                "referenced_by_parameter_dependency",
                "referenced_by_builtin_preset",
            },
        )
        self.assertFalse(spine["deletionSafety"]["potentiallySafeToDelete"])

        # 2. Unbound parameter referenced by canonical visibleWhen AND component toggleKey
        enable_tail = analyze_parameter_dependencies(model, "enableTail")
        self.assertEqual(enable_tail["bindingStatus"], "unbound")
        self.assertEqual(len(enable_tail["visibilityDependencies"]), 1)
        self.assertEqual(enable_tail["visibilityDependencies"][0]["parameterId"], "tailCurl")
        self.assertEqual(len(enable_tail["componentDependencies"]), 1)
        self.assertEqual(enable_tail["componentDependencies"][0]["relationship"], "component_toggle")
        enable_blockers = {b["code"] for b in enable_tail["deletionSafety"]["blockingReasons"]}
        self.assertEqual(
            enable_blockers,
            {"referenced_by_visibility_rule", "referenced_by_component_toggle"},
        )
        self.assertFalse(enable_tail["deletionSafety"]["potentiallySafeToDelete"])

        # 3. Map-style frontend visibleWhen reference
        map_flag = analyze_parameter_dependencies(model, "mapDrivenFlag")
        self.assertEqual(len(map_flag["visibilityDependencies"]), 1)
        self.assertEqual(map_flag["visibilityDependencies"][0]["parameterId"], "mapDependentSlider")
        self.assertEqual(map_flag["visibilityDependencies"][0]["condition"], {"mapDrivenFlag": True})
        self.assertFalse(map_flag["deletionSafety"]["potentiallySafeToDelete"])

        # 4. Completely unreferenced unbound parameter -> potentially_safe
        unused = analyze_parameter_dependencies(model, "unusedDraftParam")
        self.assertEqual(unused["bindingStatus"], "unbound")
        self.assertEqual(unused["counts"]["totalReferences"], 0)
        self.assertTrue(unused["deletionSafety"]["potentiallySafeToDelete"])
        self.assertEqual(unused["deletionSafety"]["safetyStatus"], "potentially_safe")
        self.assertEqual(unused["deletionSafety"]["blockingReasons"], [])
        self.assertEqual(unused["deletionSafety"]["warnings"], [])

        # 5. Unbound parameter referenced only in manifest migrations -> caution (potentially safe with warning)
        migrated = analyze_parameter_dependencies(model, "migratedParam")
        self.assertEqual(migrated["counts"]["migrationReferences"], 2)  # renames target + defaults
        self.assertTrue(migrated["deletionSafety"]["potentiallySafeToDelete"])
        self.assertEqual(migrated["deletionSafety"]["safetyStatus"], "caution")
        warning_codes = {w["code"] for w in migrated["deletionSafety"]["warnings"]}
        self.assertEqual(warning_codes, {"referenced_by_migration"})

        # 6. Unbound parameter with explicit affectsComponents -> caution warning
        unbound_affects = analyze_parameter_dependencies(model, "unboundWithAffects")
        self.assertTrue(unbound_affects["deletionSafety"]["potentiallySafeToDelete"])
        self.assertEqual(unbound_affects["deletionSafety"]["safetyStatus"], "caution")
        self.assertEqual(
            {w["code"] for w in unbound_affects["deletionSafety"]["warnings"]},
            {"declared_affects_components"},
        )

    def test_unknown_parameter_raises_parameter_not_found(self) -> None:
        model = _make_synthetic_draft_model()
        with self.assertRaises(ParameterNotFoundError):
            analyze_parameter_dependencies(model, "nonExistentParam")

    def test_user_preset_references_and_read_only_presets_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            preset_service = PresetService(data_dir)
            model = _make_synthetic_draft_model()

            # Write a user preset referencing unusedDraftParam AND a legacy-version preset
            # whose old key migrates to migratedParam, plus an unrelated model's preset.
            presets_file = data_dir / "presets.json"
            raw_presets = [
                {
                    "id": "custom_alpha",
                    "modelId": model.model_id,
                    "modelVersion": "1.0.0",
                    "name": "Alpha Look",
                    "subtitle": "User saved",
                    "values": {"unusedDraftParam": "custom value"},
                    "custom": True,
                },
                {
                    "id": "custom_old_ver",
                    "modelId": model.model_id,
                    "modelVersion": "0.9.0",
                    "name": "Old Version Look",
                    "subtitle": "Needs migration",
                    "values": {"oldMigrated": 0.85},
                    "custom": True,
                },
                {
                    "id": "other_model_preset",
                    "modelId": "human",
                    "modelVersion": "1.0.0",
                    "name": "Other Model",
                    "subtitle": "",
                    "values": {"unusedDraftParam": "should not match"},
                    "custom": True,
                },
            ]
            presets_file.write_text(json.dumps(raw_presets, indent=2), encoding="utf-8")
            before_bytes = presets_file.read_bytes()

            report = analyze_parameter_dependencies(
                model, "unusedDraftParam", preset_service=preset_service
            )
            self.assertEqual(report["counts"]["userPresets"], 1)
            self.assertEqual(report["presetReferences"][0]["presetId"], "custom_alpha")
            self.assertEqual(report["presetReferences"][0]["source"], "user")
            self.assertEqual(report["presetReferences"][0]["value"], "custom value")
            self.assertFalse(report["presetReferences"][0]["matchedViaMigration"])
            self.assertTrue(report["deletionSafety"]["potentiallySafeToDelete"])
            self.assertEqual(report["deletionSafety"]["safetyStatus"], "caution")
            self.assertEqual(
                {w["code"] for w in report["deletionSafety"]["warnings"]},
                {"referenced_by_user_preset"},
            )

            # Migrated user preset detection
            migrated_report = analyze_parameter_dependencies(
                model, "migratedParam", preset_service=preset_service
            )
            self.assertEqual(migrated_report["counts"]["userPresets"], 1)
            self.assertEqual(migrated_report["presetReferences"][0]["presetId"], "custom_old_ver")
            self.assertTrue(migrated_report["presetReferences"][0]["matchedViaMigration"])

            # Strictly read-only: presets.json bytes completely untouched
            self.assertEqual(presets_file.read_bytes(), before_bytes)

    def test_determinism_and_no_filesystem_paths_in_payload(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        model = loader.load("human")

        first = analyze_parameter_dependencies(model, "eyeSize")
        second = analyze_parameter_dependencies(model, "eyeSize")
        self.assertEqual(first, second)

        serialized = json.dumps(first)
        self.assertNotIn(str(_PACKAGED_MODELS_DIR), serialized)
        self.assertNotIn(str(_REPO_ROOT), serialized)

    def test_http_endpoint_end_to_end_draft_and_packaged_and_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            router = build_default_router(data_dir, _PACKAGED_MODELS_DIR)
            server = AnatomiaHTTPServer(("127.0.0.1", 0), router)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base_url = f"http://127.0.0.1:{port}"

            try:
                packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR)

                # 1. Create a user-defined draft from packaged human
                status, created = router.handle_post(
                    "/api/models/human/drafts",
                    {"name": "Dependency Audit Draft"},
                )
                self.assertEqual(status, 201)
                draft_id = created["modelId"]
                revision = created["modelRevision"]

                # 2. Add a new unbound custom parameter to the draft
                status, added = router.handle_post(
                    f"/api/models/{draft_id}/parameters",
                    {
                        "expectedModelRevision": revision,
                        "parameter": {
                            "id": "customAccent",
                            "label": "Custom Accent",
                            "type": "float",
                            "category": "identity",
                            "scope": "component",
                            "component": "head",
                            "min": 0.0,
                            "max": 1.0,
                            "step": 0.05,
                            "default": 0.5,
                        },
                    },
                )
                self.assertEqual(status, 201, added)
                updated_revision = added["modelRevision"]

                draft_storage = DraftStorage(data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
                draft_dir = draft_storage.resolve_draft_dir(draft_id)
                draft_before = _dir_sha256_snapshot(draft_dir)

                # 3. GET dependencies for newly created unbound parameter -> potentially_safe
                code, unbound_payload = _http_get_json(
                    f"{base_url}/api/models/{draft_id}/parameters/customAccent/dependencies"
                )
                self.assertEqual(code, 200)
                self.assertTrue(unbound_payload["readOnlyAnalysis"])
                self.assertEqual(unbound_payload["model"]["modelId"], draft_id)
                self.assertEqual(unbound_payload["model"]["modelRevision"], updated_revision)
                self.assertTrue(unbound_payload["model"]["isDraft"])
                self.assertEqual(unbound_payload["bindingStatus"], "unbound")
                self.assertEqual(unbound_payload["counts"]["totalReferences"], 0)
                self.assertTrue(unbound_payload["deletionSafety"]["potentiallySafeToDelete"])
                self.assertEqual(unbound_payload["deletionSafety"]["safetyStatus"], "potentially_safe")

                # 3b. Save a user preset referencing customAccent and verify caution warning over HTTP
                st_preset, preset_resp = router.handle_post(
                    f"/api/models/{draft_id}/presets",
                    {
                        "name": "Custom Accent Look",
                        "values": {"customAccent": 0.9},
                    },
                )
                self.assertEqual(st_preset, 201, preset_resp)
                code, caution_payload = _http_get_json(
                    f"{base_url}/api/models/{draft_id}/parameters/customAccent/dependencies"
                )
                self.assertEqual(code, 200)
                self.assertEqual(caution_payload["counts"]["userPresets"], 1)
                self.assertEqual(caution_payload["presetReferences"][0]["source"], "user")
                self.assertTrue(caution_payload["deletionSafety"]["potentiallySafeToDelete"])
                self.assertEqual(caution_payload["deletionSafety"]["safetyStatus"], "caution")
                self.assertEqual(
                    {w["code"] for w in caution_payload["deletionSafety"]["warnings"]},
                    {"referenced_by_user_preset"},
                )

                # 4. GET dependencies for bound parameter on draft -> blocked (bound + expressions + built-in presets)
                code, bound_draft_payload = _http_get_json(
                    f"{base_url}/api/models/{draft_id}/parameters/jawWidth/dependencies"
                )
                self.assertEqual(code, 200)
                self.assertEqual(bound_draft_payload["bindingStatus"], "bound")
                self.assertFalse(bound_draft_payload["deletionSafety"]["potentiallySafeToDelete"])
                bound_codes = {b["code"] for b in bound_draft_payload["deletionSafety"]["blockingReasons"]}
                self.assertNotIn("read_only_model", bound_codes)
                self.assertIn("bound_parameter", bound_codes)
                self.assertIn("referenced_by_expression", bound_codes)

                # 5. GET dependencies on packaged human -> read_only_model included
                code, packaged_payload = _http_get_json(
                    f"{base_url}/api/models/human/parameters/eyeSize/dependencies"
                )
                self.assertEqual(code, 200)
                self.assertFalse(packaged_payload["deletionSafety"]["potentiallySafeToDelete"])
                pkg_codes = {b["code"] for b in packaged_payload["deletionSafety"]["blockingReasons"]}
                self.assertIn("read_only_model", pkg_codes)
                self.assertIn("bound_parameter", pkg_codes)

                # 6. Error handling: unknown parameter (404), unknown model (404), invalid IDs (400)
                code, err_param = _http_get_json(
                    f"{base_url}/api/models/{draft_id}/parameters/doesNotExist/dependencies"
                )
                self.assertEqual(code, 404)
                self.assertEqual(err_param.get("code"), "parameter_not_found")

                code, err_model = _http_get_json(
                    f"{base_url}/api/models/no_such_model/parameters/eyeSize/dependencies"
                )
                self.assertEqual(code, 404)
                self.assertIn("error", err_model)

                code, err_bad_param = _http_get_json(
                    f"{base_url}/api/models/{draft_id}/parameters/123-bad/dependencies"
                )
                self.assertEqual(code, 400)
                self.assertEqual(err_bad_param.get("code"), "invalid_parameter_id")

                code, err_bad_model = _http_get_json(
                    f"{base_url}/api/models/bad..id/parameters/eyeSize/dependencies"
                )
                self.assertEqual(code, 400)
                self.assertIn("error", err_bad_model)

                # 7. Verify zero mutations to draft or packaged directories
                self.assertEqual(_dir_sha256_snapshot(draft_dir), draft_before)
                self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR), packaged_before)
                self.assertEqual(
                    router.models.get_model(draft_id).model_revision,
                    updated_revision,
                )

                # 8. Verify no internal temp/repo paths leak in any response
                for body in (unbound_payload, bound_draft_payload, packaged_payload, err_param, err_model):
                    dumped = json.dumps(body)
                    self.assertNotIn(str(data_dir), dumped)
                    self.assertNotIn(str(_PACKAGED_MODELS_DIR), dumped)
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=3)

    def test_permission_error_is_sanitized_without_path_leaks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            router = build_default_router(tmp, _PACKAGED_MODELS_DIR)

            class _DeniedDependencyService(ParameterDependencyService):
                def analyze(self, model_id: str, parameter_id: str) -> Dict[str, Any]:
                    raise PermissionError("/secret/internal/path/parameters.yaml denied")

            router.parameter_dependencies = _DeniedDependencyService(router.models, router.presets)
            status, payload = router.handle_get("/api/models/human/parameters/eyeSize/dependencies")
            self.assertEqual(status, 403)
            self.assertNotIn("/secret/internal/path", payload["error"])


if __name__ == "__main__":
    unittest.main()

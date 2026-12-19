"""
本地自动化回归测试（不联网、不调用真实 LLM、不写用户工作流）。

运行：
    python -m unittest tests.test_translation_pipeline -v

覆盖：
1. 官方 nodeDefs 自动补齐（合成节点类：缺失类新增、已有类补标题/字段、幂等）；
2. 增量翻译计划（基于有效 nodeDefs：只纳入仍非中文的真实字段，排除 tooltip/选项/已译）；
3. 增量翻译校验/落盘/缓存命中（mock translator，第二次不调用 API）；
4. 无 API key 时安全跳过，不抛错、不写文件。
"""

import importlib.util
import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load_modules():
    """在缺少 ComfyUI 宿主库的普通 Python 环境下加载本插件模块（仅测试用桩）。"""
    if "UIIIAIII_Toolkit" not in sys.modules:
        pkg = types.ModuleType("UIIIAIII_Toolkit")
        pkg.__path__ = [str(ROOT)]
        sys.modules["UIIIAIII_Toolkit"] = pkg

    cfg = types.ModuleType("UIIIAIII_Toolkit.config")
    cfg.TRANSLATOR_CFG = {"base_url": "http://fake", "api_key": "", "model": "fake",
                          "target_lang": "zh-CN", "use_translated_dict": True}
    cfg.get_translation_app_config = lambda: {
        "translation_enabled": True, "locale": "zh-CN", "disabled_plugins": [],
        "translate_options": True,
    }
    cfg.get_translator_config = lambda: cfg.TRANSLATOR_CFG
    sys.modules["UIIIAIII_Toolkit.config"] = cfg

    if "aiohttp" not in sys.modules:
        aio = types.ModuleType("aiohttp")
        aio.web = types.SimpleNamespace(Request=object, Response=object, json_response=lambda *a, **k: None)
        sys.modules["aiohttp"] = aio
    if "server" not in sys.modules:
        srv = types.ModuleType("server")
        routes = types.SimpleNamespace(get=lambda *a, **k: (lambda f: f), post=lambda *a, **k: (lambda f: f))
        srv.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(routes=routes))
        sys.modules["server"] = srv

    def load(name, filename):
        spec = importlib.util.spec_from_file_location("UIIIAIII_Toolkit." + name, str(ROOT / filename))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
        return mod

    ts = sys.modules.get("UIIIAIII_Toolkit.translation_service") or load("translation_service", "translation_service.py")
    if "UIIIAIII_Toolkit.translator" not in sys.modules:
        trans = types.ModuleType("UIIIAIII_Toolkit.translator")
        trans.translate_nodes = lambda payload: {"nodes": {}}
        sys.modules["UIIIAIII_Toolkit.translator"] = trans
    inc = sys.modules.get("UIIIAIII_Toolkit.incremental_translation") or load("incremental_translation", "incremental_translation.py")
    return cfg, ts, inc


class TranslationPipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cfg, cls.ts, cls.inc = _load_modules()

    def setUp(self):
        self._orig_locales = self.ts.LOCALES_DIR
        self._orig_cache = self.inc._cache_path
        self._orig_nodes = self.ts.get_nodes_translation
        self._orig_live = self.inc.collect_live_node_defs
        self.tmp = tempfile.mkdtemp(prefix="uiiaiii-test-")
        os.makedirs(os.path.join(self.tmp, "locales", "zh-CN", "Nodes"))
        self.ts.LOCALES_DIR = os.path.join(self.tmp, "locales")
        self.inc._cache_path = lambda: Path(self.tmp) / "cache.json"
        self.cfg.TRANSLATOR_CFG["api_key"] = ""

    def tearDown(self):
        self.ts.LOCALES_DIR = self._orig_locales
        self.inc._cache_path = self._orig_cache
        self.ts.get_nodes_translation = self._orig_nodes
        self.inc.collect_live_node_defs = self._orig_live
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_plan_only_includes_untranslated_real_fields(self):
        defs = {
            "TranslatedNode": {
                "display_name": "已译节点",
                "inputs": {"model": {"name": "模型"}, "cfg": {"name": "cfg"}, "sampler_strategy": {"name": "sampler_strategy"}},
                "outputs": {"0": {"name": "图像"}, "1": {"name": "VIDEO"}},
            },
            "MissingNode": {"inputs": {"model": {"name": "模型"}, "guidance_scale": {"name": "guidance_scale"}},
                            "outputs": {"0": {"name": "IMAGE"}}},
        }
        self.inc.collect_live_node_defs = lambda: {
            "TranslatedNode": {
                "title": "Translated Node", "description": "A translated node.",
                "inputs": {"model": "model"},
                "widgets": {"model": "model", "cfg": "cfg", "sampler_strategy": "sampler_strategy",
                            "A long tooltip sentence here.": "A long tooltip sentence here."},
                "outputs": {"IMAGE": "IMAGE", "VIDEO": "VIDEO"},
            },
            "MissingNode": {
                "title": "Google Gemini", "inputs": {"model": "model", "guidance_scale": "guidance_scale"},
                "widgets": {"model": "model", "guidance_scale": "guidance_scale"}, "outputs": {"IMAGE": "IMAGE"},
            },
        }
        self.ts.get_nodes_translation = lambda locale, disabled=None: {}
        plan = self.inc._plan_from_defs("zh-CN", defs)
        pending = plan["pending"]
        # 已译的 model/display_name/IMAGE 输出不进入待译
        self.assertIn("TranslatedNode", pending)
        self.assertIn("description", pending["TranslatedNode"])
        self.assertIn("sampler_strategy", pending["TranslatedNode"]["widgets"])
        # 技术缩写 cfg 与品牌名 Google Gemini 不进入待译
        self.assertNotIn("cfg", pending["TranslatedNode"].get("widgets", {}))
        self.assertNotIn("title", pending.get("MissingNode", {}))
        self.assertNotIn("model", pending["TranslatedNode"].get("widgets", {}))
        # tooltip 原文 key、纯大写类型缩写不进入待译
        dumped = json.dumps(pending, ensure_ascii=False)
        self.assertNotIn("A long tooltip", dumped)
        self.assertNotIn("outputs", pending["MissingNode"])
        # 未译标题与字段进入待译
        self.assertIn("guidance_scale", pending["MissingNode"]["widgets"])

    def test_incremental_run_validates_writes_and_caches(self):
        self.inc.collect_live_node_defs = lambda: {
            "NewNode": {"title": "New Node", "inputs": {"model": "model"},
                        "widgets": {"sampler_strategy": "sampler_strategy"}},
        }
        self.ts.get_nodes_translation = lambda locale, disabled=None: {}
        self.cfg.TRANSLATOR_CFG["api_key"] = "test-key"
        calls = {"n": 0}

        def fake_translate(payload):
            calls["n"] += 1
            out = {}
            for cls, src in payload["nodes"].items():
                out[cls] = {
                    "title": "新节点" if "title" in src else None,
                    "widgets": {k: ("模型" if k == "model" else "采样策略" if k == "sampler_strategy" else k)
                                for k in (src.get("widgets") or {})},
                }
            return {"nodes": out}

        self.inc.translator.translate_nodes = fake_translate
        result = self.inc.run_incremental_translation()
        self.assertFalse(result.get("skipped"))
        self.assertGreater(result["validation"]["accepted"], 0)
        written = json.loads(Path(self.tmp, "locales", "zh-CN", "Nodes", "AutoGenerated-LLM.json")
                             .read_text(encoding="utf-8"))
        self.assertEqual(written["NewNode"]["title"], "新节点")
        self.assertEqual(written["NewNode"]["widgets"]["sampler_strategy"], "采样策略")
        self.assertEqual(calls["n"], 1)
        # 删除生成词典、保留缓存：第二次命中缓存，不再调用 API，并恢复词典
        os.remove(os.path.join(self.tmp, "locales", "zh-CN", "Nodes", "AutoGenerated-LLM.json"))
        result2 = self.inc.run_incremental_translation()
        self.assertEqual(calls["n"], 1)
        self.assertGreater(result2["stats"]["cache_hits"], 0)
        recovered = json.loads(Path(self.tmp, "locales", "zh-CN", "Nodes", "AutoGenerated-LLM.json")
                               .read_text(encoding="utf-8"))
        self.assertEqual(recovered["NewNode"]["title"], "新节点")

    def test_no_api_key_is_skipped_safely(self):
        self.inc.collect_live_node_defs = lambda: {"NewNode": {"title": "New Node", "inputs": {"model": "model"}}}
        self.ts.get_nodes_translation = lambda locale, disabled=None: {}
        result = self.inc.run_incremental_translation()
        self.assertTrue(result.get("skipped"))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "locales", "zh-CN", "Nodes", "AutoGenerated-LLM.json")))

    def test_description_only_node_is_sent_to_api(self):
        """回归：translator._apply_dict_to_input 不能把“只含 description”的增量输入
        误判为结构未变而跳过 API（此前导致 35 条描述永远返回英文、被校验拒绝）。"""
        translator = sys.modules.get("UIIIAIII_Toolkit.translator")
        if translator is None or not hasattr(translator, "_apply_dict_to_input"):
            spec = importlib.util.spec_from_file_location("UIIIAIII_Toolkit.translator", str(ROOT / "translator.py"))
            translator = importlib.util.module_from_spec(spec)
            sys.modules["UIIIAIII_Toolkit.translator"] = translator
            spec.loader.exec_module(translator)
        tdict = {"terms": {"old": "旧"}, "by_class": {"DemoNode": {"title": "演示节点", "description": "旧描述"}}}
        # 只含 description 的增量输入（模拟增量翻译发送的子集）
        api_nodes, filled_nodes, _ = translator._apply_dict_to_input(
            {"DemoNode": {"description": "Separate masks by size."}}, tdict)
        self.assertIn("description", api_nodes.get("DemoNode", {}))
        self.assertNotIn("description", filled_nodes.get("DemoNode", {}))
        # 只有结构字段真正全部命中字典时，才复用缓存的 title/description
        api_nodes2, filled_nodes2, _ = translator._apply_dict_to_input(
            {"DemoNode": {"widgets": {"old": "old"}, "description": "Separate masks by size."}}, tdict)
        self.assertNotIn("widgets", api_nodes2.get("DemoNode", {}))
        self.assertEqual(filled_nodes2["DemoNode"].get("description"), "旧描述")

    def test_brand_titles_and_url_only_descriptions_are_not_pending(self):
        self.ts.get_nodes_translation = lambda locale, disabled=None: {}
        defs = {
            "GeminiNanoBanana3SVG": {"display_name": "Gemini Nano Banana 3 SVG"},
            "LinkOnlyNode": {"description": "https://github.com/example/repo"},
        }
        self.inc.collect_live_node_defs = lambda: {
            "GeminiNanoBanana3SVG": {"title": "Gemini Nano Banana 3 SVG"},
            "LinkOnlyNode": {"description": "https://github.com/example/repo"},
        }
        plan = self.inc._plan_from_defs("zh-CN", defs)
        self.assertEqual(plan["pending"], {})

    def test_explicit_non_chinese_label_is_not_pending(self):
        """人工/官方确认保留的英文显示名（与字段键不同，如 TSR Sigma / NAG Alpha）
        不应被增量计划当作未译反复送 LLM。"""
        self.ts.get_nodes_translation = lambda locale, disabled=None: {}
        defs = {"DemoNode": {"inputs": {"tsr_sigma": {"name": "TSR Sigma"}, "guidance_scale": {"name": "Guidance_Scale"}}}}
        self.inc.collect_live_node_defs = lambda: {
            "DemoNode": {"widgets": {"tsr_sigma": "tsr_sigma", "guidance_scale": "guidance_scale"}}
        }
        plan = self.inc._plan_from_defs("zh-CN", defs)
        widgets = plan["pending"].get("DemoNode", {}).get("widgets", {})
        self.assertNotIn("tsr_sigma", widgets)   # 明确保留的英文显示名
        self.assertIn("guidance_scale", widgets)  # 仅大小写回显不算明确显示名


if __name__ == "__main__":
    unittest.main()

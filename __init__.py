"""
UIIIAIII Toolkit 自定义节点插件（由 ComfyUI-API 更名而来）

将多个自定义 API 打包为 ComfyUI 节点：

Agnes AI（https://agnes-ai.com）：
- Agnes Image 2.5 / 2.1 Flash（文生图、图生图合并为一个节点，模型可切换）
- Agnes Video 2.5 Flash（文生视频、首尾帧控制、参考图片与音频）

ModelScope（https://www.modelscope.cn）：
- Qwen-Image-2.1（文生图 + 图像编辑，最多 4 张参考图）
- Qwen-Image-Edit-2511（图像编辑，最多 3 张参考图）
- Krea-2-Turbo（文生图）
- Z-Image-Turbo（文生图）
- MOSS-Image-SFT（文生图）
- MiniMax-H3-Image（文生图 + 图像编辑，最多 16 张参考图）

文档参考：
- https://agnes-ai.com/zh-Hans/docs/agnes-image-25-flash
- https://agnes-ai.com/zh-Hans/docs/agnes-video-25-flash
- https://www.modelscope.cn/models/Qwen/Qwen-Image-Edit-2511
- https://www.modelscope.cn/models/krea/Krea-2-Turbo
- https://www.modelscope.cn/models/Tongyi-MAI/Z-Image-Turbo

API Key 配置（以下方式任选其一）：
- 在 ComfyUI 设置 → UIIIAIII Toolkit → 节点API 中统一配置
- 在节点的 api_key 参数中填入
- 设置环境变量 AGNES_API_KEY / MODELSCOPE_API_TOKEN
"""

import asyncio
import logging
import json

# 设置日志
logger = logging.getLogger("UIIIAIII Toolkit")

# 导入节点定义和映射
from .nodes import (
    NODE_CLASS_MAPPINGS,
    NODE_DISPLAY_NAME_MAPPINGS,
)

# 导入 API 客户端（便于外部调用）
from . import agnes_client
from . import qwen_client
from . import config
from . import translator as translator_client
from . import node_extractor
from . import translation_writer
from . import translation_service  # 注册 /translation_node/* 界面翻译端点

# 插件版本
__version__ = "1.4.10"

# 插件信息
PLUGIN_INFO = {
    "name": "UIIIAIII Toolkit",
    "version": __version__,
    "author": "UIIIAIII Toolkit",
    "description": "Node category manager (rename/move/hide/sort via tree menu & drag), node and plugin UI translation (derived from AIGODLIKE-ComfyUI-Translation and ComfyUI-DD-Translation with modifications), plus bundled nodes: Agnes AI (text-to-image / image-to-image / multi-image composition / text-to-video / first-last-frame / reference video), Qwen-Image-2.1 (unified generation and editing), Qwen-Image-Edit-2511, Krea-2-Turbo and Z-Image-Turbo via ModelScope API, text input/preview, background fill, and random noise seed.",
    "models": [
        "agnes-image-2.5-flash",
        "agnes-image-2.1-flash",
        "agnes-video-2.5-flash",
        "Qwen-Image-2.1",
        "Qwen-Image-Edit-2511",
        "Krea-2-Turbo",
        "Z-Image-Turbo",
        "MOSS-Image-SFT",
        "MiniMax-H3-Image",
    ],
}

# 前端资源目录（注册设置界面）
WEB_DIRECTORY = "./web"

# ============================================================
# 注册 API Key 配置端点
# ============================================================

try:
    from server import PromptServer
    from aiohttp import web

    @PromptServer.instance.routes.get("/agnes-api-keys")
    async def get_api_keys(request):
        """获取 API Key 配置（不返回完整 key，仅返回是否已配置）"""
        cfg = config.load_config()
        # 返回完整 key 供前端加载到设置项
        return web.json_response(cfg)

    @PromptServer.instance.routes.post("/agnes-api-keys")
    async def save_api_keys(request):
        """保存 API Key 配置"""
        try:
            data = await request.json()
            agnes_key = data.get("agnes_api_key", "")
            modelscope_key = data.get("modelscope_api_key", "")

            # 读取现有配置并更新
            cfg = config.load_config()
            cfg["agnes_api_key"] = agnes_key
            cfg["modelscope_api_key"] = modelscope_key

            success = config.save_config(cfg)
            if success:
                logger.info("API Key 配置已更新")
                return web.json_response({"status": "ok"})
            else:
                return web.json_response({"status": "error", "message": "Save failed"}, status=500)
        except Exception as e:
            logger.error("保存 API Key 配置异常：%s", e)
            return web.json_response({"status": "error", "message": str(e)}, status=500)

    logger.info("API Key 配置端点已注册：GET/POST /agnes-api-keys")

    # ============================================================
    # 翻译相关端点
    # ============================================================

    @PromptServer.instance.routes.get("/agnes-translate/status")
    async def translate_status(request):
        """获取翻译功能状态：API 配置 + 输出目录"""
        try:
            cfg = config.get_translator_config()
            output_status = translation_writer.get_output_status()
            return web.json_response({
                "translator_configured": bool(cfg["api_key"]),
                "base_url": cfg["base_url"],
                "model": cfg["model"],
                "output_mode": cfg["output_mode"],
                "target_lang": cfg.get("target_lang", "zh-CN"),
                "use_translated_dict": cfg.get("use_translated_dict", True),
                "output_status": output_status,
            })
        except Exception as e:
            logger.error("获取翻译状态失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.get("/agnes-translate/list-plugins")
    async def list_plugins(request):
        """列出 custom_nodes 下所有插件目录"""
        try:
            plugins = node_extractor.list_custom_plugins()
            # 运行时归属：按模块 __file__ 真实路径统计每个插件的已加载节点数
            # （对 MAPPINGS 定义在子模块/动态注册/sys.path 注入导入的插件均有效）
            runtime_counts: dict = {}
            try:
                runtime_map = node_extractor.get_runtime_nodes_by_plugin()
                runtime_counts = {k: len(v) for k, v in runtime_map.items()}
            except Exception as e:
                logger.warning("运行时节点归属统计失败：%s", e)
            # 为每个插件解析节点数量：AST 静态解析 与 运行时归属 取较大值
            import os
            # ComfyUI 注册的前端扩展归属（权威：EXTENSION_WEB_DIRS，用路径反查，命名无关）
            ext_map: dict = {}
            try:
                ext_map = node_extractor.map_extensions_to_plugins([p["path"] for p in plugins])
            except Exception as e:
                logger.warning("解析前端扩展注册信息失败：%s", e)
            for plugin in plugins:
                ast_count = 0
                try:
                    # 单文件型插件的 path 本身就是 .py 文件
                    init_file = plugin["path"]
                    if not init_file.endswith(".py"):
                        init_file = os.path.join(plugin["path"], "__init__.py")
                    class_names = node_extractor._parse_node_class_mappings_from_ast(init_file)
                    ast_count = len(class_names)
                except Exception:
                    ast_count = 0
                runtime_count = runtime_counts.get(plugin["name"], 0)
                plugin["node_count"] = max(ast_count, runtime_count)
                # 是否有前端 JS 文件（宽松：目录里存在 js 文件）
                try:
                    plugin["has_web"] = node_extractor.plugin_has_web_js(plugin["path"])
                except Exception:
                    plugin["has_web"] = False
                # ComfyUI 是否真实注册了前端扩展（权威判定）及其注册名
                info = ext_map.get(plugin["path"], {})
                plugin["has_web_registered"] = bool(info.get("registered"))
                plugin["ext_names"] = info.get("ext_names", [])
                # 静态 UI 能力（设置面板/菜单/命令的存在性，非文案）
                try:
                    plugin["ui"] = node_extractor.analyze_plugin_ui(
                        plugin["path"], registered=plugin["has_web_registered"]
                    )
                except Exception:
                    plugin["ui"] = None
            return web.json_response({"plugins": plugins})
        except Exception as e:
            logger.error("列出插件失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/agnes-translate/extract-selected")
    async def extract_selected(request):
        """
        提取画布选中节点的定义

        请求体 JSON：
        {"class_names": ["AgnesImage"]}
        """
        try:
            data = await request.json()
            class_names = data.get("class_names", [])
            if not class_names:
                return web.json_response({"error": "Missing class_names"}, status=400)

            result = node_extractor.extract_selected_nodes(class_names)

            # 同时提取分类
            categories = node_extractor.extract_categories_from_nodes(result["nodes"])

            return web.json_response({
                "nodes": result["nodes"],
                "not_found": result["not_found"],
                "categories": categories,
                # DynamicCombo 选项值（如 scale to multiple）随菜单文本一起翻译
                "menus": result.get("menus", {}),
                "node_count": len(result["nodes"]),
            })
        except Exception as e:
            logger.error("提取选中节点失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/agnes-translate/extract-plugin")
    async def extract_plugin(request):
        """
        提取整个插件目录的节点定义

        请求体 JSON：
        {"plugin_name": "UIIIAIII Toolkit"}
        """
        try:
            data = await request.json()
            plugin_name = data.get("plugin_name", "")
            if not plugin_name:
                return web.json_response({"error": "Missing plugin_name"}, status=400)

            result = node_extractor.extract_plugin_nodes(plugin_name)

            # 同时提取分类
            categories = node_extractor.extract_categories_from_nodes(result["nodes"])

            # 运行时采集数据（前端已上报时）用于补强 UI 识别与文案
            runtime_ui: dict = {}
            try:
                runtime_ui = node_extractor.get_runtime_ui_for_plugin(plugin_name)
            except Exception as e:
                logger.warning("读取运行时扩展数据失败：%s", e)

            # 静态 UI 能力（设置面板/菜单/命令的存在性，非文案）
            caps: dict = {}
            try:
                caps = node_extractor.analyze_plugin_ui(
                    result["plugin_path"],
                    registered=bool(runtime_ui.get("matched")),
                )
            except Exception:
                caps = {}

            # 同时提取菜单/UI 文本（存在性闸门 + 字段级提取 + 运行时补强）
            menus = node_extractor.extract_plugin_menus(plugin_name, runtime_ui=runtime_ui)
            # DynamicCombo 选项值来自节点定义，合并进菜单词条一并翻译
            menus.update(result.get("menus", {}))

            return web.json_response({
                "plugin_name": result["plugin_name"],
                "plugin_path": result["plugin_path"],
                "nodes": result["nodes"],
                "not_loaded": result["not_loaded"],
                "categories": categories,
                "menus": menus,
                "node_count": len(result["nodes"]),
                "menu_count": len(menus),
                "ui_capabilities": {
                    **(caps or {}),
                    "runtime_matched": runtime_ui.get("matched", []),
                    "runtime_settings_count": len(runtime_ui.get("settings_texts", [])),
                    "runtime_menu_texts_count": len(runtime_ui.get("menu_texts", [])),
                    "runtime_menu_hooks": runtime_ui.get("menu_hooks", []),
                    "runtime_extra_counts": {
                        "settings_categories": len(runtime_ui.get("settings_categories", [])),
                        "badges": len(runtime_ui.get("badge_texts", [])),
                        "sidebar": len(runtime_ui.get("sidebar_texts", [])),
                        "node_widgets": len(runtime_ui.get("node_widget_texts", [])),
                        "dom_texts": len(runtime_ui.get("dom_texts", [])),
                    },
                },
            })
        except FileNotFoundError as e:
            return web.json_response({"error": str(e)}, status=404)
        except Exception as e:
            logger.error("提取插件节点失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/agnes-translate/runtime-ui")
    async def runtime_ui(request):
        """
        接收前端运行时采集的扩展声明

        前端遍历 app.extensions 采集每个扩展真实声明的设置面板/命令/菜单钩子，
        用于准确识别插件是否有设置面板、菜单，并补全界面文案。

        请求体 JSON：
        {"extensions": [
            {"name": "KJNodes.CanvasBackground",
             "settings": [{"name": "...", "tooltip": "..."}],
             "commands": [{"label": "..."}],
             "hooks": ["getCanvasMenuItems", ...]},
            ...
        ]}
        """
        try:
            data = await request.json()
            extensions = data.get("extensions", [])
            count = node_extractor.update_runtime_extensions(
                extensions,
                sidebar_tabs=data.get("sidebarTabs", []),
                node_widgets=data.get("nodeWidgets", []),
                node_properties=data.get("nodeProperties", []),
                dom_texts=data.get("domTexts", []),
            )
            return web.json_response({"status": "ok", "extension_count": count})
        except Exception as e:
            logger.error("接收运行时扩展数据失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/agnes-translate/translate")
    async def do_translate(request):
        """
        执行翻译并写入文件

        请求体 JSON：
        {
            "nodes": {...},            # 待翻译的节点定义
            "categories": {...},        # 可选，待翻译的分类
            "plugin_name": "..."        # 插件名（用作文件名）
        }
        """
        try:
            data = await request.json()
            nodes_data = data.get("nodes", {})
            categories_data = data.get("categories", {})
            menus_data = data.get("menus", {})
            plugin_name = data.get("plugin_name", "selected_nodes")
            # 读取 target_lang：优先用请求体传入的，否则用配置文件的
            # （输出固定写入本插件 locales，立即生效）
            translator_cfg = config.get_translator_config()
            target_lang = data.get("target_lang") or translator_cfg.get("target_lang", "zh-CN")

            if not nodes_data and not menus_data:
                return web.json_response({"error": "Nothing to translate"}, status=400)

            # 调用翻译 API（translator.py 内部会自动分批翻译节点和菜单）
            # 合并节点、分类、菜单到一个 JSON
            combined = {}
            if nodes_data:
                combined["nodes"] = nodes_data
            if categories_data:
                combined["categories"] = categories_data
            if menus_data:
                combined["menus"] = menus_data

            translated = translator_client.translate_nodes(combined)

            # 拆分结果
            translated_nodes = translated.get("nodes", {})
            translated_categories = translated.get("categories", {})
            translated_menus = translated.get("menus", {})

            # 写入文件（输出固定写入本插件 locales 目录）
            write_result = translation_writer.write_translation(
                plugin_name=plugin_name,
                translated_nodes=translated_nodes,
                translated_categories=translated_categories,
                translated_menus=translated_menus,
                target_lang=target_lang,
            )

            # 字典已更新：重建 ComfyUI 官方语言包，使 Nodes 2.0 的端口/控件名同步翻译
            translation_service.sync_official_node_defs(force=True)

            # 统计翻译比例
            input_node_count = len(nodes_data) if isinstance(nodes_data, dict) else 0
            input_menu_count = len(menus_data) if isinstance(menus_data, dict) else 0
            actual_translated_count = write_result.get("translated_count", len(translated_nodes))
            actual_menu_count = write_result.get("menu_count", len(translated_menus))
            missing_count = max(0, input_node_count - len(translated_nodes))

            return web.json_response({
                "status": write_result["status"],
                "mode": write_result["mode"],
                "nodes_file": write_result["nodes_file"],
                "categories_file": write_result["categories_file"],
                "menus_file": write_result.get("menus_file", ""),
                "message": write_result["message"],
                "input_count": input_node_count,              # 发送的节点数
                "translated_count": actual_translated_count,  # 实际写入的有效节点数
                "missing_count": missing_count,                # API 丢失的节点数（已用原文补全）
                "merged_count": write_result.get("merged_count", actual_translated_count),
                "menu_input_count": input_menu_count,         # 发送的菜单文本数
                "menu_translated_count": actual_menu_count,   # 实际翻译的菜单文本数
                "dict_hits": translated.get("dict_hits", 0),  # 复用已翻译字典的条目数
            })
        except Exception as e:
            logger.error("翻译失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/agnes-translate/config")
    async def save_translate_config(request):
        """保存翻译 API 配置"""
        try:
            data = await request.json()
            # 部分更新：仅覆盖请求体中显式提供的字段（如字典开关只传 use_translated_dict）
            use_dict = data.get("use_translated_dict")
            if isinstance(use_dict, str):
                use_dict = use_dict.lower() == "true"

            success = config.save_translator_config(
                base_url=data.get("base_url"),
                api_key=data.get("api_key"),
                model=data.get("model"),
                target_lang=data.get("target_lang"),
                use_translated_dict=use_dict,
            )
            if success:
                logger.info("翻译 API 配置已更新（目标语言：%s）", data.get("target_lang") or "未变更")
                return web.json_response({"status": "ok"})
            else:
                return web.json_response({"error": "Save failed"}, status=500)
        except Exception as e:
            logger.error("保存翻译配置失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    logger.info("翻译功能端点已注册：/agnes-translate/*")

    # ============================================================
    # 增量翻译（P3）：只把尚未翻译的新增节点/字段交给 LLM，结果带缓存
    # ============================================================
    @PromptServer.instance.routes.get("/uiiiaiii/incremental-translation/plan")
    async def incremental_translation_plan(request):
        """只读：返回当前已加载节点相对现有词典的增量待译清单（不调用 API）。"""
        try:
            from . import incremental_translation as inc
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(None, inc.plan_incremental_translation)
            return web.json_response(result, status=200)
        except Exception as e:
            logger.warning("增量翻译计划生成失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/uiiiaiii/incremental-translation/run")
    async def incremental_translation_run(request):
        """执行增量翻译：未配置 API key 时安全跳过，返回增量计划统计。"""
        try:
            from . import incremental_translation as inc
            body = {}
            try:
                if request.can_read_body:
                    body = await request.json()
            except Exception:
                body = {}
            dry_run = bool(body.get("dry_run", False)) if isinstance(body, dict) else False
            include_existing = bool(body.get("include_existing", False)) if isinstance(body, dict) else False
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(
                None, lambda: inc.run_incremental_translation(include_existing=include_existing, dry_run=dry_run)
            )
            return web.json_response(result, status=200)
        except Exception as e:
            logger.warning("增量翻译执行失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    # ============================================================
    # Nodes 2.0 兼容：启动完成后同步 ComfyUI 官方 i18n 语言包
    # ============================================================
    # 官方前端只读取 locales/<官方语言>/nodeDefs.json，且 CustomNodeManager
    # 在首次 /api/i18n 请求时缓存结果。放在 on_startup 保证所有节点类已加载
    # （输出端口按 RETURN_TYPES 顺序映射索引），早于浏览器首次请求。
    async def _sync_official_i18n_on_startup(_app):
        try:
            # 自动补齐当前后端已加载节点的词典缺口（只读 /object_info 与前端内置官方
            # 中文语言包，不调用 LLM、不覆盖已有译法），随后再生成官方 nodeDefs。
            translation_service.backfill_node_dictionaries()
            translation_service.sync_official_node_defs(force=True)
        except Exception as e:
            logger.warning("启动时同步官方语言包失败：%s", e)

    try:
        PromptServer.instance.app.on_startup.append(_sync_official_i18n_on_startup)
    except Exception as e:
        logger.warning("注册官方语言包启动同步失败：%s", e)

    # ============================================================
    # 节点分类管理端点（category_overrides.json 规则存取）
    # ============================================================

    import os as _os
    _CATEGORY_OVERRIDES_FILE = _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "category_overrides.json")

    @PromptServer.instance.routes.get("/uiiiaiii/category-overrides")
    async def get_category_overrides(request):
        """读取节点分类管理规则（无文件时返回空规则）"""
        try:
            if _os.path.isfile(_CATEGORY_OVERRIDES_FILE):
                with open(_CATEGORY_OVERRIDES_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                data.setdefault("empty_categories", [])
                data.setdefault("hidden_nodes", [])
                data.setdefault("order_rules", [])
                if "drag_trigger" not in data:
                    # 兼容旧字段 drag_modifier
                    data["drag_trigger"] = {"mouse": "right", "modifier": data.get("drag_modifier", "alt")}
                return web.json_response(data)
            return web.json_response({"category_rename": {}, "hidden_categories": [], "node_move": {}, "empty_categories": [], "hidden_nodes": [], "order_rules": [], "drag_trigger": {"mouse": "right", "modifier": "alt"}})
        except Exception as e:
            logger.error("读取分类规则失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

    @PromptServer.instance.routes.post("/uiiiaiii/category-overrides")
    async def set_category_overrides(request):
        """保存节点分类管理规则（整体覆盖写入）"""
        try:
            data = await request.json()
            clean = {
                "category_rename": {str(k): str(v) for k, v in (data.get("category_rename") or {}).items() if k and v},
                "hidden_categories": [str(x) for x in (data.get("hidden_categories") or []) if x],
                "node_move": {str(k): str(v) for k, v in (data.get("node_move") or {}).items() if k and v},
                "empty_categories": list(dict.fromkeys(str(x) for x in (data.get("empty_categories") or []) if x)),
                "hidden_nodes": list(dict.fromkeys(str(x) for x in (data.get("hidden_nodes") or []) if x)),
            }
            # 排序规则：[{type: cat|node, key, before}]
            order_rules = []
            for r in (data.get("order_rules") or []):
                if not isinstance(r, dict):
                    continue
                t, k, b = str(r.get("type") or ""), str(r.get("key") or ""), str(r.get("before") or "")
                if t in ("cat", "node") and k and b:
                    order_rules.append({"type": t, "key": k, "before": b})
            clean["order_rules"] = order_rules
            # 拖拽方式：{mouse: left|right, modifier: ""|ctrl/alt/shift 组合}
            trigger = data.get("drag_trigger") or {}
            if not isinstance(trigger, dict):
                trigger = {}
            mouse = str(trigger.get("mouse") or "right").lower()
            mod = str(trigger.get("modifier") or "").lower()
            allowed_mods = {"", "alt"}  # 仅支持：右键 / Alt+右键
            clean["drag_trigger"] = {
                "mouse": mouse if mouse in ("left", "right") else "right",
                "modifier": mod if mod in allowed_mods else "alt",
            }
            with open(_CATEGORY_OVERRIDES_FILE, "w", encoding="utf-8") as f:
                json.dump(clean, f, ensure_ascii=False, indent=2)
            logger.info("分类规则已保存（重命名 %d / 隐藏 %d / 移动 %d / 空分类 %d / 隐藏节点 %d / 排序 %d）",
                        len(clean["category_rename"]), len(clean["hidden_categories"]),
                        len(clean["node_move"]), len(clean["empty_categories"]),
                        len(clean["hidden_nodes"]), len(clean["order_rules"]))
            return web.json_response({"status": "ok"})
        except Exception as e:
            logger.error("保存分类规则失败：%s", e)
            return web.json_response({"error": str(e)}, status=500)

except ImportError:
    logger.warning("无法导入 PromptServer，API Key 配置端点未注册")

# 日志输出
logger.info(
    "UIIIAIII Toolkit 插件已加载（v%s）：提供 Agnes 图像（文生图/图生图/多图合成，2.5/2.1 切换）、Agnes 视频（文生视频/首尾帧/参考素材，2.5 Flash）+ ModelScope Qwen-Image-2.1、Qwen-Image-Edit-2511、Krea 2 Turbo、Z-Image Turbo、MOSS Image SFT、MiniMax H3 Image + 文本输入/预览",
    __version__,
)

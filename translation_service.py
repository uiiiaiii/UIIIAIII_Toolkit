"""
翻译应用服务模块

承载界面翻译（UI 多语言）的后端能力：
- 读取本插件 locales/<locale>/Nodes|Categories|Menus 下的 JSON 翻译文件
- 提供 /translation_node/* 后端 API 供前端拉取翻译数据与读写翻译应用配置
- 翻译应用配置（开关/语言/按钮样式/禁用插件/COMBO 开关）统一存储在
  本插件 config.json，由 config.py 管理
- 将节点字典同步为 ComfyUI 官方 i18n 语言包（locales/<官方语言>/nodeDefs.json），
  供 Nodes 2.0（Vue 渲染）按官方机制翻译节点标题、端口名与控件名
"""

import json
import logging
import os
import re
import urllib.request
from pathlib import Path
from aiohttp import web
from server import PromptServer

from . import config

logger = logging.getLogger("UIIIAIII Toolkit")

# 语言数据根目录（本插件内）
LOCALES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "locales")

# 当前插件名（用于插件翻译管理面板中排除自身）
ADDON_NAME = "UIIIAIII Toolkit"

# 本插件语言代码 → ComfyUI 官方前端语言代码
# 官方前端仅识别 locales/ 下这些目录名（参见 comfyui_frontend 的 i18n 语言列表），
# 我们的字典目录（zh-CN / en-US 等）与之不同，需要映射后才能被官方 i18n 加载
OFFICIAL_LOCALE_MAP = {
    "en": "en",
    "en-US": "en",
    "zh-CN": "zh",
    "zh": "zh",
    "zh-TW": "zh-TW",
    "ru": "ru",
    "ja": "ja",
    "ko": "ko",
    "fr": "fr",
    "es": "es",
    "ar": "ar",
    "tr": "tr",
    "pt": "pt-BR",
    "it": "it",
}


# JSON 字典文件缓存：{路径: (mtime_ns, 解析结果)}
# 页面每次刷新/切换语言都会请求 /translation_node/get_translation，
# 全量字典有几十个文件、数 MB，按 mtime 缓存可避免重复解析；
# 翻译写回文件后 mtime 变化，缓存自动失效。
_JSON_FILE_CACHE = {}


def try_get_json(path: Path):
    """尝试使用不同编码读取 JSON 文件（按 mtime 缓存）"""
    cache_key = str(path)
    try:
        mtime = path.stat().st_mtime_ns
    except OSError:
        return {}

    cached = _JSON_FILE_CACHE.get(cache_key)
    if cached is not None and cached[0] == mtime:
        return cached[1]

    data = {}
    # utf-8-sig 兼容带 BOM 的文件（部分提取工具会写入 BOM）
    for coding in ["utf-8-sig", "gbk"]:
        try:
            data = json.loads(path.read_text(encoding=coding))
            break
        except Exception:
            continue
    _JSON_FILE_CACHE[cache_key] = (mtime, data)
    return data


def _iter_locale_json(dir_path: Path, disabled_stems=None):
    """
    按修改时间升序列出语言 JSON 文件（旧的先、新的后）

    多个文件可能包含同一个节点类或同一个词条（如插件目录字典与用户单独
    提取翻译的 selected_nodes.json）。按时间排序保证最近提取/翻译的结果
    最后合并、优先生效，而非依赖文件系统返回顺序。
    """
    disabled = set(disabled_stems or [])
    files = [p for p in dir_path.glob("*.json") if p.stem not in disabled]
    try:
        files.sort(key=lambda p: p.stat().st_mtime)
    except Exception:
        pass
    return files


def get_nodes_translation(locale, disabled_plugins=None):
    path = Path(LOCALES_DIR).joinpath(locale, "Nodes")
    if not path.exists():
        path = Path(LOCALES_DIR).joinpath("en-US", "Nodes")
    if not path.exists():
        return {}
    translations = {}
    for jpath in _iter_locale_json(path, disabled_plugins):
        data = try_get_json(jpath)
        if isinstance(data, dict):
            # 翻译时会复用旧字典，重新提取得到的条目本身是完整的，
            # 因此同名节点按文件修改时间先后整体覆盖即可：最新的字典生效
            translations.update(data)
    return translations


def get_category_translation(locale):
    cats = {}
    for cat_json in _iter_locale_json(Path(LOCALES_DIR).joinpath(locale, "Categories")):
        data = try_get_json(cat_json)
        if isinstance(data, dict):
            cats.update(data)
    path = Path(LOCALES_DIR).joinpath(locale, "NodeCategory.json")
    if not path.exists():
        path = Path(LOCALES_DIR).joinpath("en-US", "NodeCategory.json")
    if path.exists():
        data = try_get_json(path)
        if isinstance(data, dict):
            cats.update(data)
    return cats


def get_menu_translation(locale):
    menus = {}
    for menu_json in _iter_locale_json(Path(LOCALES_DIR).joinpath(locale, "Menus")):
        data = try_get_json(menu_json)
        if isinstance(data, dict):
            menus.update(data)
    path = Path(LOCALES_DIR).joinpath(locale, "Menu.json")
    if not path.exists():
        path = Path(LOCALES_DIR).joinpath("en-US", "Menu.json")
    if path.exists():
        data = try_get_json(path)
        if isinstance(data, dict):
            menus.update(data)
    return menus


def compile_translation(locale, disabled_plugins=None):
    nodes_translation = get_nodes_translation(locale, disabled_plugins)
    node_category_translation = get_category_translation(locale)
    menu_translation = get_menu_translation(locale)

    return json.dumps({
        "Nodes": nodes_translation,
        "NodeCategory": node_category_translation,
        "Menu": menu_translation,
        "NodeDefs": build_official_node_defs(locale, disabled_plugins),
    }, ensure_ascii=False)


def compress_json(data, method="gzip"):
    if method == "gzip":
        import gzip
        return gzip.compress(data.encode("utf-8"))
    return data


@PromptServer.instance.routes.get("/translation_node/get_locales")
async def get_locales(request: web.Request):
    """获取支持的语言列表：扫描 locales 下所有含翻译文件的语言目录"""
    locales = []
    locales_root = Path(LOCALES_DIR)
    if locales_root.exists():
        for item in locales_root.iterdir():
            if item.is_dir() and item.name not in [".git", "__pycache__"]:
                if (item.joinpath("Nodes").exists()
                        or item.joinpath("Menu.json").exists()
                        or item.joinpath("NodeCategory.json").exists()):
                    locales.append(item.name)
    if not locales:
        locales = ["en-US", "zh-CN"]
    return web.Response(status=200, body=json.dumps(locales),
                        headers={"Content-Type": "application/json"})


@PromptServer.instance.routes.post("/translation_node/get_translation")
async def get_translation(request: web.Request):
    post = await request.post()
    app_cfg = config.get_translation_app_config()
    locale = post.get("locale", app_cfg.get("locale", "zh-CN"))
    accept_encoding = request.headers.get("Accept-Encoding", "")
    json_data = "{}"
    headers = {}

    # 无论开关状态都返回字典：
    # 关闭翻译时前端不应用译文，但需要用它识别界面上残留的旧译文并还原英文。
    disabled_plugins = app_cfg.get("disabled_plugins", [])
    try:
        json_data = compile_translation(locale, disabled_plugins)
        if "gzip" in accept_encoding:
            json_data = compress_json(json_data, method="gzip")
            headers["Content-Encoding"] = "gzip"
    except Exception:
        pass

    return web.Response(status=200, body=json_data, headers=headers)


@PromptServer.instance.routes.get("/translation_node/get_config")
async def get_config(request: web.Request):
    # 配置会随时变化，明确禁用缓存，避免刷新/重启后读到旧开关状态
    return web.Response(status=200, body=json.dumps(config.get_translation_app_config()),
                        headers={"Content-Type": "application/json",
                                 "Cache-Control": "no-store"})


@PromptServer.instance.routes.get("/translation_node/get_plugin_list")
async def get_plugin_list(request):
    """获取当前语言的插件翻译文件列表（JSON 文件名，不含扩展名）"""
    locale = config.get_translation_app_config().get("locale", "zh-CN")
    path = Path(LOCALES_DIR).joinpath(locale, "Nodes")
    plugins = sorted([f.stem for f in path.glob("*.json")]) if path.exists() else []
    return web.Response(status=200, body=json.dumps(plugins, ensure_ascii=False),
                        headers={"Content-Type": "application/json"})


# 删除翻译时禁止操作的名称（自身插件与内部文件，防止误删导致全部翻译失效）
DELETE_PROTECTED = {ADDON_NAME, ADDON_NAME.replace(" ", "_"), "internal"}


@PromptServer.instance.routes.post("/translation_node/delete_plugin")
async def delete_plugin_translation(request):
    """
    删除指定插件在当前语言下的翻译文件（Nodes/Categories/Menus 三处同名 JSON）

    表单参数：
        plugin: 插件名（即翻译文件名，不含 .json 扩展名）
    """
    try:
        post = await request.post()
        plugin = (post.get("plugin") or "").strip()

        # 安全校验：禁止路径分隔符与目录跳转，禁止删除自身/内部翻译
        if (not plugin or "/" in plugin or "\\" in plugin or ".." in plugin
                or plugin in DELETE_PROTECTED):
            return web.Response(status=400,
                                body=json.dumps({"success": False, "error": f"invalid plugin: {plugin}"}),
                                headers={"Content-Type": "application/json"})

        locale = config.get_translation_app_config().get("locale", "zh-CN")
        base = Path(LOCALES_DIR).joinpath(locale).resolve()

        deleted = []
        for sub in ("Nodes", "Categories", "Menus"):
            f = base.joinpath(sub, f"{plugin}.json")
            # 防御性校验：确认目标文件确实位于 locales 目录内
            try:
                f.resolve().relative_to(base)
            except ValueError:
                continue
            if f.is_file():
                f.unlink()
                deleted.append(f"{sub}/{plugin}.json")

        return web.Response(status=200,
                            body=json.dumps({"success": True, "deleted": deleted}, ensure_ascii=False),
                            headers={"Content-Type": "application/json"})
    except Exception as e:
        return web.Response(status=500,
                            body=json.dumps({"success": False, "error": str(e)}),
                            headers={"Content-Type": "application/json"})


@PromptServer.instance.routes.post("/translation_node/set_config")
async def set_config(request: web.Request):
    try:
        post = await request.post()
        enabled = post.get("translation_enabled", "true").lower() == "true"
        locale = post.get("locale", "zh-CN")
        button_style = post.get("button_style", "gradient")

        # 解析禁用插件列表
        disabled_plugins_str = post.get("disabled_plugins", "[]")
        try:
            disabled_plugins = json.loads(disabled_plugins_str)
            if not isinstance(disabled_plugins, list):
                disabled_plugins = []
        except (json.JSONDecodeError, TypeError):
            disabled_plugins = []

        # 解析选项翻译开关
        translate_options = post.get("translate_options", "true").lower() == "true"

        success = config.save_translation_app_config(
            translation_enabled=enabled,
            locale=locale,
            button_style=button_style,
            disabled_plugins=disabled_plugins,
            translate_options=translate_options,
        )
        if not success:
            return web.Response(status=500, body=json.dumps({"success": False, "error": "Failed to save config"}),
                                headers={"Content-Type": "application/json"})
        # 开关/语言/禁用插件变化后同步官方语言包（Nodes 2.0 依赖它翻译端口名）
        sync_official_node_defs(force=True)
        return web.Response(status=200, body=json.dumps({"success": True}),
                            headers={"Content-Type": "application/json"})
    except Exception as e:
        return web.Response(status=500, body=json.dumps({"success": False, "error": str(e)}),
                            headers={"Content-Type": "application/json"})


# ============================================================
# 同步 ComfyUI 官方最新翻译（设置面板按钮）
# ============================================================

# 官方前端语言包仓库（与 ComfyUI 前端 i18n 同源）
OFFICIAL_I18N_BASE = "https://raw.githubusercontent.com/Comfy-Org/ComfyUI_frontend/main/src/locales"

# 参与合并的官方语言包文件（en/zh 各一份）
OFFICIAL_I18N_FILES = ("main.json", "commands.json", "settings.json", "nodeDefs.json")

# 同步目标语言目录（官方语言包只有中文可用）
OFFICIAL_SYNC_LOCALE = "zh-CN"


def _download_json(url, timeout=25, retries=2):
    """下载并解析 JSON；失败时重试，仍失败则抛异常"""
    import time
    import urllib.request

    last_error = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "UIIIAIII-Toolkit"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            last_error = e
            if attempt < retries:
                time.sleep(1.0)
    raise RuntimeError(f"下载失败 {url}: {last_error}")


def _flatten_json(obj, prefix="", out=None):
    """把嵌套语言包展平为 {key路径: 文本}"""
    if out is None:
        out = {}
    if isinstance(obj, dict):
        for key, value in obj.items():
            sub = f"{prefix}.{key}" if prefix else str(key)
            if isinstance(value, str):
                out[sub] = value
            elif isinstance(value, dict):
                _flatten_json(value, sub, out)
    return out


_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _has_cjk(text):
    """文本是否包含中日韩统一表意文字（用于判断官方是否真的翻译过）"""
    return isinstance(text, str) and bool(_CJK_RE.search(text))


def _collect_pair_counts(en_data, zh_data, counters=None):
    """按 key 路径对齐 en/zh，累计 {英文原文: {中文译文: 出现次数}}"""
    if counters is None:
        counters = {}
    en_flat = _flatten_json(en_data)
    zh_flat = _flatten_json(zh_data)
    for key, en_text in en_flat.items():
        zh_text = zh_flat.get(key)
        if not isinstance(zh_text, str) or not zh_text.strip():
            continue
        if not isinstance(en_text, str) or not en_text.strip():
            continue
        # 官方"翻译"仍是纯英文（仅大小写/标点差异）时不算中文译文，
        # 否则会把 "Transfer Color" -> "ColorTransfer" 这类无意义映射写进字典。
        # 该判断同时覆盖"官方未翻译（zh 与 en 相同）"的情况。
        if not _has_cjk(zh_text):
            continue
        bucket = counters.setdefault(en_text, {})
        bucket[zh_text] = bucket.get(zh_text, 0) + 1
    return counters


def _best_pairs(counters):
    """从计数表取众数译文（平票时取先出现者），得到 {英文: 中文}"""
    pairs = {}
    for en_text, bucket in counters.items():
        pairs[en_text] = max(bucket.items(), key=lambda kv: kv[1])[0]
    return pairs


def _load_template_pair_counts(counters=None):
    """读取本地官方模板索引，累计模板分类/标题/描述/标签的中英词对计数"""
    import importlib.util

    if counters is None:
        counters = {}
    spec = importlib.util.find_spec("comfyui_workflow_templates_json")
    if not spec or not spec.submodule_search_locations:
        return counters
    base = Path(list(spec.submodule_search_locations)[0]).joinpath("templates")
    en_path = base.joinpath("index.json")
    zh_path = base.joinpath("index.zh.json")
    if not en_path.is_file() or not zh_path.is_file():
        return counters

    en_list = try_get_json(en_path)
    zh_list = try_get_json(zh_path)
    if not isinstance(en_list, list) or not isinstance(zh_list, list):
        return counters

    def add(en_text, zh_text):
        if not isinstance(en_text, str) or not isinstance(zh_text, str):
            return
        if not en_text.strip() or not zh_text.strip():
            return
        if not _has_cjk(zh_text):
            return
        bucket = counters.setdefault(en_text, {})
        bucket[zh_text] = bucket.get(zh_text, 0) + 1

    for i in range(min(len(en_list), len(zh_list))):
        en_mod = en_list[i] if isinstance(en_list[i], dict) else {}
        zh_mod = zh_list[i] if isinstance(zh_list[i], dict) else {}
        add(en_mod.get("title"), zh_mod.get("title"))
        add(en_mod.get("category"), zh_mod.get("category"))
        en_tpls = en_mod.get("templates") or []
        zh_tpls = zh_mod.get("templates") or []
        for j in range(min(len(en_tpls), len(zh_tpls))):
            en_tpl = en_tpls[j] if isinstance(en_tpls[j], dict) else {}
            zh_tpl = zh_tpls[j] if isinstance(zh_tpls[j], dict) else {}
            if en_tpl.get("name") != zh_tpl.get("name"):
                continue
            add(en_tpl.get("title"), zh_tpl.get("title"))
            add(en_tpl.get("description"), zh_tpl.get("description"))
            en_tags = en_tpl.get("tags") or []
            zh_tags = zh_tpl.get("tags") or []
            for k in range(min(len(en_tags), len(zh_tags))):
                add(en_tags[k], zh_tags[k])
    return counters


def _write_json_atomic(path: Path, data: dict):
    """原子写入 JSON（先写临时文件再替换，避免中断导致字典损坏）"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    # 与仓库现有字典保持一致的 LF 换行，避免整文件换行差异
    text = json.dumps(data, ensure_ascii=False, indent=4) + "\n"
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _merge_official_nodes(nodes, en_defs, zh_defs, mode):
    """把官方 nodeDefs 合并进本插件节点字典，返回统计"""
    stats = {"classes_added": 0, "fields_added": 0,
             "title_overwritten": 0, "fields_overwritten": 0}

    def official_cn(section, key, en_entry, zh_entry):
        """取官方中文值；官方未翻译成中文（纯英文）返回 None"""
        zh_name = (zh_entry or {}).get("name")
        # 官方 zh 语言包里大量字段名仍是英文（如 "Latent"、"Vae"），
        # 不能把这种"英文换英文"当成译文写入，否则界面会显示类名/英文变体。
        # 含中文即说明是真实译文，无需再比较是否与英文名相同。
        if not _has_cjk(zh_name):
            return None
        return zh_name

    def official_display(zh_def, en_def):
        """官方节点标题；未翻译成中文时返回 None"""
        display = zh_def.get("display_name")
        # 与英文 display_name 相同必然不含中文，_has_cjk 已覆盖该情况。
        return display if _has_cjk(display) else None

    def official_desc(zh_def):
        """官方节点描述；未翻译成中文时返回 None"""
        desc = zh_def.get("description")
        return desc if _has_cjk(desc) else None

    for cls, en_def in en_defs.items():
        if not isinstance(en_def, dict):
            continue
        zh_def = zh_defs.get(cls) if isinstance(zh_defs.get(cls), dict) else {}
        ours = nodes.get(cls)

        if not isinstance(ours, dict):
            entry = {}
            display = official_display(zh_def, en_def)
            if display:
                entry["title"] = display
            desc = official_desc(zh_def)
            if desc:
                entry["description"] = desc
            inputs = {}
            for field, en_entry in (en_def.get("inputs") or {}).items():
                value = official_cn("inputs", field, en_entry, (zh_def.get("inputs") or {}).get(field))
                if value:
                    inputs[field] = value
            if inputs:
                entry["inputs"] = inputs
            outputs = {}
            for field, en_entry in (en_def.get("outputs") or {}).items():
                value = official_cn("outputs", field, en_entry, (zh_def.get("outputs") or {}).get(field))
                if value:
                    outputs[field] = value
            if outputs:
                entry["outputs"] = outputs
            if entry:
                nodes[cls] = entry
                stats["classes_added"] += 1
            continue

        # 已有节点类
        display = official_display(zh_def, en_def)
        if display:
            if not ours.get("title"):
                ours["title"] = display
            elif mode == "align" and ours.get("title") != display:
                ours["title"] = display
                stats["title_overwritten"] += 1

        desc = official_desc(zh_def)
        if desc and not ours.get("description"):
            ours["description"] = desc

        for section in ("inputs", "outputs"):
            target = ours.get(section)
            for field, en_entry in (en_def.get(section) or {}).items():
                value = official_cn(section, field, en_entry, (zh_def.get(section) or {}).get(field))
                if not value:
                    # 官方没有中文：保留本地已有译文（不删除，本地可自行补译）
                    continue
                if not isinstance(target, dict):
                    target = {}
                    ours[section] = target
                if field not in target:
                    target[field] = value
                    stats["fields_added"] += 1
                elif mode == "align" and target[field] != value:
                    target[field] = value
                    stats["fields_overwritten"] += 1
            if isinstance(target, dict) and not target:
                del ours[section]
    return stats


def sync_official_translations(mode="fill"):
    """
    拉取 ComfyUI 官方最新中文翻译并合并进本插件字典

    Args:
        mode: "fill" 仅补缺失（默认）；"align" 强制对齐官方措辞

    Returns:
        统计字典；任何下载/解析失败都会在写文件之前抛出异常
    """
    from concurrent.futures import ThreadPoolExecutor

    # 1) 先完整下载全部文件：任何失败都不触碰现有字典
    urls = {}
    for name in OFFICIAL_I18N_FILES:
        urls[("en", name)] = f"{OFFICIAL_I18N_BASE}/en/{name}"
        urls[("zh", name)] = f"{OFFICIAL_I18N_BASE}/zh/{name}"

    downloaded = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {key: pool.submit(_download_json, url) for key, url in urls.items()}
        for key, future in futures.items():
            downloaded[key] = future.result()

    # 2) 汇总官方词对（UI 文案与模板词条统一参与众数选择）
    counters = {}
    for name in ("main.json", "commands.json", "settings.json"):
        _collect_pair_counts(downloaded[("en", name)], downloaded[("zh", name)], counters)
    _load_template_pair_counts(counters)
    pairs = _best_pairs(counters)

    # 3) 合并 UI / 模板词条
    menu_path = Path(LOCALES_DIR).joinpath(OFFICIAL_SYNC_LOCALE, "Menus", "ComfyUI-Core.json")
    menus = try_get_json(menu_path)
    if not isinstance(menus, dict):
        menus = {}

    menu_added = menu_overwritten = 0

    for en_text, zh_text in pairs.items():
        if not isinstance(en_text, str) or not isinstance(zh_text, str):
            continue
        if not en_text.strip() or not zh_text.strip():
            continue
        # 只收集中文译文：官方未翻译时保留了英文（如 "Transfer Color" -> "ColorTransfer"），
        # 这类映射不是翻译，写进字典只会造成无效条目；_has_cjk 同时覆盖 en==zh 的情况。
        if not _has_cjk(zh_text):
            continue
        current = menus.get(en_text)
        if current is None:
            menus[en_text] = zh_text
            menu_added += 1
        elif mode == "align" and current != zh_text:
            menus[en_text] = zh_text
            menu_overwritten += 1

    _write_json_atomic(menu_path, menus)
    # 4) 合并节点定义
    node_path = Path(LOCALES_DIR).joinpath(OFFICIAL_SYNC_LOCALE, "Nodes", "ComfyUI-Core.json")
    nodes = try_get_json(node_path)
    if not isinstance(nodes, dict):
        nodes = {}

    stats = _merge_official_nodes(
        nodes,
        downloaded[("en", "nodeDefs.json")],
        downloaded[("zh", "nodeDefs.json")],
        mode,
    )
    _write_json_atomic(node_path, nodes)

    # 5) 同步官方 i18n 语言包（Nodes 2.0 使用），让新词条立即生效
    sync_official_node_defs(force=True)

    return {
        "success": True,
        "mode": mode,
        "ui_terms_added": menu_added,
        "ui_terms_updated": menu_overwritten,
        "node_classes_added": stats["classes_added"],
        "node_fields_added": stats["fields_added"],
        "node_title_overwritten": stats["title_overwritten"],
        "node_fields_overwritten": stats["fields_overwritten"],
    }


@PromptServer.instance.routes.post("/translation_node/sync_official")
async def sync_official_translation(request: web.Request):
    """从官方仓库拉取最新中文翻译并合并进本插件字典"""
    try:
        post = await request.post()
        mode = (post.get("mode") or "fill").strip().lower()
        if mode not in ("fill", "align"):
            mode = "fill"

        import asyncio
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(None, lambda: sync_official_translations(mode))

        return web.Response(status=200,
                            body=json.dumps(result, ensure_ascii=False),
                            headers={"Content-Type": "application/json"})
    except Exception as e:
        logger.warning("同步官方翻译失败：%s", e)
        return web.Response(status=500,
                            body=json.dumps({"success": False, "error": str(e)}, ensure_ascii=False),
                            headers={"Content-Type": "application/json"})


# ============================================================
# ComfyUI 官方 i18n 语言包（Nodes 2.0 兼容）
# ============================================================

def _is_field_entry(key, value) -> bool:
    """
    判断字典条目是否为"字段名 → 译文"（而非 tooltip 原文条目）

    节点字典的 inputs/widgets 中混有 tooltip 原文作为 key 的条目
    （值为译文）。ComfyUI 端口/控件名只会以真实字段名查询官方 i18n，
    因此这里按"字段名不含空格且长度有限"过滤，避免把大段 tooltip
    原文写进官方语言包（会显著增大 /api/i18n 响应体积）。

    下拉选项/按钮文案（如 "Just Resize"）由字典的 options 字段单独
    处理，不经过本函数，避免把 tooltip 短句误当作选项。
    """
    if not isinstance(key, str) or not isinstance(value, str):
        return False
    if not key or not value or key == value:
        return False
    if " " in key or len(key) > 64:
        return False
    # 字段名的译文应当是短标签；字典翻译偶尔会把 tooltip 整句译文写成
    # 字段名译文，若写入官方语言包，Nodes 2.0 会按控件名宽度把节点撑得极长
    if len(value) > 60:
        return False
    return True


def _build_official_outputs(class_name, outputs, node_mappings) -> dict:
    """
    将 outputs 字典（输出名 → 译文）转换为官方格式 {"<索引>": {"name": 译文}}

    Nodes 2.0 以输出序号查询 nodeDefs.<class>.outputs.<index>.name，
    因此必须把输出名映射回 RETURN_TYPES 中的位置；节点类未加载时
    退化为按字典写入顺序编号（字典由提取器按 RETURN_TYPES 顺序生成）。
    """
    items = []
    for k, v in (outputs or {}).items():
        if not isinstance(k, str) or not isinstance(v, str):
            continue
        if not k or not v or k == v:
            continue
        # 输出名允许含空格（如 "X or Y"），不能用字段名规则过滤
        if len(k) > 64 or len(v) > 60:
            continue
        items.append((k, v))
    if not items:
        return {}

    names = None
    try:
        cls = (node_mappings or {}).get(class_name)
        if cls is not None:
            ret_types = list(getattr(cls, "RETURN_TYPES", ()) or ())
            ret_names = list(getattr(cls, "RETURN_NAMES", ()) or ())
            if ret_types:
                names = [
                    ret_names[i] if i < len(ret_names) and ret_names[i] else ret_types[i]
                    for i in range(len(ret_types))
                ]
    except Exception:
        names = None

    ordered = {}
    used = set()
    # 语言包原生索引结构（{"0": "图像"}）：直接按索引写入
    numeric_items = [(k, v) for k, v in items if k.isdigit()]
    for key, value in numeric_items:
        idx = int(key)
        ordered[idx] = value
        used.add(idx)
    rest_items = [(k, v) for k, v in items if not k.isdigit()]

    if names:
        # 先按输出名精确匹配
        for key, value in rest_items:
            if key in names:
                idx = names.index(key)
                if idx not in used:
                    ordered[idx] = value
                    used.add(idx)
        # 未匹配的（如字典里用类型名作 key）按顺序填入空闲输出位
        rest = [(k, v) for k, v in rest_items if k not in names]
        free = [i for i in range(len(names)) if i not in used]
        for (_, value), idx in zip(rest, free):
            ordered[idx] = value
    else:
        next_idx = 0
        for _, value in rest_items:
            while next_idx in used:
                next_idx += 1
            ordered[next_idx] = value
            used.add(next_idx)

    return {str(idx): {"name": value} for idx, value in sorted(ordered.items())}


# DynamicCombo 子字段反射结果缓存（按节点类名）：
# 生成多语言语言包时避免对同一节点重复调用 INPUT_TYPES()
_DYNAMIC_COMBO_CACHE = {}
# 节点输入 tooltip 反射结果缓存
_INPUT_TOOLTIP_CACHE = {}


def _get_dynamic_combo_subfields(node_class, class_name=None) -> dict:
    """
    反射节点的 DynamicCombo 输入，返回 {主字段: [子字段, ...]}

    Nodes 2.0 给 DynamicCombo 内嵌控件生成的名称是 "<主字段>.<子字段>"，
    官方 i18n 键会把点转下划线（<主字段>_<子字段>）。字典里通常只存
    子字段名，需要在生成语言包时映射到真实键，否则控件名无法翻译。
    """
    if node_class is None:
        return {}
    cache_key = class_name or id(node_class)
    if cache_key in _DYNAMIC_COMBO_CACHE:
        return _DYNAMIC_COMBO_CACHE[cache_key]
    try:
        input_types = node_class.INPUT_TYPES()
    except Exception:
        _DYNAMIC_COMBO_CACHE[cache_key] = {}
        return {}
    if not isinstance(input_types, dict):
        _DYNAMIC_COMBO_CACHE[cache_key] = {}
        return {}

    result = {}
    for section in ("required", "optional"):
        section_data = input_types.get(section)
        if not isinstance(section_data, dict):
            continue
        for combo_name, spec in section_data.items():
            if not (isinstance(spec, (tuple, list)) and len(spec) >= 2
                    and spec[0] == "COMFY_DYNAMICCOMBO_V3"
                    and isinstance(spec[1], dict)):
                continue
            subfields = []
            for opt in (spec[1].get("options") or []):
                if not isinstance(opt, dict):
                    continue
                opt_inputs = opt.get("inputs")
                if not isinstance(opt_inputs, dict):
                    continue
                for sec in ("required", "optional"):
                    sub_data = opt_inputs.get(sec)
                    if not isinstance(sub_data, dict):
                        continue
                    for sub_name in sub_data:
                        if isinstance(sub_name, str) and sub_name and sub_name not in subfields:
                            subfields.append(sub_name)
            if subfields:
                result[combo_name] = subfields
    _DYNAMIC_COMBO_CACHE[cache_key] = result
    return result


def _get_input_tooltips(node_class, class_name=None) -> dict:
    """
    反射节点输入的 tooltip，返回 {字段名: tooltip 原文}

    DynamicCombo 内嵌字段使用真实键 "<主字段>_<子字段>"，
    与前端 i18n 的 inputs 键保持一致。
    """
    if node_class is None:
        return {}
    cache_key = class_name or id(node_class)
    if cache_key in _INPUT_TOOLTIP_CACHE:
        return _INPUT_TOOLTIP_CACHE[cache_key]
    try:
        input_types = node_class.INPUT_TYPES()
    except Exception:
        _INPUT_TOOLTIP_CACHE[cache_key] = {}
        return {}
    if not isinstance(input_types, dict):
        _INPUT_TOOLTIP_CACHE[cache_key] = {}
        return {}

    result = {}
    for section in ("required", "optional"):
        section_data = input_types.get(section)
        if not isinstance(section_data, dict):
            continue
        for field, spec in section_data.items():
            if not (isinstance(spec, (tuple, list)) and len(spec) >= 2
                    and isinstance(spec[1], dict)):
                continue
            tip = spec[1].get("tooltip")
            if isinstance(tip, str) and tip.strip():
                result[field] = tip.strip()
            if spec[0] == "COMFY_DYNAMICCOMBO_V3":
                for opt in (spec[1].get("options") or []):
                    if not isinstance(opt, dict):
                        continue
                    for sec in ("required", "optional"):
                        for sub, sub_spec in ((opt.get("inputs") or {}).get(sec) or {}).items():
                            if (isinstance(sub_spec, (tuple, list)) and len(sub_spec) >= 2
                                    and isinstance(sub_spec[1], dict)):
                                sub_tip = sub_spec[1].get("tooltip")
                                if isinstance(sub_tip, str) and sub_tip.strip():
                                    result[f"{field}_{sub}"] = sub_tip.strip()
    _INPUT_TOOLTIP_CACHE[cache_key] = result
    return result


def _get_input_field_names(node_class, class_name=None) -> list:
    """
    反射节点全部真实输入字段名（含没有 tooltip 的字段与 DynamicCombo 子字段）。

    只读取 INPUT_TYPES() 的字段键，不读取下拉选项值；用于在生成官方 nodeDefs 时
    为节点词典漏收的字段（如 KSampler 的 cfg）做名称兜底。
    """
    if node_class is None:
        return []
    try:
        input_types = node_class.INPUT_TYPES()
    except Exception:
        return []
    if not isinstance(input_types, dict):
        return []
    names = []
    seen = set()

    def add(name):
        if isinstance(name, str) and name and name not in seen:
            seen.add(name)
            names.append(name)

    for section in ("required", "optional"):
        section_data = input_types.get(section)
        if not isinstance(section_data, dict):
            continue
        for field, spec in section_data.items():
            add(field)
            if not (isinstance(spec, (tuple, list)) and len(spec) >= 2
                    and isinstance(spec[1], dict)):
                continue
            if spec[0] == "COMFY_DYNAMICCOMBO_V3":
                for opt in (spec[1].get("options") or []):
                    if not isinstance(opt, dict):
                        continue
                    for sec in ("required", "optional"):
                        for sub in ((opt.get("inputs") or {}).get(sec) or {}).keys():
                            add(f"{field}_{sub}")
    return names


def build_official_node_defs(locale, disabled_plugins=None) -> dict:
    """
    将本插件节点字典转换为 ComfyUI 官方 nodeDefs 语言包结构

    官方结构（对应前端 key）：
    {
        "ClassName": {
            "display_name": "...",                       # nodeDefs.<class>.display_name
            "description": "...",                        # nodeDefs.<class>.description
            "inputs": {"field": {"name": "..."}},        # nodeDefs.<class>.inputs.<field>.name
            "outputs": {"0": {"name": "..."}}            # nodeDefs.<class>.outputs.<index>.name
        }
    }
    官方 i18n 同时用 inputs.<field>.name 渲染端口名与控件显示名。

    Args:
        locale: 本插件语言代码（如 zh-CN），读取 locales/<locale>/Nodes
        disabled_plugins: 被禁用的翻译插件文件名列表（不含 .json）

    Returns:
        官方 nodeDefs 字典（无内容时返回空字典）
    """
    nodes_dict = get_nodes_translation(locale, disabled_plugins)
    if not nodes_dict:
        return {}
    # 全局菜单词条（含 tooltip 原文 → 译文），供 tooltip 查找
    menu_lookup = get_menu_translation(locale)

    try:
        import nodes as comfy_nodes
        node_mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {})
    except Exception:
        node_mappings = {}

    result = {}
    for class_name, node_def in nodes_dict.items():
        if not isinstance(node_def, dict):
            continue
        # 只保留当前已加载的节点类：字典里通常积累了大量已卸载节点的条目，
        # 全部写入会显著增大 /api/i18n 响应（前端首屏需要下载并合并）
        if node_mappings and class_name not in node_mappings:
            continue

        entry = {}
        title = node_def.get("title")
        if isinstance(title, str) and title.strip() and title != class_name:
            entry["display_name"] = title
        description = node_def.get("description")
        if isinstance(description, str) and description.strip():
            entry["description"] = description

        fields = {}
        for section in ("inputs", "widgets"):
            raw = node_def.get(section)
            if not isinstance(raw, dict):
                continue
            for key, value in raw.items():
                if _is_field_entry(key, value):
                    # inputs 与 widgets 共用同一命名空间；input 优先
                    fields.setdefault(key, {})["name"] = value
        # 下拉选项/按钮文案（如 "Just Resize"、"Select to add LoRA"）：
        # 与 easy-use 官方语言包结构一致，写入 inputs 供 Nodes 2.0 按文本匹配；
        # 这些键不是真实字段名，只影响显示，不参与字段名查询。
        options = node_def.get("options")
        if isinstance(options, dict):
            for key, value in options.items():
                if not isinstance(key, str) or not isinstance(value, str):
                    continue
                if not key or not value or key == value:
                    continue
                if len(key) > 64 or len(value) > 60:
                    continue
                fields.setdefault(key, {})["name"] = value
        # DynamicCombo 内嵌控件：把字典中的子字段译文映射到真实键
        # （<主字段>_<子字段>，如 resize_type_multiple）
        node_class = node_mappings.get(class_name) if node_mappings else None
        for combo_name, subfields in _get_dynamic_combo_subfields(node_class, class_name).items():
            for sub_name in subfields:
                prefixed = f"{combo_name}_{sub_name}"
                if prefixed in fields:
                    continue
                source = fields.get(sub_name)
                if source:
                    fields[prefixed] = dict(source)

        # tooltip：从节点字典（字段/tooltip 原文）或全局 Menus 词条取译文。
        # 只写 tooltip 字段，不参与 name，避免把长句当控件名。
        text_lookup = {}
        for section in ("inputs", "widgets"):
            raw = node_def.get(section)
            if not isinstance(raw, dict):
                continue
            for key, value in raw.items():
                if isinstance(key, str) and isinstance(value, str) and key != value:
                    text_lookup[key] = value
        for field_name, tip in _get_input_tooltips(node_class, class_name).items():
            if not isinstance(field_name, str) or field_name in ("inputs", "widgets", "options", "outputs", "title", "description"):
                continue
            if field_name not in fields and not any(field_name in (node_def.get(s) or {}) for s in ("inputs", "widgets")):
                continue
            translated_tip = text_lookup.get(tip) or menu_lookup.get(tip)
            if isinstance(translated_tip, str) and translated_tip and translated_tip != tip:
                fields.setdefault(field_name, {})["tooltip"] = translated_tip

        # 字段名兜底：节点词典（Nodes/<plugin>.json）里偶尔只收录了 tooltip 或漏了
        # 个别字段（例如 KSampler 的 cfg）。对真实后端输入字段，用全局 Menu 里的
        # 同名译文补齐 name；只接受与字段名实质不同的值（排除仅大小写不同的原样回写）。
        for field_name in _get_input_field_names(node_class, class_name):
            field_entry = fields.get(field_name)
            if field_entry and field_entry.get("name"):
                continue
            fallback = menu_lookup.get(field_name)
            if not isinstance(fallback, str) or not fallback.strip():
                continue
            if fallback == field_name or fallback.lower() == str(field_name).lower():
                continue
            if len(fallback) > 60:
                continue
            fields.setdefault(field_name, {})["name"] = fallback

        if fields:
            entry["inputs"] = fields

        outputs = _build_official_outputs(class_name, node_def.get("outputs"), node_mappings)
        if outputs:
            entry["outputs"] = outputs

        if entry:
            result[class_name] = entry

    return result


def _clear_official_i18n_cache():
    """
    清空 ComfyUI 的 /api/i18n 构建缓存

    CustomNodeManager.build_translations 带 @lru_cache，进程内只读取一次
    locales 目录；重新生成语言包后必须清缓存，浏览器刷新页面才能拿到新数据。
    """
    try:
        from app.custom_node_manager import CustomNodeManager
        CustomNodeManager.build_translations.cache_clear()
    except Exception:
        pass


def sync_official_node_defs(force: bool = False) -> bool:
    """
    同步官方 nodeDefs 语言包（供 Nodes 2.0 使用）

    - 翻译开启：按当前语言生成官方语言包
      只写入目标语言目录（如 zh），不把中文写进 locales/en：
      英文界面需要中文时由前端在运行时把同一份 nodeDefs 注入当前 composer 语言，
      关闭翻译时再还原英文快照，宿主默认状态始终干净。
    - 翻译关闭 / 目标语言为英文：删除本插件生成的全部语言包
    - 配置或字典未变化时跳过（force=True 时强制重建）

    Returns:
        是否写入或删除了文件
    """
    try:
        app_cfg = config.get_translation_app_config()
        enabled = bool(app_cfg.get("translation_enabled", True))
        locale = app_cfg.get("locale", "zh-CN")
        disabled = app_cfg.get("disabled_plugins", [])
        official = OFFICIAL_LOCALE_MAP.get(locale)

        locales_root = Path(LOCALES_DIR)
        if not locales_root.exists():
            return False

        # 目标目录集合：只写目标语言目录。翻译关闭或目标语言为英文时不生成。
        # 不再写 locales/en：那会让宿主在英文界面下也默认渲染中文，关闭翻译时无法干净还原。
        targets = set()
        if enabled and official != "en":
            if official:
                targets.add(official)

        target_files = {locales_root.joinpath(t, "nodeDefs.json") for t in targets}
        changed = False

        # 清理非目标语言的旧语言包（切换语言或关闭翻译时）
        for item in locales_root.iterdir():
            if not item.is_dir():
                continue
            stale = item.joinpath("nodeDefs.json")
            if not stale.is_file() or stale.resolve() in {p.resolve() for p in target_files}:
                continue
            try:
                stale.unlink()
                changed = True
            except Exception:
                pass

        if not target_files:
            if changed:
                _clear_official_i18n_cache()
                logger.info("翻译已关闭或目标语言为英文，已移除官方语言包")
            return changed

        # 增量判断：所有语言包均比源字典与配置新时无需重建
        if not force and all(p.is_file() for p in target_files):
            try:
                src_files = list(locales_root.joinpath(locale, "Nodes").glob("*.json"))
                src_files.append(locales_root.parent.joinpath("config.json"))
                newest = max(p.stat().st_mtime for p in src_files if p.exists())
                if min(p.stat().st_mtime for p in target_files) >= newest:
                    return False
            except Exception:
                pass

        data = build_official_node_defs(locale, disabled)
        if not data:
            # 无可用译文（如全部插件被禁用）：清掉可能残留的旧语言包
            for target in target_files:
                if target.is_file():
                    try:
                        target.unlink()
                        changed = True
                    except Exception:
                        pass
            if changed:
                _clear_official_i18n_cache()
            return changed

        text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        written = []
        for target in target_files:
            if target.is_file():
                try:
                    if target.read_text(encoding="utf-8") == text:
                        continue
                except Exception:
                    pass
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
            written.append(target)

        if written:
            _clear_official_i18n_cache()
            logger.info("官方语言包已同步：%s（%d 个节点，%d 字节）",
                        ", ".join(str(p) for p in written), len(data), len(text.encode("utf-8")))
        return changed or bool(written)
    except Exception as e:
        logger.warning("同步官方语言包失败：%s", e)
        return False


# ============================================================
# 官方 nodeDefs 自动补齐（从后端 /object_info 反射 + 前端内置官方语言包）
# ============================================================

# 由后端反射自动生成的词典文件名（位于 locales/<locale>/Nodes/，不手工编辑）
GENERATED_NODES_FILE = "AutoGenerated-Backend.json"

# 前端打包后的 nodeDefs 模块：`var e={...};export{... as default}`。
# 模块里只有对象/数组/字符串/数字/null，键名可带引号也可不带；字符串同时用
# 单引号、双引号或反引号包裹（无 ${} 插值）。下面的轻量解析器只接受这个子集，
# 不执行任何 JS 代码，也不依赖第三方库。
_JS_NODE_DEFS_LEXER = re.compile(
    r'\s*(?:'
    r'(?P<dq>"(?:[^"\\]|\\.)*")'
    r"|(?P<sq>'(?:[^'\\]|\\.)*')"
    r'|(?P<bq>`(?:[^`\\]|\\.)*`)'
    r'|(?P<punc>[{}\[\]:,])'
    r'|(?P<num>-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)'
    r'|(?P<ident>[A-Za-z_$][\w$]*)'
    r')'
)


def _js_unescape_string(raw):
    """把 JS 字符串字面量内容转为 Python 字符串（支持常见转义与 \\uXXXX）。"""
    body = raw[1:-1]
    if raw[0] == '"':
        try:
            return json.loads(raw)
        except Exception:
            pass
    if raw[0] == "'":
        body = body.replace("\\'", "'").replace('"', '\\"')
        try:
            return json.loads('"' + body + '"')
        except Exception:
            return body.replace("\\'", "'")
    # 模板字面量：无反引号/转义场景极少，按反斜杠转义简单处理
    try:
        return json.loads('"' + body.replace('"', '\\"').replace("\\`", "`") + '"')
    except Exception:
        return body


def _parse_js_object_literal(text, start=0):
    """解析 JS 对象/数组字面量（只含数据，无可执行表达式），返回 (value, end_pos)。"""
    # 只解析从 start 开始的对象字面量；模块里对象后面可能还有 `;` 或换行，去掉尾部噪声。
    text = text[start:].rstrip()
    while text.endswith(";"):
        text = text[:-1].rstrip()
    start = 0
    tokens = []
    pos = start
    n = len(text)
    while pos < n:
        m = _JS_NODE_DEFS_LEXER.match(text, pos)
        if not m or m.end() == pos:
            raise ValueError(f"unexpected JS token at {pos}: {text[pos:pos + 30]!r}")
        pos = m.end()
        kind = m.lastgroup
        if kind is None:
            continue
        if kind == "punc":
            tokens.append((kind, m.group(kind)))
        elif kind == "num":
            tokens.append(("value", json.loads(m.group(kind))))
        elif kind == "ident":
            word = m.group(kind)
            if word == "true":
                tokens.append(("value", True))
            elif word == "false":
                tokens.append(("value", False))
            elif word == "null":
                tokens.append(("value", None))
            else:
                tokens.append(("ident", word))
        else:
            tokens.append(("value", _js_unescape_string(m.group(kind))))
    idx = [0]

    def parse_value():
        if idx[0] >= len(tokens):
            raise ValueError("unexpected end of JS literal")
        kind, value = tokens[idx[0]]
        if kind == "punc" and value == "{":
            idx[0] += 1
            obj = {}
            while True:
                if idx[0] >= len(tokens):
                    raise ValueError("unterminated object")
                k, v = tokens[idx[0]]
                if k == "punc" and v == "}":
                    idx[0] += 1
                    return obj
                if k not in ("value", "ident") or isinstance(v, (dict, list, bool)) or v is None:
                    raise ValueError(f"bad object key at token {idx[0]}: {v!r}")
                v = str(v)
                idx[0] += 1
                if idx[0] >= len(tokens) or tokens[idx[0]] != ("punc", ":"):
                    raise ValueError(f"missing ':' at token {idx[0]}")
                idx[0] += 1
                obj[v] = parse_value()
                if idx[0] < len(tokens) and tokens[idx[0]] == ("punc", ","):
                    idx[0] += 1
        if kind == "punc" and value == "[":
            idx[0] += 1
            arr = []
            while True:
                if idx[0] >= len(tokens):
                    raise ValueError("unterminated array")
                if tokens[idx[0]] == ("punc", "]"):
                    idx[0] += 1
                    return arr
                arr.append(parse_value())
                if idx[0] < len(tokens) and tokens[idx[0]] == ("punc", ","):
                    idx[0] += 1
        if kind == "value":
            idx[0] += 1
            return value
        if kind == "ident":
            # 导出映射表 `{ExportName: aliasVar}` 的值是标识符；按变量名返回。
            idx[0] += 1
            return value
        raise ValueError(f"unexpected token {kind}:{value!r}")

    return parse_value(), pos


def _find_frontend_assets_dir():
    """定位已安装的 comfyui_frontend_package/static/assets 目录，找不到返回 None。"""
    import sys
    candidates = []
    for p in sys.path:
        if p and os.path.isdir(p):
            candidates.append(os.path.join(p, "comfyui_frontend_package", "static", "assets"))
    try:
        comfy_root = Path(__file__).resolve().parent.parent.parent
        candidates.append(str(comfy_root / ".venv" / "Lib" / "site-packages" / "comfyui_frontend_package" / "static" / "assets"))
    except Exception:
        pass
    for path in candidates:
        if os.path.isdir(path):
            return Path(path)
    return None


def _read_frontend_i18n_node_defs(locale="zh"):
    """
    读取前端内置官方语言包中的 nodeDefs（只读静态解析，不执行任何 JS）。

    不同前端版本的打包文件名带内容哈希，因此从 i18n-*.js 的 locale 映射表里
    解析 `"./zh/nodeDefs.json":()=>import("./nodeDefs-XXXX.js")` 定位模块文件。
    """
    assets = _find_frontend_assets_dir()
    if not assets:
        return {}
    try:
        i18n_file = None
        for f in sorted(assets.glob("i18n-*.js")):
            text = f.read_text(encoding="utf-8", errors="replace")
            if f"./{locale}/nodeDefs.json" in text:
                i18n_file = f
                break
        if i18n_file is None:
            return {}
        text = i18n_file.read_text(encoding="utf-8", errors="replace")
        m = re.search(r'"\./' + re.escape(locale) + r'/nodeDefs\.json":\(\)=>\w+\(\(\)=>import\(`\./([^`]+)`\)', text)
        if not m:
            return {}
        module_file = assets / m.group(1)
        if not module_file.is_file():
            return {}
        module_text = module_file.read_text(encoding="utf-8", errors="replace")
        export_pos = module_text.rfind("export{")
        if export_pos < 0:
            return {}
        export_block = module_text[export_pos:]
        em = re.search(r"\b([A-Za-z_$][\w$]*)\s+as\s+default\b", export_block)
        if not em:
            return {}
        alias = em.group(1)
        body = module_text[:export_pos]
        # 模块结构：每个节点定义是独立变量 `var e={display_name:...},t={...},...;`，
        # 末尾 `nb={APG:e,ARVideoI2V:t,...}` 把导出名映射到这些变量，`nb as default`。
        # 因此这里按顶层声明位置切出每个变量，再解析 default 映射表并按别名取值。
        variables = {}
        # 扫描顶层（花括号/方括号深度为 0、字符串之外）的 `name={` 声明；
        # 每个定义以独立变量保存，属性顺序不固定（display_name 可能在后）。
        depth = 0
        in_string = None
        i = 0
        n = len(body)
        decls = []
        while i < n:
            ch = body[i]
            if in_string:
                if ch == "\\":
                    i += 2
                    continue
                if ch == in_string:
                    in_string = None
            elif ch in ("`", '"', "'"):
                in_string = ch
            elif ch in "{[":
                depth += 1
            elif ch in "}]":
                depth -= 1
            elif depth == 0 and ch == "=" and i + 1 < n and body[i + 1] == "{":
                j = i - 1
                while j >= 0 and body[j].isspace():
                    j -= 1
                k = j
                while k >= 0 and (body[k].isalnum() or body[k] in "_$"):
                    k -= 1
                name = body[k + 1:j + 1]
                if name and re.match(r"^[A-Za-z_$][\w$]*$", name):
                    decls.append((name, i + 1))
            i += 1
        for idx, (name, start) in enumerate(decls):
            end = decls[idx + 1][1] - 1 if idx + 1 < len(decls) else n
            # 截到下一个声明前的最后一个 `}`，解析器遇到尾部噪声会忽略。
            try:
                value, _ = _parse_js_object_literal(body[start:end])
            except Exception:
                continue
            if isinstance(value, dict):
                variables[name] = value
        default_value = variables.get(alias)
        if isinstance(default_value, dict):
            # default 若是导出映射表 `{ExportName: aliasVar}`（值均为变量名字符串），
            # 按映射取回每个节点定义；否则它本身就是单个节点定义。
            values = list(default_value.values())
            if values and any(isinstance(v, str) and v in variables for v in values):
                result = {}
                for export_name, var_name in default_value.items():
                    # 映射表里多数值是变量名字符串（如 `KSampler:Vo`），少数导出键
                    # 直接内联了对象字面量（如 `"Video Slice":{...}`），两种都接受。
                    target = variables.get(var_name) if isinstance(var_name, str) else var_name
                    if isinstance(target, dict):
                        result[export_name] = target
                return result
            return default_value
        return {}
    except Exception as e:
        logger.debug("读取前端内置 nodeDefs 失败：%s", e)
        return {}


def _collect_backend_object_info():
    """
    在 ComfyUI 进程内收集当前已加载节点的 /object_info 等价定义。

    直接读取 nodes.NODE_CLASS_MAPPINGS 并调用各节点的 INPUT_TYPES()，与
    ComfyUI server.get_object_info 使用同一数据源；不需要启动额外 HTTP 请求，
    也不会在启动钩子里等待自身服务。失败时返回空字典。
    """
    try:
        import nodes as comfy_nodes
        mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}) or {}
        display_map = getattr(comfy_nodes, "NODE_DISPLAY_NAME_MAPPINGS", {}) or {}
        out = {}
        for class_name, cls in mappings.items():
            try:
                try:
                    from comfy_api.internal import _ComfyNodeInternal
                    is_v3 = issubclass(cls, _ComfyNodeInternal)
                except Exception:
                    is_v3 = False
                if is_v3:
                    info = cls.GET_NODE_INFO_V1()
                else:
                    info = {
                        "input": cls.INPUT_TYPES(),
                        "output": list(getattr(cls, "RETURN_TYPES", ()) or ()),
                        "output_name": list(getattr(cls, "RETURN_NAMES", ()) or getattr(cls, "RETURN_TYPES", ()) or ()),
                        "display_name": display_map.get(class_name, class_name),
                        "description": getattr(cls, "DESCRIPTION", "") or "",
                        "python_module": getattr(cls, "RELATIVE_PYTHON_MODULE", "nodes"),
                    }
                    if hasattr(cls, "OUTPUT_TOOLTIPS"):
                        info["output_tooltips"] = list(cls.OUTPUT_TOOLTIPS)
                if isinstance(info, dict):
                    out[class_name] = info
            except Exception:
                continue
        return out
    except Exception as e:
        logger.debug("反射后端节点定义失败：%s", e)
        return {}


def _has_cjk_text(text):
    return isinstance(text, str) and any("\u3400" <= ch <= "\u9fff" for ch in text)


def _find_nodes_file_for_class(class_name, nodes_dir):
    """在 Nodes 词典目录中查找已收录某节点类的文件（按文件名排序，稳定返回）。"""
    if not os.path.isdir(nodes_dir):
        return None
    for fname in sorted(os.listdir(nodes_dir)):
        if not fname.endswith(".json"):
            continue
        path = Path(nodes_dir) / fname
        data = try_get_json(path)
        if isinstance(data, dict) and class_name in data:
            return path
    return None


def backfill_node_dictionaries(locale="zh-CN", disabled_plugins=None):
    """
    自动补齐当前已加载后端节点的词典缺口（不调用 LLM，不覆盖已有译法）。

    1. 反射当前 ComfyUI 已加载的全部节点类（含 v3 节点）；
    2. 只读解析前端内置官方 zh nodeDefs；
    3. 对本插件节点词典中完全缺失的节点类：仅把官方已有中文的标题/描述/字段名写入
       Nodes/AutoGenerated-Backend.json（其他字段留给运行时兜底或后续翻译）；
    4. 对已收录但缺中文 title/description 的节点、缺中文的字段：用官方 zh 补入。
    5. 由 sync_official_node_defs 统一编译为官方 nodeDefs.json。

    Returns:
        {"classes_added": int, "fields_added": int, "titles_added": int}
    """
    stats = {"classes_added": 0, "fields_added": 0, "titles_added": 0}
    try:
        nodes_dir = Path(LOCALES_DIR) / locale / "Nodes"
        if not nodes_dir.is_dir():
            return stats
        info = _collect_backend_object_info()
        if not info:
            return stats
        official_zh = _read_frontend_i18n_node_defs("zh")
        if not official_zh:
            return stats

        existing = get_nodes_translation(locale, disabled_plugins)
        added = {}
        for class_name in info.keys():
            if class_name in existing:
                continue
            zh = official_zh.get(class_name)
            if not isinstance(zh, dict):
                continue
            entry = {}
            display = zh.get("display_name")
            if _has_cjk_text(display):
                entry["title"] = display.strip()
            desc = zh.get("description")
            if _has_cjk_text(desc):
                entry["description"] = desc.strip()
            inputs = {}
            for field, spec in (zh.get("inputs") or {}).items():
                if isinstance(spec, dict) and _has_cjk_text(spec.get("name")):
                    inputs[field] = spec["name"].strip()
            if inputs:
                entry["inputs"] = inputs
            outputs = {}
            backend_names = info.get(class_name, {}).get("output_name") or []
            for idx, spec in (zh.get("outputs") or {}).items():
                if not (isinstance(spec, dict) and _has_cjk_text(spec.get("name"))):
                    continue
                key = backend_names[int(idx)] if idx.isdigit() and int(idx) < len(backend_names) else str(idx)
                if isinstance(key, str) and key:
                    outputs[key] = spec["name"].strip()
            if outputs:
                entry["outputs"] = outputs
            if entry:
                added[class_name] = entry
        if added:
            gen_path = nodes_dir / GENERATED_NODES_FILE
            current = try_get_json(gen_path) if gen_path.is_file() else {}
            if not isinstance(current, dict):
                current = {}
            for class_name, entry in added.items():
                if class_name not in current:
                    current[class_name] = entry
                    stats["classes_added"] += 1
                    stats["fields_added"] += len(entry.get("inputs") or {})
            _write_json_atomic(gen_path, dict(sorted(current.items())))
            existing.update(added)

        # 已有节点：只补官方有中文且本地缺失的标题/描述/字段中文名
        changed_files = {}
        for class_name, zh in official_zh.items():
            ours = existing.get(class_name)
            if not isinstance(ours, dict) or not isinstance(zh, dict):
                continue
            path = _find_nodes_file_for_class(class_name, nodes_dir)
            if path is None:
                continue
            data = changed_files.get(path)
            if data is None:
                data = try_get_json(path)
                if not isinstance(data, dict):
                    continue
                changed_files[path] = data
            ours = data.get(class_name)
            if not isinstance(ours, dict):
                continue
            dirty = False
            display = zh.get("display_name")
            if _has_cjk_text(display) and not ours.get("title"):
                ours["title"] = display.strip()
                stats["titles_added"] += 1
                dirty = True
            desc = zh.get("description")
            if _has_cjk_text(desc) and not ours.get("description"):
                ours["description"] = desc.strip()
                stats["fields_added"] += 1
                dirty = True
            for section in ("inputs", "widgets"):
                raw = ours.get(section)
                if not isinstance(raw, dict):
                    continue
                for field, spec in (zh.get("inputs") or {}).items():
                    if field not in raw or not isinstance(spec, dict):
                        continue
                    name = spec.get("name")
                    if not _has_cjk_text(name):
                        continue
                    cur = raw.get(field)
                    if isinstance(cur, str) and not _has_cjk_text(cur) and cur == field:
                        raw[field] = name.strip()
                        stats["fields_added"] += 1
                        dirty = True
            if dirty and path.name != GENERATED_NODES_FILE:
                _write_json_atomic(path, data)

        if stats["classes_added"] or stats["fields_added"] or stats["titles_added"]:
            logger.info("节点词典自动补齐：新增 %d 个节点类、%d 个字段、%d 个标题",
                        stats["classes_added"], stats["fields_added"], stats["titles_added"])
        return stats
    except Exception as e:
        logger.warning("节点词典自动补齐失败：%s", e)
        return stats

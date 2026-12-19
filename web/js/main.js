/**
 * ComfyUI-Translation 主逻辑模块
 *
 * 翻译功能基于以下两个开源项目修改而来：
 * - AIGODLIKE-ComfyUI-Translation (https://github.com/AIGODLIKE/AIGODLIKE-ComfyUI-Translation)
 * - ComfyUI-DD-Translation
 */

// ComfyUI 已废弃 /scripts/app.js 等 legacy 导入路径，改用运行时全局对象
// （window.comfyAPI 由前端在加载扩展前挂载；window.app 兼容更早的版本）
const app = window.comfyAPI?.app?.app || window.app;
import { applyMenuTranslation, observeFactory, restoreDomTranslations, restoreNodeDomText, resumeDomWidgetObservers, stopMenuTranslation, translateAllDom, translateCustomDomWidgets } from "./MenuTranslate.js";
import { registerSettings, addPanelButtons, setupPluginManager } from "./SettingsPanel.js";
import {
  registerLabelAdapter,
  findLabelAdapters,
  collectWidgetTranslations,
  syncAdaptersForNode,
  restoreAdaptersForNode,
  patchAdapters,
} from "./label_adapters.js";
import { rgthreeLabelAdapter } from "./adapters/rgthree.js";
import { displayOverlay } from "./display_overlay.js";
import {
  isAlreadyTranslatedText,
  isAlreadyTranslated,
  nativeTranslatedSettings,
  isTranslationEnabled,
  isOptionTranslationEnabled,
  initConfig,
  currentConfig,
  translatedValueSet,
  error
} from "./utils.js";

export class TUtils {
  static T = {
    Menu: {},
    Nodes: {},
    NodeCategory: {},
  };

  /** 显示层叠加管理器（实时切换 / 宿主回写隔离 / 序列化挂起）。 */
  static overlay = displayOverlay;

  /** 配置叠加管理器：把“已知译文”判定与中文检测接入统一账本。 */
  static configureOverlay() {
    try {
      displayOverlay.configure({
        isKnownTranslation: (text) => isAlreadyTranslatedText(text),
        containsCjk: (text) => TUtils.containsCjk(text),
      });
    } catch (e) { /* 忽略 */ }
  }

  /** 叠加激活状态（= 翻译开关；主开关决定 getter 返回 base 还是 translated）。 */
  static setOverlayActive(enabled) {
    try {
      displayOverlay.configure({
        isKnownTranslation: (text) => isAlreadyTranslatedText(text),
        containsCjk: (text) => TUtils.containsCjk(text),
      });
      TUtils.syncOverlayCustomFlags();
      displayOverlay.setActive(!!enabled);
    } catch (e) { /* 忽略 */ }
  }

  /** 把宿主/用户设置的“自定义标题/自定义标签”同步给叠加层（用户输入优先于翻译覆盖）。 */
  static syncOverlayCustomFlags() {
    try {
      const graph = (window.comfyAPI?.app?.app || window.app)?.graph;
      for (const node of this.collectAllNodes(graph)) {
        if (!node) continue;
        const rec = displayOverlay._records.get(node);
        if (rec && node._translation_custom_title) rec.custom = true;
        for (const key of ["widgets", "inputs", "outputs"]) {
          const arr = node[key];
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            if (!item) continue;
            const itemRec = displayOverlay._records.get(item);
            if (!itemRec || itemRec.custom) continue;
            if (this.isCustomWidgetLabel(item) || (key !== "widgets" && this.isUserCustomLabel(item, node))) {
              itemRec.custom = true;
            }
          }
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  static async syncTranslation(OnFinished = () => {}, force = false) {
    try {
      const enabled = isTranslationEnabled();
      const locale = currentConfig.locale;
      if (!TUtils._dictCache) TUtils._dictCache = new Map();

      // 字典按语言缓存：关闭翻译/切换开关时直接复用上次结果，
      // 不再等待网络请求，标题栏与节点可以在同一帧内恢复/翻译。
      // force=true 用于翻译写入后强制重新拉取，跳过缓存。
      if (force) TUtils._dictCache.delete(locale);
      let dict = TUtils._dictCache.get(locale);
      // 缓存里没有 Nodes 视为不完整（早期请求失败/后端未就绪），丢弃后重新拉取
      if (dict && (!dict.Nodes || Object.keys(dict.Nodes).length === 0)) {
        dict = null;
        TUtils._dictCache.delete(locale);
      }

      if (dict) {
        TUtils.buildTranslatedValueSet(dict);
      } else {
        translatedValueSet.clear();
        TUtils._translatedValueSetSource = null;
        // 首次加载/首次切换该语言：拉取字典并缓存
        dict = { Menu: {}, Nodes: {}, NodeCategory: {} };
        try {
          const response = await fetch("./translation_node/get_translation", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: `locale=${locale}`
          });

          if (!response.ok) {
            throw new Error(`请求翻译数据失败: ${response.status} ${response.statusText}`);
          }

          dict = TUtils.normalizeTranslationDict(await response.json());
          TUtils.buildTranslatedValueSet(dict);
          // 只有拿到节点字典才缓存，避免把不完整字典长期留在缓存里
          if (dict.Nodes && Object.keys(dict.Nodes).length) {
            TUtils._dictCache.set(locale, dict);
          }
        } catch (e) {
          error("获取翻译数据失败:", e);
        }
      }

      // 关闭状态下字典对外不可用（TUtils.T 置空），避免误应用；
      // 但 translatedValueSet 已保留，供还原逻辑识别残留译文。
      TUtils.T = enabled ? dict : { Menu: {}, Nodes: {}, NodeCategory: {} };

      // 字典版本号：切换语言/重新同步后，绘制兜底立即重新扫描所有节点
      TUtils._dictVersion = (TUtils._dictVersion || 0) + 1;

      // 叠加层激活状态与翻译开关/字典就绪同步：字典加载完成前 getter 无译文可返回，
      // 加载完成后立即生效（首帧加载场景）。
      TUtils.configureOverlay();
      displayOverlay.setActive(!!enabled);

      // 暴露当前翻译字典给其他模块（顶部按钮等按字典显示译文）
      window.__UiTranslated = TUtils.T;

      // 字典就绪后补扫一次：节点 DOM 可能晚于字典加载完成
      TUtils.scheduleNodeDomSync();
      // 已渲染的界面面板（如右侧属性面板）也补一次全量翻译
      if (enabled) translateAllDom(TUtils.T);
      // 注入 vue-i18n 消息：官方组件（右侧面板标题/标签等）首帧即中文
      TUtils.injectI18nTranslations(enabled);
      // 通用动态文案模板（`Enable ${title}` 等）随词典同步重建
      TUtils.installDynamicLabelTemplates();

      OnFinished();
    } catch (err) {
      error("同步翻译过程出错:", err);
      OnFinished();
    }
  }

  /** 规范化后端字典：合并分类到 Menu、提取节点标题 */
  static normalizeTranslationDict(resp) {
    const dict = { Menu: {}, Nodes: {}, NodeCategory: {}, NodeDefs: {} };
    for (const key of Object.keys(dict)) {
      dict[key] = (resp && resp[key]) || {};
    }

    // 合并分类到菜单中（复制一份，避免修改后端返回对象/缓存源）
    dict.Menu = Object.assign({}, dict.Menu, dict.NodeCategory || {});

    // 提取 Node 中 key 到 Menu
    for (const key in dict.Nodes) {
      const node = dict.Nodes[key];
      if (node && node["title"]) {
        dict.Menu[key] = node["title"] || key;
      }
    }
    return dict;
  }

  /** 构建“已翻译文本”集合，供恢复逻辑识别残留译文 */
  static buildTranslatedValueSet(dict) {
    // 同一份字典对象（_dictCache 命中且未经 force 重建）直接复用已构建的集合：
    // 切换开关时字典内容不变，避免每次重建约 5000 条文本集合（实测 ~67ms）。
    if (dict && TUtils._translatedValueSetSource === dict) return;
    translatedValueSet.clear();
    TUtils._translatedValueSetSource = dict || null;
    if (!dict) return;

    // ---- 提取所有字典内容 ----
    for (const d of [dict.Menu, dict.NodeCategory]) {
      if (!d) continue;
      for (const [key, val] of Object.entries(d)) {
        // 跳过 value==key 以及仅大小写不同的原样回写（如 SIGMAS/sigmas → Sigmas）：
        // 它们不是真正的译文，否则会把 "Sigmas" 这类正常英文词误判成已翻译而永远跳过。
        if (val && typeof val === 'string' && key !== val && key.toLowerCase() !== val.toLowerCase()) {
          translatedValueSet.add(val);
        }
      }
    }
    for (const nodeKey in dict.Nodes) {
      const nodeDict = dict.Nodes[nodeKey];
      if (!nodeDict) continue;
      if (nodeDict.title && typeof nodeDict.title === 'string' && nodeDict.title !== nodeKey) translatedValueSet.add(nodeDict.title);
      for (const cat of ['inputs', 'outputs', 'widgets']) {
        if (nodeDict[cat]) {
          for (const [key, val] of Object.entries(nodeDict[cat])) {
            // 跳过 value==key 与仅大小写不同的原样回写：未翻译原文不视为已翻译
            if (val && typeof val === 'string' && key !== val && key.toLowerCase() !== val.toLowerCase()) {
              translatedValueSet.add(val);
            }
          }
        }
      }
    }
  }

  /**
   * 查找对象 label 属性的描述符：先看自有属性，再沿原型链向上找。
   * 新版 ComfyUI 的 widget label 是原型访问器（继承自 BaseWidget/具体 Widget 类），
   * 仅检查 Object.getPrototypeOf(item) 会漏掉更上层的访问器。
   */
  static findLabelDescriptor(obj) {
    let current = obj;
    let depth = 0;
    while (current && depth < 12) {
      const desc = Object.getOwnPropertyDescriptor(current, "label");
      if (desc) return desc;
      current = Object.getPrototypeOf(current);
      depth++;
    }
    return null;
  }

  /**
   * 给下拉控件安装选项显示名映射（getOptionLabel）
   *
   * 新版前端（1.59+）在渲染下拉列表前会调用该函数，因此选项在弹层打开时
   * 直接就是译文，不需要等 DOM 插入后再做文本替换（消除可见延迟）。
   * 只影响显示，控件值/工作流序列化保持英文原值。
   */
  static ensureComboOptionLabel(widget) {
    if (!widget || widget.type !== "combo") return;
    const options = widget.options;
    if (!options || typeof options.getOptionLabel === "function") return;
    options.getOptionLabel = (value) => {
      if (value === null || value === undefined) return "";
      const text = String(value);
      const menu = TUtils.T?.Menu;
      return (menu && menu[text]) || text;
    };
  }

  /**
   * 通用动态文案模板翻译（不绑定任何插件名）。
   *
   * 许多第三方节点用 `Verb ${动态值}` 构造控件显示文案（如 rgthree 原生 toggle 行的
   * `Enable ${title}`、按钮的 `Add ${name}`）。这里按通用模板表匹配，只返回显示译文，
   * 绝不改写 widget.name/value 等被插件用于匹配或序列化的字段。
   *
   * @param {string} raw 运行时原始文案（通常为 widget.name）
   * @param {{name?:string}} [widget] 可选控件对象（保留参数位，便于以后按控件类型扩展）
   * @returns {string|null} 译文；无匹配或禁用翻译时返回 null
   */
  static translateDynamicLabelTemplate(raw, widget = null) {
    try {
      if (!isTranslationEnabled()) return null;
      if (typeof raw !== "string") return null;
      const text = raw.trim();
      if (!text) return null;
      const templates = TUtils._dynamicLabelTemplates;
      if (!templates) return null;
      for (const [pattern, make] of templates) {
        const m = pattern.exec(text);
        if (!m) continue;
        const rest = (m[1] || "").trim();
        if (!rest) continue;
        const title = this.resolveDynamicTemplateValue(rest, widget);
        const translated = make(title);
        if (typeof translated === "string" && translated && translated !== raw) return translated;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 解析模板占位符的动态值：若它仍是英文（如目标节点类名 `ManualSigmas`），
   * 先按节点词典/宿主 nodeDefs 反查中文标题；已是中文或找不到译文则原样保留。
   */
  static resolveDynamicTemplateValue(value, widget = null) {
    let title = value;
    if (title && !this.containsCjk(title)) {
      const nodes = this.T?.Nodes || {};
      const direct = nodes[title]?.title;
      if (typeof direct === "string" && direct && direct !== title) {
        title = direct;
      } else {
        const target = widget?.targetNode;
        const cls = target?.constructor?.comfyClass || target?.constructor?.type || target?.type;
        const byClass = cls ? nodes[cls]?.title : null;
        if (typeof byClass === "string" && byClass) {
          title = byClass;
        } else {
          const orig = target?.constructor?._uiiaiii_orig_title;
          const byOrig = orig ? nodes[orig]?.title : null;
          if (typeof byOrig === "string" && byOrig) title = byOrig;
        }
      }
      if (title === value) {
        const host = this.getHostNodeDef(title);
        if (host && typeof host.display_name === "string" && host.display_name && host.display_name !== title) {
          title = host.display_name;
        }
      }
    }
    return title;
  }

  /** 安装通用动态文案模板表（按当前界面语言取词，缺省中文）。 */
  static installDynamicLabelTemplates() {
    // 动词译文优先取 Menu 词典；词典尚未同步（T 为空）时回退到内置常用 UI 译文，
    // 只有确实表示界面动作的中文动词才允许生成模板，避免把数学/颜色类歧义词
    // （如 Add→相加、Clear→晴朗、Open→开运算）带入动态文案。
    const t = (en, zh) => {
      const v = this.T?.Menu?.[en];
      return (typeof v === "string" && this.containsCjk(v)) ? v : zh;
    };
    const verbs = [
      ["Enable", "启用"], ["Disable", "禁用"], ["Mute", "静音"], ["Unmute", "取消静音"],
      ["Bypass", "绕过"], ["Unbypass", "取消绕过"], ["Toggle", "切换"],
      ["Add", "添加"], ["Remove", "移除"], ["Edit", "编辑"], ["Rename", "重命名"],
      ["Select", "选择"], ["Delete", "删除"], ["Save", "保存"], ["Load", "加载"],
      ["Copy", "复制"], ["Paste", "粘贴"], ["Show", "显示"], ["Hide", "隐藏"],
      ["Open", "打开"], ["Close", "关闭"], ["Search", "搜索"], ["Filter", "筛选"],
      ["Sort", "排序"], ["Reset", "重置"], ["Clear", "清除"], ["Apply", "应用"],
      ["Confirm", "确认"], ["Create", "创建"], ["Insert", "插入"], ["Run", "运行"],
      ["Stop", "停止"], ["Start", "启动"], ["Refresh", "刷新"], ["Download", "下载"],
      ["Upload", "上传"], ["Export", "导出"], ["Import", "导入"], ["New", "新建"],
      ["View", "查看"], ["Use", "使用"], ["Pin", "固定"], ["Unpin", "取消固定"],
      ["Expand", "展开"], ["Collapse", "折叠"], ["Randomize", "随机化"], ["Locate", "定位"],
      ["Jump to", "跳转到"], ["Go to", "转到"], ["Move to", "移到"], ["Convert to", "转换为"],
      ["Enable all", "全部启用"], ["Disable all", "全部禁用"], ["Mute all", "全部静音"],
      ["Unmute all", "全部取消静音"], ["Bypass all", "全部绕过"], ["Unbypass all", "全部取消绕过"],
      ["Toggle all", "全部切换"], ["Show all", "显示全部"], ["Hide all", "全部隐藏"],
      ["Use last", "使用上次"], ["Reset to", "重置为"], ["Set to", "设为"],
    ];
    const templates = [];
    for (const [en, zh] of verbs) {
      const zhVerb = t(en, zh);
      if (!zhVerb || zhVerb === en) continue;
      if (!this.containsCjk(zhVerb)) continue;
      templates.push([new RegExp("^" + en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s+(.+)$"), (v) => `${zhVerb} ${v}`]);
    }
    this._dynamicLabelTemplates = templates;
  }

  /**
   * 把适配器返回的显示译文写入 widget.label，并走统一账本（原文 / 已应用译文）。
   * 用户手动改过的中文显示名保持不动；适配器只提供显示层译文，不碰其它字段。
   */
  static applyAdapterWidgetTranslation(widget, translated) {
    if (!widget || typeof translated !== "string" || !translated) return;
    // 原生 widget / slot 优先走叠加层（getter 按开关返回译文/原文，不改底层字段）。
    if (this.overlaySetWidgetLabel(widget, translated)) return;
    const raw = typeof widget.name === "string" ? widget.name : "";
    const shown = (typeof widget.label === "string" && widget.label) ? widget.label : raw;
    // 当前显示已经是目标译文：补齐原文账本即可。
    if (translated === shown) {
      if (widget._uiiaiii_orig_label === undefined) {
        this.recordItemLabelOrigin(widget, raw === shown ? null : raw);
      }
      widget._uiiaiii_applied = translated;
      return;
    }
    // 用户手动改过的中文显示名：尊重用户输入，不覆盖。
    if (this.isCustomWidgetLabel(widget)) return;
    // 外部（官方 i18n / 历史版本）写入的已知译文不是用户原文：原文回退到 name。
    if (typeof widget.label === "string" && widget.label && widget.label !== raw
        && isAlreadyTranslatedText(widget.label) && widget._uiiaiii_orig_label === undefined) {
      this.recordItemLabelOrigin(widget, raw);
    }
    if (widget._uiiaiii_orig_label === undefined) {
      this.recordItemLabelOrigin(widget, (typeof widget.label === "string" && widget.label) ? widget.label : null);
    }
    widget._uiiaiii_applied = translated;
    if (widget.label !== translated) widget.label = translated;
  }

  /**
   * 可选标签适配器的统一上下文：把核心能力（开关、词典、账本）交给适配器，
   * 适配器本身不直接读写核心内部状态。
   */
  static getLabelAdapterContext() {
    return {
      isEnabled: isTranslationEnabled,
      TUtils: TUtils,
      isAlreadyTranslatedText,
      containsCjk: (text) => TUtils.containsCjk(text),
      recordItemLabelOrigin: (item, orig) => TUtils.recordItemLabelOrigin(item, orig),
      restoreItemLabel: (item) => TUtils.restoreItemLabel(item),
    };
  }

  /**
   * 绘制前确保节点控件的显示名已翻译（成本极低：Set 查找 + 缓存）
   *
   * 覆盖场景：插件在运行时反复改写控件 label（如 cw.label = "detector_confidence"），
   * 晚于 nodeCreated 的翻译时机；绘制前兜底可保证界面始终显示译文。
   */
  static translateNodeWidgetLabels(node) {
    try {
      const widgets = node?.widgets;
      if (!widgets || !widgets.length) return;

      // 可选插件适配器：只对已注册且匹配的适配器生效；普通节点不产生额外开销。
      // 适配器负责识别插件特有的控件形状（如原生 toggle 行 / 旧版 DOM widget）。
      const adapterCtx = this.getLabelAdapterContext();
      if (isTranslationEnabled()) {
        syncAdaptersForNode(node, adapterCtx);
      } else {
        restoreAdaptersForNode(node, adapterCtx);
      }
      // 确保节点标题与所有原生控件/端口都已安装响应式叠加访问器。
      // 普通节点的安装是一次性的，已安装对象直接命中 WeakMap，成本极低。
      if (!this.isSubgraphNode(node)) {
        try {
          displayOverlay.installNodeTitle(node);
          for (const w of widgets) if (w) displayOverlay.installWidget(w);
          for (const key of ["inputs", "outputs"]) {
            const arr = node[key];
            if (!Array.isArray(arr)) continue;
            for (const item of arr) {
              if (!item) continue;
              // 首次安装；已安装对象在宿主 reload/configure 后自动修复访问器与译文缓存。
              displayOverlay.syncSlotOverlay(item);
            }
          }
        } catch (e) { /* 忽略 */ }
      }
      // 适配器通过 translateWidget 返回的显示译文，统一交给核心写入账本，
      // 适配器本身不直接改字段（保证 name/value 等被插件用于匹配的字段不被触碰）。
      const adapterWidgets = new Set();
      if (isTranslationEnabled()) {
        for (const entry of collectWidgetTranslations(node, adapterCtx)) {
          adapterWidgets.add(entry.widget);
          displayOverlay.markAdapterManaged(entry.widget);
          this.applyAdapterWidgetTranslation(entry.widget, entry.translated);
        }
      }

      // 子图容器的控件是内部控件投影，显示名以子图输入定义为准，跳过翻译
      if (this.isSubgraphNode(node)) return;

      if (!isTranslationEnabled()) {
        // 关闭翻译：叠加层对象只需清缓存（getter 已返回 base）；未安装的走旧还原。
        for (const w of widgets) {
          if (!w) continue;
          if (displayOverlay.isManaged(w)) {
            const rec = displayOverlay._records.get(w);
            if (rec && rec.kind === "widgetLabel") displayOverlay.clearWidgetLabel(w);
            continue;
          }
          this.restoreItemLabel(w);
        }
        return;
      }

      // 每次绘制都检查：插件运行时改写/重建控件后，下一帧即可补回译文。
      // 控件显示名未变化时会逐项直接跳过；字典版本号保留给切换语言/重新同步使用。
      const menuT = this.T.Menu || {};
      const nodesT = this.T.Nodes || {};
      const classType = node.constructor?.comfyClass || node.constructor?.type;
      // 节点级字典优先，但缺失时回落到全局 Menu（如 RG 动态生成的按钮、第三方节点的通用字段名）。
      const widgetDict = (classType && nodesT[classType]?.widgets) || {};
      const nodeTitleT = classType && nodesT[classType]?.title;
      const hostDef = this.getHostNodeDef(classType);
      for (const w of widgets) {
        if (!w) continue;
        // 原生 widget：安装响应式 _state.label 叠加访问器（getter 按开关返回译文/原文）。
        // 无法安装时返回 null，后续走原有直接写入回退。
        try { displayOverlay.installWidget(w); } catch (e) { /* 忽略 */ }
        // 已有适配器接管的控件（如原生 toggle 行）不再走通用字段/Menu 查词，
        // 避免把动态 name 记成已处理或覆盖适配器写入的显示译文。
        if (adapterWidgets.has(w)) continue;
        if (findLabelAdapters(node, w).some((a) => typeof a.translateWidget === "function")) continue;
        // 下拉选项：渲染前映射显示名，避免弹层打开后再替换文本
        this.ensureComboOptionLabel(w);
        // 撤销异常长的控件名（官方语言包/历史脏字典可能把 tooltip 整句写进 label）
        if (typeof w.label === "string" && this.isOversizedFieldLabel(w.name, w.label)) {
          delete w.label;
        }
        // 显示名优先 label，其次 name
        const shown = (typeof w.label === "string" && w.label) ? w.label : w.name;
        if (typeof shown !== "string" || !shown) continue;
        // 字典以控件内部名为 key；插件改写 label 时按 label 兜底。
        // DynamicCombo 子字段的 name 是 "format.bit_depth"，字典键为 "format_bit_depth"。
        const dottedKey = typeof w.name === "string" && w.name.includes(".")
          ? w.name.replace(/\./g, "_") : "";
        // 按内部 name 查译文：即使当前 label 已是旧译文或已被还原，也能重新算出目标译文。
        // 通用歧义过滤：Menu 词典里混有算法/颜色/数学等短词（如 clear→晴朗、close→闭运算、
        // open→开运算、play→游乐元素、add→相加、next→后向插值），按钮内部名恰好是这些
        // 全小写短词时不能直接当 UI 动作翻译。只接受节点词典的显式字段译文，或
        // Title Case 的界面词条（Clear/Close/Open/Play/Add/Next…），除非当前已是目标语言。
        const isAmbiguousMenuKey = (key) =>
          typeof key === "string" && /^[a-z][a-z0-9_-]{0,7}$/.test(key);
        let translated = (w.name && widgetDict[w.name])
          || (dottedKey && widgetDict[dottedKey])
          || (w.name && !isAmbiguousMenuKey(w.name) && menuT[w.name])
          || widgetDict[shown] || (!isAmbiguousMenuKey(shown) && menuT[shown]);
        // 宿主官方 nodeDefs 兜底（新后端节点/官方自带中文节点无需本插件词典）。
        if (!translated && hostDef && w.name && hostDef.inputs?.[w.name]?.name) {
          const hostName = hostDef.inputs[w.name].name;
          if (typeof hostName === "string" && hostName && hostName !== w.name) translated = hostName;
        }
        // 通用动态文案模板：`Enable ${title}` 等运行时拼接文案（不绑定插件名）。
        if (!translated) translated = this.translateDynamicLabelTemplate(w.name, w);
        if (!translated && typeof w.name === "string" && w.type === "button") {
          // RG Seed 等按钮的 name 带 emoji 前缀，节点词典可能只收录了不带前缀的 key。
          const plain = w.name.replace(/^[^\p{L}\p{N}]+/u, "");
          if (plain && plain !== w.name) translated = menuT[plain] || null;
        }
        // 节点标题译文是工具名，不应当作按钮/控件文案的来源（如 Power Lora Loader 的 header widget）。
        if (translated === nodeTitleT && w.name !== classType) translated = null;
        if (this.isOversizedFieldLabel(w.name, translated)) translated = null;
        if (!translated) continue;

      // 首选叠加层：widget.label getter 按开关返回译文/原文，宿主/插件写英文只改 base。
      if (this.overlaySetWidgetLabel(w, translated)) continue;

        // 当前显示已经是目标译文（官方 i18n 先写入或本插件已写入）：补齐原文账本即可。
        if (translated === shown) {
          if (w._uiiaiii_orig_label === undefined) {
            // 官方 i18n 写入的译文或控件 name 本身就是显示名：原文回退到 name（相同则记 null）。
            this.recordItemLabelOrigin(w, w.name === shown ? null : w.name);
          }
          w._uiiaiii_applied = translated;
          continue;
        }

        // 用户手动改过的中文显示名：尊重用户输入，不覆盖。
        if (this.isCustomWidgetLabel(w)) continue;

        // 外部（官方 i18n 或历史版本）已把 label 写成译文、但与本插件词典措辞不同：
        // 原文不能记成该译文，回退到控件 name，再由本插件写入统一译文。
        if (typeof w.label === "string" && w.label && w.label !== w.name
            && isAlreadyTranslatedText(w.label) && w._uiiaiii_orig_label === undefined) {
          this.recordItemLabelOrigin(w, w.name);
        }
        // 仅首次改写时记录原文（null 表示原本没有 label，显示名取 name）
        if (w._uiiaiii_orig_label === undefined) {
          this.recordItemLabelOrigin(w, (typeof w.label === "string" && w.label) ? w.label : null);
        }
        w._uiiaiii_applied = translated;
        // 直接写入 label，让 Vue/画布首帧就用译文，避免「先英文后中文」的可见延迟；
        // 保存时由序列化补丁按 _uiiaiii_orig_label 临时还原英文
        if (w.label !== translated) w.label = translated;
      }
    } catch (e) { /* 忽略，不影响绘制 */ }
  }

  static enhanceDrawNodeWidgets() {
    try {
      let drawNodeWidgets = LGraphCanvas.prototype.drawNodeWidgets;
      LGraphCanvas.prototype.drawNodeWidgets = function (node, posY, ctx, active_widget) {
        if (!node.widgets || !node.widgets.length) {
          return 0;
        }
        // 绘制前兜底翻译控件显示名（覆盖插件运行时改写的 label）
        TUtils.translateNodeWidgetLabels(node);
        // 译文已由 translateNodeWidgetLabels 写入 widget.label（首帧数据层），
        // 绘制期间不再临时改写/还原 label，避免与官方 i18n 及原生 accessor 互相覆盖。
        const widgets = node.widgets.filter((w) => w.type === "slider");
        widgets.forEach((widget) => {
          // 叠加层管理的 slider：临时带出“标签: 数值”显示后缀，绘制后恢复叠加读取，
          // 不能把带数值的字符串写进 base（会永久污染原文/译文）。
          widget._ori_label = widget.label;
          const fixed = widget.options.precision != null ? widget.options.precision : 3;
          const rec = displayOverlay._records.get(widget);
          const shown = displayOverlay.isManaged(widget) && rec
            ? (displayOverlay._isRecordActive(rec) ? rec.translated : rec.base)
            : widget.label;
          widget._ori_display_text = (shown || widget.name) + ": " + Number(widget.value).toFixed(fixed).toString();
          if (displayOverlay.isManaged(widget)) {
            widget._ori_overlay_notify = true;
            widget._ori_overlay_value = rec._forcedValue;
            widget._ori_overlay_force = rec._forceGet;
            rec._forceGet = true;
            rec._forcedValue = widget._ori_display_text;
          } else {
            widget.label = widget._ori_display_text;
          }
        });
        let result;
        try {
          result = drawNodeWidgets.call(this, node, posY, ctx, active_widget);
        } finally {
          widgets.forEach((widget) => {
            const rec = displayOverlay._records.get(widget);
            if (widget._ori_overlay_notify && rec) {
              rec._forceGet = !!widget._ori_overlay_force;
              rec._forcedValue = widget._ori_overlay_value;
              delete widget._ori_overlay_notify;
              delete widget._ori_overlay_value;
              delete widget._ori_overlay_force;
            } else if (!displayOverlay.isManaged(widget)) {
              widget.label = widget._ori_label;
            }
            delete widget._ori_label;
            delete widget._ori_display_text;
          });
        }
        return result;
      };
    } catch (e) {
      error("增强节点小部件绘制失败:", e);
    }
  }

  static applyNodeTypeTranslationEx(nodeName) {
    try {
      let nodesT = this.T.Nodes;
      var nodeType = LiteGraph.registered_node_types[nodeName];
      if (!nodeType) return;

      let class_type = nodeType.comfyClass ? nodeType.comfyClass : nodeType.type;

      // 记录原型层英文原文标题（仅一次）。
      // 原型标题可能已被官方 i18n/历史翻译改成中文，不能当英文原文保存。
      if (nodeType._uiiaiii_orig_title === undefined) {
        nodeType._uiiaiii_orig_title =
          (typeof nodeType.title === "string" && nodeType.title && !this.containsCjk(nodeType.title))
            ? nodeType.title
            : (nodeType.comfyClass || nodeType.type || nodeType.title);
      }
      const origTitle = nodeType._uiiaiii_orig_title;

      // 记录原型原始分类，供 frontend-only 节点恢复分类名
      if (!TUtils._nodeDefOrigCategories) TUtils._nodeDefOrigCategories = new Map();
      if (class_type && !TUtils._nodeDefOrigCategories.has(class_type)) {
        TUtils._nodeDefOrigCategories.set(class_type, nodeType.category);
      }

      if (!isTranslationEnabled()) {
        if (origTitle !== undefined && nodeType.title !== origTitle) {
          nodeType.title = origTitle;
        }
        return;
      }

      // 蓝图/子图节点注册名不是蓝图标题，按原型英文标题或注册键查字典
      const zhTitle = nodesT?.[class_type]?.title
        || (typeof origTitle === "string" ? nodesT?.[origTitle]?.title : null)
        || (typeof nodeName === "string" ? nodesT?.[nodeName]?.title : null);
      // 搜索索引会读取节点标题/显示名；必须在索引构建前后都能拿到中文，
      // 所以恢复旧机制：开启翻译时直接改原型标题，关闭时还原。
      // 新建节点的实例标题会在 applyNodeTranslation 中还原成英文，避免写进工作流。
      if (typeof zhTitle === "string" && zhTitle && nodeType.title !== zhTitle) {
        nodeType.title = zhTitle;
      }

      // 节点库菜单/画布标题仍保留 Menu 映射，供 DOM 翻译器兜底
      if (this.T && this.T.Menu && typeof origTitle === "string" && origTitle
          && typeof zhTitle === "string" && zhTitle && zhTitle !== origTitle
          && this.T.Menu[origTitle] === undefined) {
        this.T.Menu[origTitle] = zhTitle;
      }
    } catch (e) {
      error(`为节点类型 ${nodeName} 应用翻译失败:`, e);
    }
  }

  /** 中文标题的 2~6 字子串，用于短中文/关键词查询命中 */
  static getSearchAliasVariants(text) {
    if (typeof text !== "string" || text.length < 2) return [];
    if (!/[\u3400-\u9fff]/.test(text)) return [];
    const out = [];
    const maxLen = Math.min(text.length, 6);
    for (let len = 2; len <= maxLen; len++) {
      for (let start = 0; start + len <= text.length; start++) {
        out.push(text.slice(start, start + len));
      }
    }
    return Array.from(new Set(out)).slice(0, 40);
  }

  /** 文本是否包含汉字（用于识别被翻译过的显示名/描述） */
  static containsCjk(text) {
    return typeof text === "string" && /[\u3400-\u9fff]/.test(text);
  }

  /**
   * 在节点定义实例上写入自有属性，覆盖 ComfyNodeDefImpl 原型上的只读 getter。
   *
   * 前端 1.59+ 的 display_name / description 只有 getter，没有 setter；
   * 直接赋值会在严格模式下抛 TypeError，导致关闭翻译时恢复无效。
   * defineProperty 写入自有 data 属性后，读取时优先于原型 getter，且可反复改写。
   */
  static setNodeDefOwnField(nodeDef, field, value) {
    if (!nodeDef || typeof field !== "string") return;
    try {
      // 读取值已经正确时无需写入（own 属性或原型 getter 都算）
      if (nodeDef[field] === value) return;
      Object.defineProperty(nodeDef, field, {
        value,
        writable: true,
        configurable: true,
        enumerable: true
      });
    } catch (e) { /* 忽略，不影响其它节点 */ }
  }

  static applyVueNodeDisplayNameTranslation(nodeDef) {
    try {
      if (!nodeDef || typeof nodeDef.name !== "string") return;
      const name = nodeDef.name;
      if (!TUtils._nodeDefOrigNames) TUtils._nodeDefOrigNames = new Map();
      if (!TUtils._nodeDefOrigAliases) TUtils._nodeDefOrigAliases = new Map();
      if (!TUtils._nodeDefAppliedNames) TUtils._nodeDefAppliedNames = new Set();

      // 记录原始英文显示名（按节点名保存）。不能直接用当前 display_name：
      // 开启翻译或历史版本可能已把它写成中文。
      if (!TUtils._nodeDefOrigNames.has(name)) {
        const backend = typeof nodeDef.backendDisplayName === "string" ? nodeDef.backendDisplayName : "";
        const current = typeof nodeDef.display_name === "string" ? nodeDef.display_name : "";
        const orig = backend || (!TUtils.containsCjk(current) ? current : "") || name;
        TUtils._nodeDefOrigNames.set(name, orig);
      }
      const orig = TUtils._nodeDefOrigNames.get(name);

      if (!TUtils._nodeDefOrigAliases.has(name)) {
        TUtils._nodeDefOrigAliases.set(
          name,
          Array.isArray(nodeDef.search_aliases) ? [...nodeDef.search_aliases] : nodeDef.search_aliases
        );
      }
      const origAliases = TUtils._nodeDefOrigAliases.get(name);
      // 蓝图/子图节点定义名不是蓝图标题，按英文显示名兜底查字典
      const zhTitle = TUtils.T.Nodes?.[name]?.title
        || (typeof orig === "string" ? TUtils.T.Nodes?.[orig]?.title : null)
        || (typeof nodeDef.backendDisplayName === "string"
          ? TUtils.T.Nodes?.[nodeDef.backendDisplayName]?.title
          : null);

      if (isTranslationEnabled() && typeof zhTitle === "string" && zhTitle && zhTitle !== orig) {
        // 节点库/搜索列表读取 display_name；用自有属性覆盖只读 getter。
        TUtils.setNodeDefOwnField(nodeDef, "display_name", zhTitle);
        const base = Array.isArray(origAliases) ? origAliases : [];
        // 同时保留英文显示名，并加入中文前缀，避免两三个汉字查询命中不了
        nodeDef.search_aliases = Array.from(new Set(
          [orig, zhTitle, ...this.getSearchAliasVariants(zhTitle), ...base]
            .filter((v) => typeof v === "string" && v)
        ));
        TUtils._nodeDefAppliedNames.add(name);
        if (TUtils.T && TUtils.T.Menu && typeof orig === "string" && orig
            && TUtils.T.Menu[orig] === undefined) {
          TUtils.T.Menu[orig] = zhTitle;
        }
      } else {
        // 关闭翻译或无译文：写回记录的英文原文。
        // 不依赖 applied 标记，避免 raw/store 两份对象互相清标记导致漏恢复。
        TUtils.setNodeDefOwnField(nodeDef, "display_name", orig);
        if (origAliases === undefined) delete nodeDef.search_aliases;
        else nodeDef.search_aliases = origAliases;
        TUtils._nodeDefAppliedNames.delete(name);
      }
    } catch (e) {
      error(`为Vue节点 ${nodeDef?.name} 应用显示名称翻译失败:`, e);
    }
  }

  /** 对所有已注册的 Vue 节点定义重新应用显示名/分类/描述（切换语言/开关翻译时用） */
  static applyVueNodeDefTranslations() {
    // 只操作 store 中已构建的 ComfyNodeDefImpl 实例。
    // raw 定义会被前端用来构造 store 对象，改写 raw 会固化 backendDisplayName/Description，
    // 之后只读 getter 永远返回被污染的值。
    const store = this.getNodeDefStore();
    const defs = store?.nodeDefs;
    if (!Array.isArray(defs)) return;
    for (const nodeDef of defs) {
      this.applyVueNodeDisplayNameTranslation(nodeDef);
      this.applyVueNodeTranslation(nodeDef);
      this.applyVueNodeDescriptionTranslation(nodeDef);
    }
  }

  /**
   * 获取前端 Pinia 的 nodeDef store。
   * 前端没有把 store 挂到 window 上，只能通过 Vue 应用实例访问。
   */
  static getNodeDefStore() {
    try {
      const el = document.querySelector("#vue-app") || document.querySelector("#app");
      const vueApp = el?.__vue_app__;
      const pinia = vueApp?.config?.globalProperties?.$pinia;
      return pinia?._s?.get?.("nodeDef") || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 强制重建节点搜索索引。
   * 修改 display_name / search_aliases 不会自动让 Fuse 索引失效，
   * 这里通过临时注册一个恒真过滤器触发 visibleNodeDefs 重算，
   * 再立即移除，使 nodeSearchService 用当前中文定义重建。
   */
  static refreshNodeSearchIndex() {
    const store = this.getNodeDefStore();
    if (!store) return false;
    try {
      // 把当前开关状态应用到 store 中全部节点定义（包括 frontend-only 节点）。
      // updateNodeDefs 可能重建实例，所以替换映射后需要再应用一次。
      const applyAll = () => {
        for (const def of store.nodeDefs || []) {
          this.applyVueNodeDisplayNameTranslation(def);
          this.applyVueNodeTranslation(def);
          this.applyVueNodeDescriptionTranslation(def);
        }

        // 关闭翻译时再做一次兜底：即使原始值映射缺失（例如旧版本污染的定义），
        // 也要把残留的中文显示名/分类/描述恢复成英文。
        if (!isTranslationEnabled()) {
          for (const def of store.nodeDefs || []) {
            if (this.containsCjk(def.display_name)) {
              const backend = typeof def.backendDisplayName === "string" && !this.containsCjk(def.backendDisplayName)
                ? def.backendDisplayName
                : def.name;
              this.setNodeDefOwnField(def, "display_name", backend || def.name);
            }
            // 分类管理器接管后，中文分类可能是用户自定义名称，不能反查成英文
            if (!this.isCategoryManagerActive()
                && typeof def.category === "string" && this.containsCjk(def.category)) {
              def.category = def.category.split("/")
                .map((part) => this._categoryReverse?.get(part) || part)
                .join("/");
            }
            if (this.containsCjk(def.description)) {
              const backend = typeof def.backendDescription === "string" && !this.containsCjk(def.backendDescription)
                ? def.backendDescription
                : "";
              this.setNodeDefOwnField(def, "description", backend);
            }
          }
        }
      };

      applyAll();
      if (typeof store.updateNodeDefs === "function" && store.nodeDefsByName) {
        // 用新对象替换节点定义映射，强制 visibleNodeDefs / 搜索列表重新渲染；
        // 只替换后端定义，蓝图定义由 blueprintNodeDefsByName 单独维护。
        const byName = store.nodeDefsByName;
        const defs = byName instanceof Map ? [...byName.values()] : Object.values(byName);
        store.updateNodeDefs(defs);
        applyAll();
      } else if (typeof store.registerNodeDefFilter === "function"
          && typeof store.unregisterNodeDefFilter === "function") {
        const id = "uiiaiii.search.refresh";
        store.registerNodeDefFilter({
          id,
          name: "UI translation refresh",
          description: "",
          predicate: () => true
        });
        store.unregisterNodeDefFilter(id);
      }
      // 已打开的节点搜索弹层也要重渲染，否则会继续显示缓存结果
      setTimeout(() => this.refreshNodeSearchUi(), 80);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 强制节点搜索弹层重新渲染。
   * 索引重建后，已经打开的弹层仍可能缓存旧结果（中文名/描述），
   * 这里对输入框和弹层 Vue 实例做一次刷新。
   */
  static refreshNodeSearchUi() {
    try {
      const input = document.querySelector('input[placeholder*="Add a node"]')
        || document.querySelector('input[placeholder*="add a node"]')
        || document.querySelector(".node-search input");
      if (!input) return;
      const original = input.value ?? "";
      const forceVueUpdate = () => {
        let inst = input.closest('[role="dialog"], .comfy-dialog, .p-dialog')?.__vueParentComponent
          || input.__vueParentComponent;
        let depth = 0;
        while (inst && depth++ < 20) {
          try { inst.proxy?.$forceUpdate?.(); } catch (e) { /* 忽略 */ }
          inst = inst.parent;
        }
      };
      // 用不可能命中的查询清空结果列表，让 Vue 卸载旧列表项；
      // 恢复原查询时列表会重新创建，DOM 上残留的译文也随之消失。
      const resetQuery = "__uiiaiii_refresh__";
      input.value = resetQuery;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      setTimeout(() => {
        if (input.value !== resetQuery) return; // 用户已输入新内容，不覆盖
        input.value = original;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        forceVueUpdate();
      }, 60);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 新建/加载节点时，原型标题可能已被翻译成中文。
   * 还原实例标题为英文，避免 node.title 被序列化进工作流；
   * 显示层仍由 _uiiaiii_title 提供中文。
   */
  static normalizeNodeInstanceTitle(node) {
    try {
      if (!node || node._translation_custom_title) return;
      const protoTitle = node.constructor?.title;
      const origTitle = node.constructor?._uiiaiii_orig_title;
      if (typeof origTitle !== "string" || !origTitle) return;
      // 叠加层管理后：底层 base 保持英文，不再需要把 title 归一化成英文。
      if (displayOverlay.isManaged(node)) return;
      if (typeof node.title === "string" && node.title === protoTitle
          && isAlreadyTranslatedText(node.title)) {
        node.title = origTitle;
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 分类管理器是否已就绪。
   * 就绪后 nodeDef.category 由分类管理器统一维护（基准 + 用户规则 + 字典翻译）；
   * 翻译模块再写会覆盖用户的分类规则。
   */
  static isCategoryManagerActive() {
    return !!(window.__CM__ && window.__CM__.ready);
  }

  static applyVueNodeTranslation(nodeDef) {
    try {
      if (!nodeDef || typeof nodeDef.name !== "string") return;
      const name = nodeDef.name;
      // 分类管理器已接管分类显示路径，翻译模块不再改写 category
      if (this.isCategoryManagerActive()) {
        TUtils._nodeDefAppliedCategories?.delete(name);
        return;
      }
      if (!TUtils._nodeDefOrigCategories) TUtils._nodeDefOrigCategories = new Map();
      if (!TUtils._nodeDefAppliedCategories) TUtils._nodeDefAppliedCategories = new Set();
      if (!TUtils._nodeDefOrigCategories.has(name)) {
        TUtils._nodeDefOrigCategories.set(name, nodeDef.category);
      }
      const origCategory = TUtils._nodeDefOrigCategories.get(name);

      if (!isTranslationEnabled()) {
        if (origCategory !== undefined && nodeDef.category !== origCategory) {
          nodeDef.category = origCategory;
        }
        TUtils._nodeDefAppliedCategories.delete(name);
        return;
      }

      if (!origCategory) return;
      const catsT = TUtils.T.NodeCategory || {};
      if (!TUtils._categoryReverse) TUtils._categoryReverse = new Map();
      for (const [en, zh] of Object.entries(catsT)) {
        if (typeof en === "string" && typeof zh === "string" && zh && zh !== en) {
          TUtils._categoryReverse.set(zh, en);
        }
      }
      const catArr = String(origCategory).split("/");
      nodeDef.category = catArr.map((cat) => catsT?.[cat] || cat).join("/");
      TUtils._nodeDefAppliedCategories.add(name);
    } catch (e) {
      error(`为Vue节点 ${nodeDef?.name} 应用翻译失败:`, e);
    }
  }

  static applyVueNodeDescriptionTranslation(nodeDef) {
    try {
      if (!nodeDef || typeof nodeDef.name !== "string") return;
      const name = nodeDef.name;
      if (!TUtils._nodeDefOrigDescriptions) TUtils._nodeDefOrigDescriptions = new Map();
      if (!TUtils._nodeDefAppliedDescriptions) TUtils._nodeDefAppliedDescriptions = new Set();
      if (!TUtils._nodeDefOrigDescriptions.has(name)) {
        const backend = typeof nodeDef.backendDescription === "string" ? nodeDef.backendDescription : "";
        const current = typeof nodeDef.description === "string" ? nodeDef.description : "";
        const orig = backend || (!TUtils.containsCjk(current) ? current : "");
        TUtils._nodeDefOrigDescriptions.set(name, orig);
      }
      const orig = TUtils._nodeDefOrigDescriptions.get(name) ?? "";

      if (!isTranslationEnabled()) {
        TUtils.setNodeDefOwnField(nodeDef, "description", orig);
        TUtils._nodeDefAppliedDescriptions.delete(name);
        return;
      }

      const zhDescription = TUtils.T.Nodes?.[name]?.description;
      if (typeof zhDescription === "string" && zhDescription && zhDescription !== orig) {
        TUtils.setNodeDefOwnField(nodeDef, "description", zhDescription);
        TUtils._nodeDefAppliedDescriptions.add(name);
      } else {
        // 没有中文描述时写回英文，避免残留上一次写入的中文
        TUtils.setNodeDefOwnField(nodeDef, "description", orig);
      }
    } catch (e) { /* 忽略 */ }
  }

  static applyNodeTypeTranslation(app) {
    try {
      // 不在此判断开关：由 applyNodeTypeTranslationEx 内部按开关应用或还原
      for (let nodeName in LiteGraph.registered_node_types) {
        this.applyNodeTypeTranslationEx(nodeName);
      }
    } catch (e) {
      error("应用节点类型翻译失败:", e);
    }
  }

  static needsTranslation(item) {
    if (!item || !item.hasOwnProperty("name")) return false;
    // 叠加层管理的控件：getter 已按开关返回译文/原文，无需走“是否已翻译”的猜测。
    if (displayOverlay.isManaged(item)) return false;

    if (isAlreadyTranslatedText(item.name)) {
      return false;
    }

    // 注意：不能直接用 isAlreadyTranslated(item.name, item.label)：它把任何大小写不同的
    // label 都当成“已翻译”，但官方 i18n 的英文显示名常常只是 name 的首字母大写形式
    // （如 sigmas → Sigmas、SIGMAS → Sigmas），这类英文原文必须继续翻译。
    const label = item.label;
    if (typeof label === "string" && label && label !== item.name) {
      if (isAlreadyTranslatedText(label) || this.containsCjk(label)) return false;
    }

    return true;
  }

  /**
   * 记录端口/控件 label 的英文原文（统一账本）。
   *
   * 整个插件只保留一套原文记录：_uiiaiii_orig_label 是权威原文（null 表示原本没有独立
   * label，显示名取控件 name）；_uiiaiii_applied 是当前写入的译文。
   */
  static recordItemLabelOrigin(item, orig) {
    if (!item) return;
    if (item._uiiaiii_orig_label === undefined) item._uiiaiii_orig_label = orig ?? null;
  }

  /**
   * 把译文写入显示层叠加（首选）：
   * - node.title → installNodeTitle + setNodeTitle
   * - widget.label → installWidget + setWidgetLabel
   * - slot.label/localized_name → installSlot + setSlotLabel
   * 返回 true 表示已由叠加层接管；false 表示该对象不支持叠加，调用方应走原有直接写入回退。
   */
  static overlaySetNodeTitle(node, translation) {
    if (!node || !translation) return false;
    try {
      // 用户自定义标题：不再覆盖，且不把内部译文写进 base（保持用户输入原样）。
      if (node._translation_custom_title || displayOverlay.getNodeTitleCustom?.(node)) {
        const rec = displayOverlay._records.get(node);
        if (rec) rec.custom = true;
        return true;
      }
      if (displayOverlay.setNodeTitle(node, translation)) {
        node._uiiaiii_title = translation;
        return true;
      }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  static overlaySetWidgetLabel(widget, translation) {
    if (!widget || !translation) return false;
    try {
      const rec = displayOverlay._records.get(widget);
      if (rec && rec.adapterManaged) {
        // 适配器接管的控件（如 RG 原生 toggle 行）：label 由适配器/插件自己管理，
        // 其动态 name 可能含中文（Enable 自定义Sigmas），不能走“自定义标签”误判。
        return displayOverlay.setWidgetLabel(widget, translation);
      }
      // 用户自定义显示名（含英文自定义）：固定下来，不覆盖、不写回译文。
      if ((rec && rec.custom) || this.isCustomWidgetLabel(widget)) {
        if (rec) rec.custom = true;
        // 已固定为自定义值：getter 直接返回 base（自定义值），不再返回旧译文。
        if (rec) rec.translated = null;
        return true;
      }
      if (displayOverlay.setWidgetLabel(widget, translation)) {
        widget._uiiaiii_applied = translation;
        return true;
      }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  static overlaySetSlotLabel(slot, translation) {
    if (!slot || !translation) return false;
    try {
      if (displayOverlay.setSlotLabel(slot, translation)) {
        slot._uiiaiii_applied = translation;
        return true;
      }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  /** 适配器同步控件原始显示名（RG 行名随目标标题变化）：更新叠加层 base。 */
  static overlaySyncAdapterBase(widget, base) {
    try {
      return displayOverlay.syncAdapterBase(widget, base);
    } catch (e) {
      return false;
    }
  }

  /**
   * 检查端口/控件的 label 是否被外部（官方 i18n、其它插件、宿主重载）改回了英文原文，
   * 但当前仍处于“本插件已应用译文”的状态。只检查本插件真正写入过的字段，不做全量扫描。
   * @returns {boolean} 是否需要把 label 补回译文
   */
  static itemLabelNeedsRepair(item) {
    if (!item || item._uiiaiii_applied === undefined) return false;
    const orig = item._uiiaiii_orig_label;
    const label = item.label;
    // 已写入过 localized_name 的端口：宿主内置 i18n 把它重置为英文原文时，
    // 即使 label 仍是译文也说明显示字段被覆盖，需要补回。
    if (item._uiiaiii_orig_loc !== undefined && item.localized_name !== item._uiiaiii_applied) {
      return true;
    }
    // 首次应用时 localized_name 已是官方中文译文（本插件未改写、没有 orig_loc 记录）：
    // 若宿主随后把它重置成英文原文，同样需要补回。
    if (item._uiiaiii_orig_loc === undefined
        && Object.prototype.hasOwnProperty.call(item, "localized_name")) {
      const loc = item.localized_name;
      if (typeof loc === "string" && loc && loc !== item._uiiaiii_applied
          && !isAlreadyTranslatedText(loc) && !this.containsCjk(loc)) {
        return true;
      }
    }
    if (label === item._uiiaiii_applied) return false;
    // orig === null：原本没有独立 label（原生 widget 读取会回退到 name），
    // label 等于 name 或为空说明译文被外部覆盖，需要补回。
    if (orig === null || orig === undefined) {
      if (label === undefined || label === null || label === "" || label === item.name) return true;
      // 官方 i18n 的英文显示名可能只是 name 的首字母大写形式（如 Sigmas / sigmas）。
      if (typeof label === "string" && typeof item.name === "string"
          && label.toLowerCase() === item.name.toLowerCase()) return true;
      // 其它来源写入了不同的已知译文：需要改回本插件的统一译文。
      if (isAlreadyTranslatedText(label)) return true;
      return false;
    }
    if (label === orig) return true;
    if (typeof label === "string" && typeof item.name === "string"
        && label.toLowerCase() === item.name.toLowerCase()) return true;
    if (isAlreadyTranslatedText(label)) return true;
    return false;
  }

  /** 判断当前 label 是否为用户自定义（非英文回退、非已知译文）：此时尊重用户输入，不覆盖。 */
  static isCustomWidgetLabel(item) {
    if (!item || item._uiiaiii_applied === undefined) return false;
    const label = item.label;
    if (typeof label !== "string" || !label) return false;
    if (label === item._uiiaiii_applied) return false;
    const orig = item._uiiaiii_orig_label;
    if (orig !== null && orig !== undefined && label === orig) return false;
    if (typeof item.name === "string" && label.toLowerCase() === item.name.toLowerCase()) return false;
    // 已知译文属于外部写入的显示值，由插件统一成自己的译文；不在译文集合中的
    // 非英文文本才视为用户自定义输入。
    if (isAlreadyTranslatedText(label)) return false;
    if (this.containsCjk(label)) return true;
    return false;
  }

  /**
   * 写入真实显示 label（首帧渲染即译文，避免回来再改 DOM 造成可见刷新）。
   * 原始值记录在 _uiiaiii_orig_label，保存工作流时由序列化补丁恢复英文。
   */
  static applyDisplayLabel(item, translation) {
    if (!item || !translation) return;
    // 首选叠加层：不改底层字段，getter 按开关返回译文/原文，宿主回写不会覆盖显示译文。
    if (displayOverlay.isManaged(item) || ("dir" in item || item.localized_name !== undefined)) {
      if (this.overlaySetSlotLabel(item, translation)) return;
    }
    if (displayOverlay.isManaged(item)) {
      if (this.overlaySetWidgetLabel(item, translation)) return;
    }
    if (item._uiiaiii_orig_label === undefined) {
      // 新版前端给 slot 预置了值为 undefined 的自有 label 属性，以及原生 widget 的
      // label 是原型 accessor（读取会回退到 _state.label/name）：没有独立原文时记 null，
      // 让还原逻辑回退到 name，并保证序列化补丁能识别到需要临时还原。
      const ownLabel = Object.prototype.hasOwnProperty.call(item, "label") ? item.label : undefined;
      if (typeof ownLabel === "string" && ownLabel) {
        // 若 label 已经是词典译文（重载或其它扩展先写入），记录 name 作为英文原文。
        if (isAlreadyTranslatedText(ownLabel) && item.name && ownLabel !== item.name) {
          this.recordItemLabelOrigin(item, item.name);
        } else {
          this.recordItemLabelOrigin(item, ownLabel);
        }
      } else {
        this.recordItemLabelOrigin(item, null);
      }
    }
    if (item.label !== translation) item.label = translation;
    // 新版前端的端口用 localized_name 覆盖显示名（优先级高于 label）：
    // 同步写入译文，保证首帧就是中文；原文仍由 _uiiaiii_orig_label 记录，
    // 关闭翻译/序列化时通过 _uiiaiii_orig_loc 还原。
    if (Object.prototype.hasOwnProperty.call(item, "localized_name")
        && item.localized_name !== translation) {
      if (item._uiiaiii_orig_loc === undefined) item._uiiaiii_orig_loc = item.localized_name ?? null;
      item.localized_name = translation;
    }
    item._uiiaiii_applied = translation;
  }

  /**
   * 清理单个端口/控件的翻译状态并恢复英文 label。
   *
   * 唯一权威账本：_uiiaiii_orig_label（原文，null 表示取 name）+ _uiiaiii_applied（写入的译文）。
   * 所有恢复点只调用本函数；旧版本遗留字段在此一并清理。
   *
   * @returns {boolean} 是否因用户手动改名而保留当前 label
   */
  static restoreItemLabel(item) {
    if (!item) return false;
    if (displayOverlay.isManaged(item)) {
      // 叠加层对象：底层字段从未被我们改写，恢复只需清掉译文缓存并通知重渲染；
      // 用户自定义值（base 已固定）保留不动。
      const rec = displayOverlay._records.get(item);
      if (rec && rec.kind === "slotLabel") displayOverlay.clearSlotLabel(item);
      else if (rec && rec.kind === "widgetLabel") displayOverlay.clearWidgetLabel(item);
      this.clearItemLabelLedger(item);
      return !!(rec && rec.custom);
    }
    const applied = item._uiiaiii_applied;
    const labelNow = item.label;
    // 外部（官方 i18n/其它插件）写入的“另一个已知译文”不是用户自定义：恢复原文。
    const externalTranslation = typeof labelNow === "string" && labelNow !== applied
      && isAlreadyTranslatedText(labelNow);
    const userChanged = typeof labelNow === "string"
      && applied !== undefined && labelNow !== applied && !externalTranslation;
    if (userChanged) {
      // 用户手动改过显示名：保留用户输入，只清理我们的标记
      this.clearItemLabelLedger(item);
      return true;
    }
    if (item._uiiaiii_orig_label !== undefined) {
      this.restoreItemLabelValue(item);
    } else if (item.name && applied !== undefined) {
      // 只有旧标记、没有原文记录：原生 widget 至少回退到 name，其他情况保留现有 label。
      const labelDesc = TUtils.findLabelDescriptor(item);
      if (labelDesc && typeof labelDesc.set === "function" && typeof labelDesc.get === "function") {
        item.label = item.name;
      }
    }
    this.clearItemLabelLedger(item);
    return false;
  }

  /** 把 _uiiaiii_orig_label 记录的原文写回 label（原生 accessor 通过 setter 写回）。 */
  static restoreItemLabelValue(item) {
    if (!item || item._uiiaiii_orig_label === undefined) return;
    const orig = item._uiiaiii_orig_label;
    const labelDesc = TUtils.findLabelDescriptor(item);
    const isNativeAccessor = !!(labelDesc && typeof labelDesc.get === "function" && typeof labelDesc.set === "function");
    if (orig === null) {
      // 原生 widget 的 label 是原型访问器，写入译文后实际改的是内部 _state.label；
      // 删除自有属性不会清除它，必须通过 setter 写回英文 name。
      if (isNativeAccessor) item.label = item.name || null;
      else delete item.label;
    } else if (isNativeAccessor && orig === item.name) {
      // 原生 widget 的 label 是原型 accessor：写回 name，由组件按 name 显示。
      item.label = item.name;
    } else {
      item.label = orig;
    }
    if (item._uiiaiii_orig_loc !== undefined) {
      if (item._uiiaiii_orig_loc === null || item._uiiaiii_orig_loc === undefined) delete item.localized_name;
      else item.localized_name = item._uiiaiii_orig_loc;
    }
  }

  /** 清理单个端口/控件的全部翻译账本字段。 */
  static clearItemLabelLedger(item) {
    if (!item) return;
    delete item._uiiaiii_orig_label;
    delete item._uiiaiii_applied;
    delete item._uiiaiii_orig_loc;
  }

  /** 写入真实节点标题（首帧渲染即译文，保存时由序列化补丁恢复英文） */
  static applyNodeTitleDisplay(node, translation) {
    if (!node || !translation) return;
    // 首选叠加层：node._state.title getter 按开关返回译文/原文，宿主 configure() 回写英文只改 base。
    if (this.overlaySetNodeTitle(node, translation)) return;
    if (node._uiiaiii_orig_title_instance === undefined) {
      node._uiiaiii_orig_title_instance = node.title;
    }
    if (node.title !== translation) node.title = translation;
    node._uiiaiii_title = translation;
  }

  /** 恢复真实节点标题 */
  static restoreNodeTitleDisplay(node) {
    if (displayOverlay.isManaged(node)) {
      // 叠加层节点：只清译文缓存并通知重渲染；用户自定义标题（custom/base）保持不动。
      displayOverlay.clearNodeTitle(node);
      delete node._uiiaiii_orig_title_instance;
      delete node._uiiaiii_title;
      return;
    }
    if (!node || node._uiiaiii_orig_title_instance === undefined) return;
    // 用户手动改过标题时，当前 title 是用户输入，不能被首帧记录的英文原文覆盖。
    if (!node._translation_custom_title) {
      node.title = node._uiiaiii_orig_title_instance;
    }
    delete node._uiiaiii_orig_title_instance;
    delete node._uiiaiii_title;
  }

  /**
   * 重新确认节点实例标题译文是否仍生效。
   *
   * 工作流加载时 LiteGraph 的 configure() 会把序列化数据里的英文 title 写回 node.title，
   * 但节点的 _uiiaiii_apply_state 仍停留在 nodeCreated 阶段设置的值；之后 loadedGraphNode
   * 再次调用 applyNodeTranslation 时会因状态相同而提前返回，导致 Nodes 2.0 直接读取的
   * node.title 停留在英文（如 ManualSigmas），而 _uiiaiii_title 仍是中文。
   *
   * 这里在提前返回前做一次轻量校验：若节点不是自定义标题且当前 title 不等于应有译文，
   * 就重新写回译文。只改显示层，序列化时仍由 patchSerialization 还原英文。
   */
  static syncNodeTitleTranslation(node) {
    try {
      if (!node || !isTranslationEnabled() || this.isSubgraphNode(node)) return;
      if (node._translation_custom_title) return;
      const expected = node._uiiaiii_title;
      if (typeof expected !== "string" || !expected) return;
      if (node.title === expected) return;
      if (this.isCustomNodeTitle(node)) return;
      this.applyNodeTitleDisplay(node, expected);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 轻量指纹校验：检查已翻译节点是否有字段被宿主/官方 i18n/其它插件改回英文。
   * 仅做字符串比较，不遍历字典、不写字段；只有返回 true 时才值得重跑完整 apply。
   */
  static nodeTranslationNeedsRepair(node) {
    try {
      if (!node || !isTranslationEnabled() || this.isSubgraphNode(node)) return false;
      if (!node._translation_custom_title) {
        const expected = node._uiiaiii_title;
        if (typeof expected === "string" && expected && node.title !== expected
            && !this.isCustomNodeTitle(node)) {
          return true;
        }
      }
      for (const key of ["inputs", "outputs", "widgets"]) {
        const list = node[key];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!item) continue;
          if (this.itemLabelNeedsRepair(item)) return true;
        }
      }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  static safeApplyTranslation(item, translation) {
    if (this.needsTranslation(item) && translation) {
      this.applyDisplayLabel(item, translation);
    } else if (item && item._uiiaiii_applied !== undefined && translation
        && item._uiiaiii_applied !== translation) {
      // 已由本插件写入过旧译文（例如官方 i18n 先写入英文原文被误判为已翻译）：
      // 直接更新为本插件词典译文，保持原文账本不变。
      item._uiiaiii_applied = translation;
      if (item.label !== translation) item.label = translation;
    }
  }

  /**
   * 节点标题是否为用户自定义（界面上双击标题改名）。
   *
   * 用户在画布上改名时 LiteGraph 直接写 node.title，不经过任何钩子，
   * 而绘制层会用 _uiiaiii_title 覆盖显示 → 改名后仍显示译文。
   * 因此每次应用/绘制时按运行时状态判定：标题既不是原型英文标题、
   * 也不是当前译文、且不属于已知译文 → 视为用户自定义，翻译让位。
   */
  static isCustomNodeTitle(node) {
    if (!node) return false;
    const title = node.title;
    if (typeof title !== "string" || !title) return false;
    if (node._uiiaiii_title !== undefined && title === node._uiiaiii_title) return false;
    if (isAlreadyTranslatedText(title)) return false;

    const classType = node.constructor?.comfyClass || node.constructor?.type;
    const dictTitle = classType ? this.T.Nodes?.[classType]?.title : undefined;
    if (dictTitle !== undefined && title === dictTitle) return false;

    // 原型标题：未翻译时是英文原名，翻译后是译文；两者都代表"不是用户改的"
    const protoTitle = node.constructor?.title;
    if (protoTitle !== undefined && title === protoTitle) return false;

    const origTitle = node.constructor?._uiiaiii_orig_title;
    if (origTitle !== undefined && title === origTitle) return false;

    return true;
  }

  /**
   * 应用端口（inputs/outputs）显示名译文。
   *
   * 译文写入真实 label（首帧渲染即译文），原文由 _uiiaiii_orig_label 记录；
   * 保存工作流时由 patchSerialization() 临时还原英文，序列化数据始终只含英文原文。
   */
  /**
   * 判断译文是否为"整句说明"误当成了字段显示名。
   *
   * 字典的 widgets/inputs 段同时收录 tooltip 原文（key 为整句），翻译管线
   * 偶尔会把 tooltip 译文写到字段名上。字段名本身很短（无空格）而译文超长
   * 时一律视为脏数据：套用后 Nodes 2.0 会按文字宽度把节点撑得极长。
   */
  static isOversizedFieldLabel(name, translation) {
    if (typeof name !== "string" || typeof translation !== "string") return false;
    if (!name || name.length > 40 || /\s/.test(name)) return false;
    return translation.length > 60;
  }

  static applySlotTranslation(item, translation) {
    if (!item || !translation || translation === item.name) return;
    if (this.isOversizedFieldLabel(item.name, translation)) return;

    // 写入真实 label 让首帧就是译文；原始 label 记录在 _uiiaiii_orig_label，
    // 保存工作流时由序列化补丁临时恢复英文，避免持久污染。
    this.applyDisplayLabel(item, translation);
  }

  /**
   * 判断节点是否为子图容器节点（Subgraph Node）。
   *
   * 子图容器的端口/控件是把内部节点的端口/控件"提升"出来的投影，
   * 显示名由用户为子图输入/输出定义的名字决定，不能套用翻译字典，
   * 否则用户自定义的"步数"会被源控件的译文"步进"覆盖。
   */
  static isSubgraphNode(node) {
    if (!node) return false;
    try {
      if (typeof node.isSubgraphNode === "function" && node.isSubgraphNode()) return true;
      if (node.subgraph) return true;
    } catch (e) { /* 忽略 */ }
    return false;
  }

  /**
   * 把子图容器上提升端口的显示名同步为子图自身输入/输出定义的名字。
   *
   * 历史版本会把提升控件当作普通控件翻译（如 steps → 步进），该译文会被
   * 前端写进工作流并显示在容器外，与用户在子图内部设置的名字（如"步数"）
   * 不一致。这里以子图边界的 label 为唯一权威来源做一次纠正。
   */
  static syncSubgraphHostLabels(node) {
    // 子图容器的提升接口是用户可自主编辑名称的数据：插件完全不翻译、
    // 不覆盖、不恢复。这里只清理插件自己留下的显示层标记，并给容器 DOM
    // 打标记，供 DOM 翻译器跳过整个容器子树。
    try {
      delete node?._uiiaiii_title;
      const root = document.querySelector(`[data-node-id="${node?.id}"]`);
      if (root) root.setAttribute("data-uiiaiii-subgraph", "1");
      for (const key of ["inputs", "outputs", "widgets"]) {
        const arr = node?.[key];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item) continue;
          this.clearItemLabelLedger(item);
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 逐级展开的参考输入定义（接入第 N 个后显示第 N+1 个）
   *
   * 后端在 INPUT_TYPES 中声明了全部插槽（图片 5 个、音频 3 个），
   * 前端初始只保留每组第一个，连接后再补下一个，断开时回收多余的未连接插槽。
   */
  static getGrowableInputGroups(classType) {
    const groups = [];
    const imageNames = {
      AgnesImage: [
        "reference_images_1", "reference_images_2", "reference_images_3",
        "reference_images_4", "reference_images_5",
      ],
      AgnesVideo: [
        "reference_images_1", "reference_images_2", "reference_images_3",
        "reference_images_4", "reference_images_5",
      ],
      QwenImageEdit: ["image1", "image2", "image3"],
      QwenImage21: ["image1", "image2", "image3", "image4"],
      MiniMaxH3Image: Array.from({ length: 16 }, (_, i) => `reference_images_${i + 1}`),
    };
    if (imageNames[classType]) {
      groups.push({ type: "IMAGE", names: imageNames[classType] });
    }
    if (classType === "AgnesVideo") {
      groups.push({
        type: "AUDIO",
        names: ["reference_audio_1", "reference_audio_2", "reference_audio_3"],
      });
    }
    return groups;
  }

  static setupGrowableInputs(node) {
    try {
      if (!node) return;
      if (node._uiiaiii_grow_setup) {
        this.syncGrowableInputs(node);
        return;
      }
      node._uiiaiii_grow_setup = true;

      const inputType = (typeof LiteGraph !== "undefined" && LiteGraph.INPUT !== undefined)
        ? LiteGraph.INPUT
        : 1;
      const prev = node.onConnectionsChange;
      node.onConnectionsChange = function (type, index, connected, linkInfo, slot) {
        let res;
        if (typeof prev === "function") {
          res = prev.apply(this, arguments);
        }
        try {
          const name = slot?.name || this.inputs?.[index]?.name;
          const groups = TUtils.getGrowableInputGroups(
            this.constructor?.comfyClass || this.constructor?.type
          );
          if (type === inputType && groups.some((g) => g.names.includes(name))) {
            setTimeout(() => TUtils.syncGrowableInputs(this), 0);
          }
        } catch (e) { /* 忽略 */ }
        return res;
      };

      // 等节点完成初始插槽构建后再裁剪
      setTimeout(() => this.syncGrowableInputs(node), 0);
    } catch (e) { /* 忽略 */ }
  }

  static syncGrowableInputs(node) {
    try {
      if (!node || !Array.isArray(node.inputs)) return;
      const classType = node.constructor?.comfyClass || node.constructor?.type;
      const groups = this.getGrowableInputGroups(classType);
      if (!groups.length) return;
      let changed = false;

      for (const group of groups) {
        const isConnected = (name) => {
          const idx = node.inputs.findIndex((inp) => inp && inp.name === name);
          if (idx === -1) return false;
          if (typeof node.isInputConnected === "function") {
            try { return node.isInputConnected(idx); } catch (e) { /* 忽略 */ }
          }
          const inp = node.inputs[idx];
          return inp.link != null || (Array.isArray(inp.links) && inp.links.length > 0);
        };

        let count = 0;
        for (const name of group.names) {
          if (isConnected(name)) count++;
        }
        const desired = Math.min(group.names.length, Math.max(1, count + 1));

        // 回收超出 desired 的未连接插槽
        for (let i = group.names.length - 1; i >= desired; i--) {
          const name = group.names[i];
          if (isConnected(name)) continue;
          const idx = node.inputs.findIndex((inp) => inp && inp.name === name);
          if (idx !== -1) {
            node.removeInput(idx);
            changed = true;
          }
        }

        // 补足 desired 以内的插槽
        for (let i = 0; i < desired; i++) {
          const name = group.names[i];
          if (!node.inputs.some((inp) => inp && inp.name === name)) {
            node.addInput(name, group.type);
            changed = true;
          }
        }
      }

      if (changed) {
        if (typeof node.computeSize === "function" && typeof node.setSize === "function") {
          const size = node.computeSize();
          node.setSize([node.size?.[0] ?? size[0], size[1]]);
        }
        node.graph?.setDirtyCanvas?.(true, true);
        node.setDirtyCanvas?.(true, true);
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 恢复单个节点的显示层译文，不触碰工作流数据。
   * 用于语言切换/关闭翻译时清掉旧语言残留。
   */
  static restoreNodeDisplay(node) {
    if (!node) return;
    // 子图容器由用户定义：只按子图定义的 name 修正历史译文显示，绝不写持久字段
    if (this.isSubgraphNode(node)) {
      this.syncSubgraphHostLabels(node);
      return;
    }
    // 叠加层管理：底层 base 始终是原文，恢复只需清缓存并通知重渲染（不写底层字段）。
    if (displayOverlay.isManaged(node)) {
      displayOverlay.clearNodeTitle(node);
      delete node._uiiaiii_title;
      for (const key of ["inputs", "outputs", "widgets"]) {
        const arr = node[key];
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item) continue;
          if (displayOverlay.isManaged(item)) {
            const rec = displayOverlay._records.get(item);
            if (rec && rec.kind === "slotLabel") displayOverlay.clearSlotLabel(item);
            else if (rec && rec.kind === "widgetLabel") displayOverlay.clearWidgetLabel(item);
          } else {
            this.restoreItemLabel(item);
          }
        }
      }
      return;
    }
    // 标题还原：优先恢复首帧写入前的原始英文标题
    this.restoreNodeTitleDisplay(node);
    delete node._uiiaiii_title;
    // 历史工作流可能残留旧译文标题，或原型标题仍是译文
    if (!node._translation_custom_title && node.title && isAlreadyTranslatedText(node.title)) {
      node.title = node._original_title
        || node.constructor?._uiiaiii_orig_title
        || node.constructor?.comfyClass
        || node.constructor?.type
        || node.title;
    }
    delete node._original_title;
    for (const key of ["inputs", "outputs", "widgets"]) {
      const arr = node[key];
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (!item) continue;
        // 统一恢复原文；用户手动改名的项保留当前 label
        if (this.restoreItemLabel(item)) continue;
        // localized_name 是节点端口的翻译显示字段，旧工作流会把它序列化保存；
        // 关闭翻译后必须清掉，否则端口仍显示旧译文
        if (typeof item.localized_name === "string" && isAlreadyTranslatedText(item.localized_name)) {
          delete item.localized_name;
        }
      }
    }
  }

  /**
   * 保证工作流序列化数据干净。
   * 保存期间临时移除翻译显示字段和插件内部标记，保存后立即恢复；
   * 绝不把译文、localized_name 或 _uiiaiii_* 写进工作流 JSON。
   */
  static patchSerialization() {
    try {
      if (typeof LGraph === "undefined" || !LGraph.prototype || LGraph.prototype._uiiaiii_serialize_patched) return;
      const origSerialize = LGraph.prototype.serialize;
      if (typeof origSerialize !== "function") return;

      const CLEAN_KEYS = [
        "localized_name",
        "_uiiaiii_title",
        "_uiiaiii_applied",
        "_uiiaiii_orig_label",
        "_uiiaiii_orig_loc",
        "_uiiaiii_orig_title_instance",
        "_original_title",
        "_translation_custom_title",
      ];
      const clean = (obj, restore) => {
        if (!obj || typeof obj !== "object") return;
        for (const key of CLEAN_KEYS) {
          if (Object.prototype.hasOwnProperty.call(obj, key)) {
            restore.push([obj, key, obj[key]]);
            delete obj[key];
          }
        }
      };

      // 首帧写入的真实 label/title 在保存时临时恢复英文，保存后还原译文
      const hideDisplay = (obj, restoreDisplay) => {
        if (!obj || typeof obj !== "object") return;
        // 叠加层管理的对象：序列化期间 getter 已返回 base 原文（runSuspended），
        // 不需要也不能通过赋值“临时还原”（赋值只会写到 base，破坏原文账本）。
        if (displayOverlay.isManaged(obj)) return;
        if (obj._uiiaiii_orig_label !== undefined
            && Object.prototype.hasOwnProperty.call(obj, "label")) {
          restoreDisplay.push([obj, "label", obj.label]);
          if (obj._uiiaiii_orig_label === null) delete obj.label;
          else obj.label = obj._uiiaiii_orig_label;
        }
        if (obj._uiiaiii_orig_loc !== undefined) {
          // localized_name 是宿主内置 i18n 的显示字段，序列化时会写进工作流：
          // 保存期间移除该字段，保存后恢复为写入前的原始值（译文或官方原文）。
          restoreDisplay.push([obj, "localized_name", obj.localized_name]);
          delete obj.localized_name;
        }
        if (obj._uiiaiii_orig_title_instance !== undefined
            && Object.prototype.hasOwnProperty.call(obj, "title")) {
          restoreDisplay.push([obj, "title", obj.title]);
          obj.title = obj._uiiaiii_orig_title_instance;
        }
      };

      const walkGraph = (graph, restore, restoreDisplay) => {
        for (const node of graph?._nodes || []) {
          hideDisplay(node, restoreDisplay);
          clean(node, restore);
          for (const key of ["inputs", "outputs", "widgets"]) {
            const arr = node?.[key];
            if (Array.isArray(arr)) {
              for (const item of arr) {
                hideDisplay(item, restoreDisplay);
                clean(item, restore);
              }
            }
          }
          if (node?.subgraph?._nodes) {
            walkGraph(node.subgraph, restore, restoreDisplay);
          }
        }
      };

      LGraph.prototype.serialize = function () {
        const restore = [];
        const restoreDisplay = [];
        try {
          walkGraph(this, restore, restoreDisplay);
          // 叠加层挂起：getter 返回 base 原文，保证工作流 JSON 永远是英文原文/用户自定义值。
          return displayOverlay.runSuspended(() => origSerialize.apply(this, arguments));
        } finally {
          for (const [obj, key, value] of restoreDisplay) obj[key] = value;
          for (const [obj, key, value] of restore) obj[key] = value;
        }
      };
      LGraph.prototype._uiiaiii_serialize_patched = true;
    } catch (e) {
      error("拦截工作流序列化失败:", e);
    }
  }

  /**
   * 实时切换词典语言：恢复旧译文 → 重新加载字典 → 重新应用。
   * 不刷新页面，不修改工作流数据。
   */
  static async switchLocale(locale, options = {}) {
    try {
      currentConfig.locale = locale;
      // 翻译提取/写入后强制重载字典，避免命中旧缓存
      if (options.force) TUtils._dictCache?.delete(locale);
      const graph = (window.comfyAPI?.app?.app || window.app)?.graph;
      const nodes = this.collectAllNodes(graph);

      // 必须先停掉旧字典的观察器：否则恢复后的英文会在等待 syncTranslation
      // 的异步期间被旧观察器重新翻译，且原文账本已清，之后就再也恢复不了。
      stopMenuTranslation();
      TUtils._dragObserver?.disconnect?.();
      TUtils._dragObserver = null;

      restoreDomTranslations();
      for (const node of nodes) this.restoreNodeDisplay(node);

      await this.syncTranslation();
      // 早期请求可能拿到不完整字典（Nodes 为空），开启时再强制同步一次
      if (isTranslationEnabled() && (!this.T?.Nodes || Object.keys(this.T.Nodes).length === 0)) {
        await this.syncTranslation();
      }

      // 节点原型标题按新状态/语言重新应用（关闭时恢复英文）
      this.applyNodeTypeTranslation(window.comfyAPI?.app?.app || window.app);
      // 节点定义的 display_name 同步切换（搜索索引读取该字段）
      this.applyVueNodeDefTranslations();
      // 主动重建搜索索引，英文界面下也能直接中文搜索
      this.refreshNodeSearchIndex();

      if (isTranslationEnabled()) {
        // 叠加层激活：getter 按开关返回译文/原文，切换只翻标志位并通知重渲染。
        this.setOverlayActive(true);
        const app = window.comfyAPI?.app?.app || window.app;
        const applyNode = (node) => {
          if (!node || this.isSubgraphNode(node)) return;
          delete node._uiiaiii_apply_state;
          this.applyNodeTranslation(node);
        };
        for (const node of nodes) applyNode(node);
        const currentGraph = app?.canvas?.graph;
        if (currentGraph && currentGraph !== app?.graph) {
          for (const node of this.collectAllNodes(currentGraph)) applyNode(node);
        }
        // 原生 widget 的 label 也需要随语言切换重新计算。
        for (const node of nodes) this.translateNodeWidgetLabels(node);
        const switchCurrentGraph = app?.canvas?.graph;
        if (switchCurrentGraph && switchCurrentGraph !== app?.graph) {
          for (const node of this.collectAllNodes(switchCurrentGraph)) this.translateNodeWidgetLabels(node);
        }
        applyMenuTranslation(this.T);
        translateAllDom(this.T);
      }
      // 触发下拉控件重新计算显示值（Nodes 2.0 缓存需要响应式更新）
      this.refreshComboWidgets(nodes);
      this.syncComboDomLabels(nodes);
      this.syncNodeDomLabels(nodes);
      this.syncNodeActionButtons();
      graph?.setDirtyCanvas?.(true, true);
      // 节点画布/下拉控件：强制重绘，避免关闭翻译后控件显示值要点击一次才更新
      if (graph?._nodes) {
        for (const node of graph._nodes) node?.setDirtyCanvas?.(true, true);
      }
      const comfyApp = window.comfyAPI?.app?.app || window.app;
      comfyApp?.canvas?.setDirty?.(true, true);
      comfyApp?.canvas?.draw?.(true, true);
      // 节点渲染器/组件更新是异步的：下一帧再强制重绘一次，
      // 确保下拉当前值不会停留在旧语言的画面缓存里
      requestAnimationFrame(() => {
        this.syncComboDomLabels(nodes);
        this.syncNodeDomLabels(nodes);
        graph?.setDirtyCanvas?.(true, true);
        comfyApp?.canvas?.setDirty?.(true, true);
        comfyApp?.canvas?.draw?.(true, true);
      });
      const prevCats = TUtils._dictCache?.[currentConfig.locale]?.NodeCategory || {};
      window.dispatchEvent(new CustomEvent("uiiaiii-locale-changed", {
        detail: { locale, previousCategories: prevCats }
      }));
      window.dispatchEvent(new CustomEvent("uiiaiii-translation-state-changed", {
        detail: { enabled: isTranslationEnabled(), previousCategories: prevCats }
      }));

      // 子图按钮文案跟随最新字典/开关
      this.applySubgraphButtonI18n(isTranslationEnabled());

      // 关闭状态下继续监听之后打开的子图节点 DOM
      if (isTranslationEnabled()) this.stopDisabledNodeDomWatch();
      else this.watchDisabledNodeDom();
    } catch (e) {
      error("切换语言失败:", e);
    }
  }

  /**
   * 实时启用/关闭翻译：恢复原文后按开关重新应用。
   */
  static async setTranslationEnabled(enabled) {
    try {
      // 先停掉旧的子图 DOM/按钮观察器，避免恢复过程中重复触发
      this.stopDisabledNodeDomWatch();
      this.stopEnabledSubgraphButtonsWatch();
      this.stopSubgraphButtonWatch();

      const graph = (window.comfyAPI?.app?.app || window.app)?.graph;
      const nodes = this.collectAllNodes(graph);

      // 关闭前保存「中文译文 → 英文原文」，用于关闭后强制刷新 Nodes 2.0 DOM。
      // 仅关闭方向需要；按字典对象缓存，开启方向完全跳过（省去每次遍历 5593 条词典）。
      const reverse = new Map();
      if (!enabled) {
        try {
          const dict = this.T || {};
          if (TUtils._reverseLabelSource === dict && TUtils._reverseLabelMap) {
            for (const [zh, en] of TUtils._reverseLabelMap) reverse.set(zh, en);
          } else {
            for (const [en, zh] of Object.entries(dict.Menu || {})) {
              if (typeof en === "string" && typeof zh === "string" && en && zh && en !== zh && !reverse.has(zh)) {
                reverse.set(zh, en);
              }
            }
            for (const nd of Object.values(dict.Nodes || {})) {
              if (!nd || typeof nd !== "object") continue;
              for (const sec of ["inputs", "outputs", "widgets", "options"]) {
                for (const [k, v] of Object.entries(nd[sec] || {})) {
                  if (typeof v === "string" && v && v !== k && !reverse.has(v)) reverse.set(v, k);
                }
              }
            }
            TUtils._reverseLabelSource = dict;
            TUtils._reverseLabelMap = new Map(reverse);
          }
        } catch (e) { /* 忽略 */ }
      }

      // 必须先停掉旧字典的观察器：否则恢复后的英文会在等待 syncTranslation
      // 的异步期间被旧观察器重新翻译，且原文账本已清，之后就再也恢复不了。
      stopMenuTranslation();
      TUtils._dragObserver?.disconnect?.();
      TUtils._dragObserver = null;

      // 叠加层激活状态与开关同步：关闭时 getter 立即返回 base 原文，开启时返回译文。
      // 首帧显示路径只做“快操作”：翻开关、恢复/填充叠加层缓存、DOM 同步；
      // 字典集合重建、vue-i18n 注入、nodeDefs/搜索索引重建等全局重活延后到空闲时执行。
      this.configureOverlay();
      displayOverlay.setActive(!!enabled && isTranslationEnabled());
      const app = window.comfyAPI?.app?.app || window.app;

      if (enabled && isTranslationEnabled()) {
        // 先恢复字典引用（缓存命中时为纯赋值，不发请求、不重建集合）。
        const cachedDict = TUtils._dictCache?.get(currentConfig.locale);
        if (cachedDict && cachedDict.Nodes && Object.keys(cachedDict.Nodes).length) {
          TUtils.T = cachedDict;
          window.__UiTranslated = TUtils.T;
          TUtils._dictVersion = (TUtils._dictVersion || 0) + 1;
          TUtils.buildTranslatedValueSet(cachedDict);
          TUtils.configureOverlay();
          TUtils.installDynamicLabelTemplates();
        } else {
          await this.syncTranslation();
        }
        const applyNode = (node) => {
          if (!node || this.isSubgraphNode(node)) return;
          // 强制重跑：子图内部节点可能是在关闭状态下创建的，需要清掉去重标记
          delete node._uiiaiii_apply_state;
          this.applyNodeTranslation(node);
        };
        for (const node of nodes) applyNode(node);
        // app.graph 可能只覆盖根图；当前正在编辑的子图要单独遍历
        const currentGraph = app?.canvas?.graph;
        if (currentGraph && currentGraph !== app?.graph) {
          for (const node of this.collectAllNodes(currentGraph)) applyNode(node);
        }
        // applyNodeTranslation 只处理节点/端口/标题；原生 widget 的 label 需要显式重译，
        // 否则关闭再开启翻译后，已还原成英文的原生控件（ManualSigmas、RG Seed 按钮等）不会回到中文。
        for (const node of nodes) this.translateNodeWidgetLabels(node);
        const activeGraph = app?.canvas?.graph;
        if (activeGraph && activeGraph !== app?.graph) {
          for (const node of this.collectAllNodes(activeGraph)) this.translateNodeWidgetLabels(node);
        }
        // 叠加层缓存已填充：激活并通知 Vue 重渲染（首帧中文）。
        this.setOverlayActive(true);
        // 让子图入口按钮首帧就是中文，避免退出子图后再补翻译造成刷新
        this.applySubgraphButtonI18n(true);
        this.watchEnabledSubgraphButtons();
        applyMenuTranslation(this.T);
        // 关闭翻译时断开的 DOM widget 观察器在重新开启后恢复，并重译已标记的根
        // （须在 applyMenuTranslation 设置好 texe.T 之后）。
        try { resumeDomWidgetObservers(); } catch (e) { /* 忽略 */ }
        // Nodes 2.0 控件 DOM 是异步渲染的：首轮同步可能错过，
        // 下一帧和稍后再补一次，避免开关翻译后控件名丢失
        requestAnimationFrame(() => this.syncNodeDomLabels(nodes));
        setTimeout(() => this.syncNodeDomLabels(nodes), 150);
        setTimeout(() => this.syncNodeDomLabels(nodes), 500);
        // 子图入口按钮由节点 DOM 渲染，开启后补扫一次，覆盖异步渲染
        this.syncSubgraphButtons();
        this.syncNodeActionButtons();
        setTimeout(() => this.syncSubgraphButtons(), 300);
        setTimeout(() => this.syncSubgraphButtons(), 800);
        setTimeout(() => this.syncNodeActionButtons(), 300);
        setTimeout(() => this.syncNodeActionButtons(), 800);
      } else {
        restoreDomTranslations();
        for (const node of nodes) this.restoreNodeDisplay(node);
        // 关闭方向：仍需还原 vue-i18n 注入的 nodeDefs/Menu 消息并清空对外字典引用。
        await this.syncTranslation();
        this.setOverlayActive(false);
        // 恢复子图按钮的 i18n 原文，避免开启时覆盖的中文残留
        this.applySubgraphButtonI18n(false);
        // 关闭后立即、下一帧和稍后再强制恢复节点 DOM，
        // 覆盖 Nodes 2.0 组件缓存的标题/控件名译文
        const skipSubgraphIds = new Set(
          nodes.filter(node => this.isSubgraphNode(node)).map(node => String(node.id))
        );
        const syncDom = () => {
          restoreNodeDomText(reverse, skipSubgraphIds);
          this.restoreNodeDomToEnglish(nodes);
        };
        syncDom();
        requestAnimationFrame(syncDom);
        setTimeout(syncDom, 80);
        setTimeout(syncDom, 250);

        // 子图可能在关闭翻译之后才打开，监听内部节点 DOM 新增并补做恢复
        this.watchDisabledNodeDom();
      }
      // 触发下拉控件重新计算显示值（Nodes 2.0 缓存需要响应式更新）
      this.refreshComboWidgets(nodes);
      this.syncComboDomLabels(nodes);
      this.syncNodeDomLabels(nodes);
      this.syncNodeActionButtons();
      graph?.setDirtyCanvas?.(true, true);
      // 节点画布/下拉控件：强制重绘，避免关闭翻译后控件显示值要点击一次才更新
      if (graph?._nodes) {
        for (const node of graph._nodes) node?.setDirtyCanvas?.(true, true);
      }
      const comfyApp = window.comfyAPI?.app?.app || window.app;
      comfyApp?.canvas?.setDirty?.(true, true);
      comfyApp?.canvas?.draw?.(true, true);
      // 节点渲染器/组件更新是异步的：下一帧再强制重绘一次，
      // 确保下拉当前值不会停留在旧语言的画面缓存里
      requestAnimationFrame(() => {
        this.syncComboDomLabels(nodes);
        this.syncNodeDomLabels(nodes);
        graph?.setDirtyCanvas?.(true, true);
        comfyApp?.canvas?.setDirty?.(true, true);
        comfyApp?.canvas?.draw?.(true, true);
      });
      // 全局重活延后到下一帧之后执行：不阻塞首帧显示；用 token 合并连续快速切换，
      // 旧任务完成后不会覆盖新状态。
      this.scheduleGlobalTranslationRefresh(enabled);
      const prevCats = TUtils._dictCache?.[currentConfig.locale]?.NodeCategory || {};
      window.dispatchEvent(new CustomEvent("uiiaiii-translation-state-changed", {
        detail: { enabled: isTranslationEnabled(), previousCategories: prevCats }
      }));
    } catch (e) {
      error("切换翻译状态失败:", e);
    }
  }

  /**
   * 把切换翻译时的全局重活（整页 DOM 翻译、vue-i18n 注入、nodeDefs 翻译、搜索索引重建）
   * 延后到首帧显示之后执行：首帧只走叠加层 + 节点/DOM 快路径（实测 ~15ms）。
   * 用 token 合并连续快速切换：只有最后一次切换的任务会执行，旧任务不会覆盖新状态。
   */
  static scheduleGlobalTranslationRefresh(enabled) {
    try {
      const token = (this._globalRefreshToken = (this._globalRefreshToken || 0) + 1);
      clearTimeout(this._globalRefreshTimer);
      // 先让浏览器完成一帧绘制（rAF），再把重活放到下一轮宏任务，避免阻塞首帧显示。
      const run = async () => {
        if (token !== this._globalRefreshToken) return;
        try {
          if (enabled && isTranslationEnabled()) {
            // 开启快速路径跳过了 syncTranslation：后台补做整页 DOM 翻译、vue-i18n 注入等。
            await this.syncTranslation();
            if (token !== this._globalRefreshToken) return;
          }
          this.applyNodeTypeTranslation(window.comfyAPI?.app?.app || window.app);
          this.refreshNodeSearchIndex();
        } catch (e) { /* 忽略 */ }
      };
      requestAnimationFrame(() => {
        if (token !== this._globalRefreshToken) return;
        this._globalRefreshTimer = setTimeout(run, 0);
      });
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 触发下拉控件的响应式刷新。
   * Nodes 2.0 / Vue 渲染的节点会缓存下拉当前值的显示文本，关闭翻译或
   * 切换语言后仅重绘画布不会更新，必须让组件重新计算一次。
   */
  static refreshComboWidgets(nodes) {
    for (const node of nodes || []) {
      const widgets = node?.widgets;
      if (!Array.isArray(widgets)) continue;
      for (const w of widgets) {
        if (!w || w.type !== "combo") continue;
        if (w.options && Array.isArray(w.options.values)) {
          // 重新赋值数组引用，触发 Vue 的响应式依赖更新
          w.options.values = w.options.values.slice();
        }
        // 替换 getOptionLabel 引用（内部仍调用原函数），让依赖它的
        // 下拉组件重新计算当前值；每次切换都换新引用以触发更新
        if (w.options && typeof w.options.getOptionLabel === "function") {
          const base = w.options.getOptionLabel._uiiaiii_base || w.options.getOptionLabel;
          const wrapped = (value) => base(value);
          wrapped._uiiaiii_base = base;
          w.options.getOptionLabel = wrapped;
        }
      }
    }
  }

  /**
   * 取节点字段的译文：节点级字典优先，全局 Menu 兜底。
   * 2.0 和经典模式必须共用这一个入口，保证同一字段只出现一种译文。
   */
  static getNodeFieldTranslation(node, section, name) {
    try {
      if (!name || !this.T) return null;
      const cls = node?.constructor?.comfyClass || node?.constructor?.type;
      const dict = cls && this.T.Nodes ? this.T.Nodes[cls] : null;
      const lookup = (key) => {
        const value = dict?.[section]?.[key];
        return (typeof value === "string" && value) ? value : null;
      };
      let translated = lookup(name);
      if (!translated && String(name).includes(".")) {
        // DynamicCombo 子字段：前端 widget 名为 "format.bit_depth"，
        // 字典历史键为 "format_bit_depth"，两种格式都要覆盖
        const dotted = String(name);
        translated = lookup(dotted.replace(/\./g, "_")) || lookup(dotted.split(".").pop());
      }
      if (!translated) translated = this.T.Menu?.[name] || null;
      if (!translated && String(name).includes(".")) {
        const dotted = String(name);
        translated = this.T.Menu?.[dotted.replace(/\./g, "_")]
          || this.T.Menu?.[dotted.split(".").pop()]
          || null;
      }
      return translated;
    } catch (e) {
      return null;
    }
  }

  /**
   * 2.0 节点 DOM 文本覆盖：控件名、输入/输出端口名直接使用节点级字典译文。
   * 插件自带的英文/中文 label 不作为最终显示，保证与经典模式一致。
   */
  static syncNodeDomLabels(nodes) {
    if (!isTranslationEnabled()) return;
    try {
      const allNodes = this.collectAllNodes({ _nodes: nodes });
      const rootMap = this.getNodeDomRootMap();
      for (const node of allNodes) {
        if (!node || node.id === undefined) continue;
        // 可选插件适配器：Vue 渲染的 DOM widget / 原生行控件不走 Canvas 绘制，
        // 在 DOM 同步路径也补挂一次（只对已注册且匹配的适配器生效，子图内部同样处理）。
        if (findLabelAdapters(node).length) {
          syncAdaptersForNode(node, this.getLabelAdapterContext());
        }
        // 子图内部节点可能与主图节点使用相同 id，处理该 id 下全部匹配的 DOM 根
        const roots = rootMap.get(String(node.id)) || [];
        if (!roots.length) continue;

        if (this.isSubgraphNode(node)) {
          // 子图自定义接口不翻译，但容器底部的入口操作按钮要翻译。
          // 只处理按钮的文本节点，兼容 "Enter" / "Enter subgraph" 和无 span 的版本。
          for (const root of roots) {
            const enterBtn = this.findSubgraphButton(root);
            if (!enterBtn) continue;
            this.translateSubgraphButtonText(enterBtn);
            // 组件重渲染可能用 i18n 英文覆盖文本，观察覆盖后重译
            this.watchSubgraphButton(enterBtn);
          }
          continue;
        }

        for (const root of roots) {
          // 节点内的按钮控件（如 rgthree 随机种的 Randomize Each Time）
          // 没有 widget-name/label，文本直接渲染在 button 里，单独处理
          this.translateNodeButtons(root);
          // 插件自绘 DOM widget（addDOMWidget）：内部文案由插件直接写进 DOM，
          // 统一交给通用 DOM 翻译（标记根 + 动态观察器；输入控件由 tSkip 排除）。
          try { translateCustomDomWidgets(node); } catch (e) { /* 忽略 */ }

          // 控件名标签
          for (const wEl of root.querySelectorAll('[data-testid="node-widget"][data-widget-name]')) {
            const name = wEl.getAttribute("data-widget-name");
            if (!name) continue;
            // combo/数字等控件用 widget-layout-field-label；
            // 多行文本（textarea）等控件用组件内的浮动 <label>，没有该 testid
            const labelEl = wEl.querySelector('[data-testid="widget-layout-field-label"]')
              || wEl.querySelector("label");
            const widget = (node.widgets || []).find(item => item && item.name === name);
            if (this.isUserCustomLabel(widget, node)) continue;
            let translated = this.getNodeFieldTranslation(node, "widgets", name);
            if (!translated && labelEl) {
              // 官方 nodeDefs 的字段显示名（如 "control after generate"）不是字段键，
              // 用 DOM 当前文本再查一次全局 Menu。
              translated = this.T.Menu?.[labelEl.textContent?.trim()] || null;
            }
            if (translated && labelEl && labelEl.textContent !== translated) {
              if (labelEl.dataset.uiiaiiiOrigText === undefined) {
                labelEl.dataset.uiiaiiiOrigText = labelEl.textContent;
              }
              labelEl.textContent = translated;
            }
            // 布尔开关（Enable/Disable）文案
            this.syncToggleLabels(widget, wEl);
          }

          // 输入/输出端口名
          for (const slotEl of root.querySelectorAll(".lg-slot--input, .lg-slot--output")) {
            const dot = slotEl.querySelector("[data-slot-key]");
            const key = dot?.getAttribute("data-slot-key") || "";
            const isInput = slotEl.classList.contains("lg-slot--input");
            const match = key.match(isInput ? /-in-(\d+)$/ : /-out-(\d+)$/);
            if (!match) continue;
            const index = parseInt(match[1], 10);
            const slot = (isInput ? node.inputs : node.outputs)?.[index];
            if (!slot || typeof slot.name !== "string") continue;
            if (this.isUserCustomLabel(slot, node)) continue;
            const section = isInput ? "inputs" : "outputs";
            let translated = this.getNodeFieldTranslation(node, section, slot.name);
            if (!translated) {
              // 官方 nodeDefs 用输出索引作 key（"0"/"1"），按索引再查一次
              const cls = node.constructor?.comfyClass || node.constructor?.type;
              const byIndex = cls ? this.T.Nodes?.[cls]?.[section]?.[String(index)] : null;
              if (typeof byIndex === "string" && byIndex) translated = byIndex;
            }
            if (!translated && typeof slot.label === "string") {
              translated = this.T.Menu?.[slot.label] || null;
            }
            if (!translated) continue;
            const labelEl = slotEl.querySelector(".editable-text span") || slotEl.querySelector("span");
            if (labelEl && labelEl.textContent !== translated) {
              if (labelEl.dataset.uiiaiiiOrigText === undefined) {
                labelEl.dataset.uiiaiiiOrigText = labelEl.textContent;
              }
              labelEl.textContent = translated;
            }
          }
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 翻译节点内的按钮控件文本。
   * 这类按钮没有 label 元素、也可能没有 data-widget-name，
   * 文本直接来自插件常量（如 rgthree 的 "🎲 Randomize Each Time"）。
   */
  static translateNodeButtons(root) {
    try {
      const menu = this.T?.Menu || {};
      for (const btn of root.querySelectorAll("button, [role='button']")) {
        const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        let tn;
        while ((tn = walker.nextNode())) {
          const parent = tn.parentElement;
          if (!parent || parent.closest("i, svg, [class*='icon-'], [class*='lucide']")) continue;
          const raw = tn.nodeValue || "";
          const key = raw.trim();
          if (!key) continue;
          const translated = menu[key];
          if (!translated || translated === key) continue;
          tn.nodeValue = raw.replace(key, translated);
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 布尔开关控件（WidgetToggleSwitch）：插件的 on/off 文案是英文 Enable/Disable，
   * 由 Vue 按 widget.options.on/off 直接渲染，不在通用 DOM 翻译范围内。
   * 这里把 options 改成译文（Vue 重渲染后仍是中文），并同步当前 DOM 文本。
   */
  static syncToggleLabels(widget, wEl = null) {
    try {
      const options = widget?.options;
      if (!options) return;
      const dict = this.T?.Menu || {};
      for (const key of ["on", "off"]) {
        const value = options[key];
        if (typeof value !== "string" || !value) continue;
        const origKey = `_uiiaiii_orig_${key}`;
        if (options[origKey] !== undefined) continue;
        const translated = dict[value];
        if (!translated || translated === value) continue;
        options[origKey] = value;
        options[key] = translated;
      }
      if (!wEl) return;
      // Vue 不会因普通 options 变更立即重绘，直接同步文本节点
      for (const btn of wEl.querySelectorAll("button, [role='radio']")) {
        const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const raw = node.nodeValue || "";
          const key = raw.trim();
          if (!key) continue;
          if (key !== options._uiiaiii_orig_on && key !== options._uiiaiii_orig_off) continue;
          const translated = dict[key];
          if (!translated || translated === key) continue;
          node.nodeValue = raw.replace(key, translated);
          btn.dataset.uiiaiiiOrigText = key;
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 只翻译按钮内的文本节点，跳过图标字体元素。
   * 部分版本的子图按钮没有 span，textContent 会混入图标字符，
   * 不能直接用整个按钮的 textContent 查字典。
   */
  static translateSubgraphButtonText(btn) {
    if (!btn) return false;
    let changed = false;
    try {
      const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent) continue;
        if (parent.closest("i, svg, [class*='icon-'], [class*='lucide']")) continue;
        const raw = node.nodeValue || "";
        const key = raw.trim();
        if (!key) continue;
        const translated = TUtils.T?.Menu?.[key];
        if (translated && translated !== key) {
          node.nodeValue = raw.replace(key, translated);
          if (!btn.dataset.uiiaiiiOrigText) btn.dataset.uiiaiiiOrigText = key;
          changed = true;
        }
      }
    } catch (e) { /* 忽略 */ }
    return changed;
  }

  /**
   * 覆盖 ComfyUI i18n 中「进入/退出子图」按钮的文案。
   * 按钮由 Vue 的 t() 渲染，只做 DOM 后置翻译一定会先显示英文再变中文；
   * 开启时直接改 i18n 消息，让按钮首次渲染就是目标语言，退出子图不再闪。
   */
  /**
   * 从 Vue app 的 provides 中找真实的 vue-i18n composer。
   * app.config.globalProperties.$i18n 在当前前端只是 locale 字符串，不能用于改消息。
   */
  static getAppI18nComposer() {
    try {
      const app = document.querySelector("#vue-app")?.__vue_app__;
      const provides = app?._context?.provides;
      if (!provides) return null;
      for (const key of Reflect.ownKeys(provides)) {
        const value = provides[key];
        if (!value || typeof value !== "object") continue;
        if (typeof value.mergeLocaleMessage === "function" && value.locale) {
          return value;
        }
        if (value.global && typeof value.global.mergeLocaleMessage === "function") {
          return value.global;
        }
      }
    } catch (e) { /* 忽略 */ }
    return null;
  }

  /**
   * 把字典译文注入 vue-i18n 消息，让官方组件首帧就渲染中文。
   * 仅靠 DOM 后置替换至少晚一帧，右侧面板标题等会先闪英文再变中文。
   */
  static injectI18nTranslations(enabled) {
    try {
      const composer = this.getAppI18nComposer();
      if (!composer) return;
      const locale = composer.locale?.value || "en";
      if (!this._i18nInjected) this._i18nInjected = new Map();
      if (!this._i18nPathIndex) this._i18nPathIndex = new Map();

      let index = this._i18nPathIndex.get(locale);
      if (!index) {
        // 英文原文 → i18n key 路径（注入前构建，保留原始英文映射）
        index = new Map();
        const walk = (obj, prefix) => {
          for (const [k, v] of Object.entries(obj || {})) {
            const path = prefix ? prefix + "." + k : k;
            // nodeDefs 由 injectNodeDefsI18n 单独管理（带完整快照/还原）；
            // 通用 Menu 注入不能把 nodeDefs.* 当成宿主 UI 词条写中文，
            // 否则关闭翻译后 snapshot 恢复仍会覆盖到带中文的当前消息，导致残留。
            if (path === "nodeDefs" || path.startsWith("nodeDefs.")) continue;
            if (typeof v === "string") {
              if (!index.has(v)) index.set(v, []);
              index.get(v).push(path);
            } else if (v && typeof v === "object") {
              walk(v, path);
            }
          }
        };
        walk(composer.getLocaleMessage?.(locale) || {}, "");
        this._i18nPathIndex.set(locale, index);
      }

      const setPath = (root, path, value) => {
        const parts = path.split(".");
        let cur = root;
        for (let i = 0; i < parts.length - 1; i++) {
          const key = parts[i];
          if (!cur[key] || typeof cur[key] !== "object") cur[key] = {};
          cur = cur[key];
        }
        cur[parts[parts.length - 1]] = value;
      };

      if (enabled) {
        const menu = this.T?.Menu || {};
        const patch = {};
        let count = 0;
        for (const [en, zh] of Object.entries(menu)) {
          if (typeof zh !== "string" || !zh || en === zh) continue;
          const paths = index.get(en);
          if (!paths) continue;
          for (const path of paths) {
            if (!this._i18nInjected.has(path)) this._i18nInjected.set(path, en);
            setPath(patch, path, zh);
            count++;
          }
        }
        if (count) composer.mergeLocaleMessage(locale, patch);
        // 英文界面（或宿主未加载中文语言包）时，把本插件节点词典按官方 nodeDefs
        // 结构注入当前 composer：宿主新建节点时 addInputWidget 会直接读取它，
        // 首帧即中文，不再依赖把中文写进 locales/en/nodeDefs.json。
        this.injectNodeDefsI18n(enabled, composer, locale);
      } else {
        // 关闭翻译：把注入过的 key 恢复为英文原文
        if (this._i18nInjected.size) {
          const patch = {};
          for (const [path, original] of this._i18nInjected) setPath(patch, path, original);
          composer.mergeLocaleMessage(locale, patch);
          this._i18nInjected.clear();
        }
        this.injectNodeDefsI18n(false, composer, locale);
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 把节点词典按官方 nodeDefs 结构注入当前 composer 语言（仅非中文界面）。
   * 注入前保存该语言原始 nodeDefs 快照，关闭翻译时整体还原，保证宿主默认状态干净。
   */
  static injectNodeDefsI18n(enabled, composer, locale) {
    try {
      if (!composer) return;
      if (!this._nodeDefsInjected) this._nodeDefsInjected = new Map();
      if (!enabled) {
        const snapshot = this._nodeDefsInjected.get(locale);
        if (snapshot === undefined) return;
        const current = composer.getLocaleMessage?.(locale) || {};
        const restored = { ...current };
        if (snapshot === null) delete restored.nodeDefs;
        else restored.nodeDefs = snapshot;
        composer.setLocaleMessage(locale, restored);
        this._nodeDefsInjected.delete(locale);
        this._nodeDefsAppliedPatch?.delete(locale);
        return;
      }
      // 宿主界面语言本身是中文时，官方语言包已包含中文 nodeDefs，无需重复注入。
      if (locale !== "en") return;
      if (!this._nodeDefsInjected.has(locale)) {
        const current = composer.getLocaleMessage?.(locale) || {};
        const existing = current.nodeDefs;
        this._nodeDefsInjected.set(locale, existing === undefined ? null : JSON.parse(JSON.stringify(existing)));
      }
      // 后端在词典响应里附带按官方结构编译好的 NodeDefs（仅包含当前已加载节点类），
      // 直接注入；这样标题/描述/字段名/tooltip/输出槽都由宿主官方 getter 读取。
      const patch = this.T?.NodeDefs || null;
      if (patch && typeof patch === "object" && Object.keys(patch).length) {
        // 幂等：同一份 patch 已注入当前 composer 的该 locale 时不再重复 merge，
        // 避免每次开启翻译都对 1800+ nodeDefs 做一次 vue-i18n 全量响应式合并（实测 ~140ms）。
        if (this._nodeDefsAppliedPatch && this._nodeDefsAppliedPatch.get(locale) === patch) return;
        composer.mergeLocaleMessage(locale, { nodeDefs: patch });
        if (!this._nodeDefsAppliedPatch) this._nodeDefsAppliedPatch = new Map();
        this._nodeDefsAppliedPatch.set(locale, patch);
      }
    } catch (e) { /* 忽略 */ }
  }

  /** 读取宿主 composer 当前语言下的官方 nodeDefs 条目（无则返回 null）。 */
  static getHostNodeDef(classType) {
    try {
      if (!classType) return null;
      const composer = this.getAppI18nComposer();
      if (!composer) return null;
      const locale = composer.locale?.value || "en";
      const defs = composer.getLocaleMessage?.(locale)?.nodeDefs;
      if (!defs) return null;
      return defs[classType] || null;
    } catch (e) {
      return null;
    }
  }

  static applySubgraphButtonI18n(enabled) {
    try {
      const composer = this.getAppI18nComposer();
      if (!composer) return;

      const locale = composer.locale?.value || "en";
      if (!TUtils._i18nBtnOrig) TUtils._i18nBtnOrig = {};
      if (!TUtils._i18nBtnOrig[locale]) {
        const g = composer.getLocaleMessage?.(locale)?.g || {};
        TUtils._i18nBtnOrig[locale] = {
          enter: g.enter,
          enterSubgraph: g.enterSubgraph
        };
      }

      if (enabled) {
        const menu = TUtils.T?.Menu || {};
        composer.mergeLocaleMessage(locale, {
          g: {
            enter: menu["Enter"] || "进入",
            enterSubgraph: menu["Enter subgraph"] || "进入子图"
          }
        });
      } else {
        composer.mergeLocaleMessage(locale, { g: TUtils._i18nBtnOrig[locale] });
      }
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 开启翻译时监听子图按钮 DOM 新增。
   * MutationObserver 在浏览器绘制前执行，插入时立即翻译，
   * 这样退出子图后按钮第一帧就是中文，不需要等 120ms 的补扫。
   */
  /**
   * 节点 DOM 晚于补扫出现时的增量翻译。
   * Nodes 2.0 的节点/控件是异步渲染的（含展开高级输入），首次补扫可能
   * 早于 DOM 挂载，导致控件名残留英文；这里按新增 DOM 的节点 id 合并调度。
   */
  static scheduleNodeDomSync(root) {
    try {
      const el = root?.nodeType === 1
        ? (root.matches?.("[data-node-id]") ? root : root.closest?.("[data-node-id]"))
        : null;
      if (!this._domSyncIds) this._domSyncIds = new Set();
      if (el?.dataset?.nodeId !== undefined) this._domSyncIds.add(String(el.dataset.nodeId));
      if (this._domSyncRaf) return;
      this._domSyncRaf = requestAnimationFrame(() => {
        this._domSyncRaf = null;
        if (!isTranslationEnabled()) {
          this._domSyncIds?.clear();
          return;
        }
        const app = window.comfyAPI?.app?.app || window.app;
        const all = this.collectAllNodes(app?.canvas?.graph || app?.graph);
        const ids = this._domSyncIds || new Set();
        this._domSyncIds = new Set();
        const targets = ids.size
          ? all.filter((node) => ids.has(String(node?.id)))
          : all;
        if (!targets.length) return;
        this.syncNodeDomLabels(targets);
        this.syncNodeActionButtons();
      });
    } catch (e) { /* 忽略 */ }
  }

  static watchEnabledSubgraphButtons() {
    try {
      if (this._enabledBtnObserver) return;
      const observer = new MutationObserver((mutations) => {
        if (!isTranslationEnabled()) return;
        for (const m of mutations) {
          // Vue 重渲染控件名时直接改写文本节点，不会新增 DOM；
          // 节点内的文本变化需要重新同步一次该节点的控件/端口译文
          if (m.type === "characterData") {
            const el = m.target.parentElement;
            if (el?.closest?.("[data-node-id]")) TUtils.scheduleNodeDomSync(el);
            continue;
          }
          for (const n of m.addedNodes || []) {
            if (n.nodeType !== 1) continue;
            const buttons = [];
            if (n.matches?.('[data-testid="subgraph-enter-button"]')) buttons.push(n);
            n.querySelectorAll?.('[data-testid="subgraph-enter-button"]').forEach((b) => buttons.push(b));
            for (const btn of buttons) {
              if (!btn.closest(".lg-node")) continue;
              TUtils.translateSubgraphButtonText(btn);
              TUtils.watchSubgraphButton(btn);
            }
            if (n.closest?.(".lg-node") || n.querySelector?.(".lg-node")) {
              TUtils.scheduleNodeActionButtonSync();
              // 新增节点根 / 节点内部控件（如展开高级输入后才渲染的控件）
              TUtils.scheduleNodeDomSync(n);
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      this._enabledBtnObserver = observer;
    } catch (e) { /* 忽略 */ }
  }

  static stopEnabledSubgraphButtonsWatch() {
    try { this._enabledBtnObserver?.disconnect?.(); } catch (e) { /* 忽略 */ }
    this._enabledBtnObserver = null;
  }

  /**
   * 对当前正在编辑的图（可能是多层子图）补一次节点翻译。
   * 子图内部节点是 canvas 绘制，进入更深层时不会触发 DOM 同步，
   * 需要在视图切换后按节点去重状态补跑。
   */
  /**
   * 切换工作流/进出子图时统一补一次翻译。
   * 子图内部节点由 LiteGraph 在 configure 时直接实例化，不触发
   * nodeCreated/loadedGraphNode，只能靠图切换时机主动补扫。
   */
  static scheduleGraphSwitchSync(graph) {
    const run = () => {
      try {
        const nodes = this.collectAllNodes(graph);
        if (isTranslationEnabled()) {
          for (const node of nodes) {
            if (!node || this.isSubgraphNode(node)) continue;
            this.applyNodeTranslation(node);
          }
          this.syncNodeDomLabels(nodes);
          this.syncNodeActionButtons();
          this.syncSubgraphButtons();
        } else {
          // 关闭翻译：内部节点对象可能带旧译文，逐节点还原
          for (const node of nodes) this.translateNodeWidgetLabels(node);
          this.restoreNodeDomToEnglish(nodes);
        }
        const comfyApp = window.comfyAPI?.app?.app || window.app;
        comfyApp?.canvas?.setDirty?.(true, true);
        comfyApp?.canvas?.draw?.(true, true);
      } catch (e) { /* 忽略 */ }
    };
    // 节点对象在 setGraph 内同步建立，DOM 由 Vue 异步渲染：
    // 立即 + 下一帧 + 延迟各补一次，首帧尽量中文并覆盖迟到渲染的节点
    queueMicrotask(run);
    requestAnimationFrame(run);
    clearTimeout(this._graphSwitchTimer);
    this._graphSwitchTimer = setTimeout(run, 180);
  }

  static watchSubgraphGraphChange() {
    try {
      const canvas = app?.canvas;
      if (!canvas || this._graphChangeCanvas === canvas) return;
      this._graphChangeCanvas = canvas;
      const setGraph = canvas.setGraph;
      if (typeof setGraph !== "function") return;
      canvas.setGraph = function (graph, ...args) {
        const result = setGraph.call(this, graph, ...args);
        // 工作流加载、进出任意层级子图都会经过 setGraph；
        // 不依赖 pointerup，避免快捷键/双击进入子图时漏译。
        TUtils.scheduleGraphSwitchSync(graph || this.graph);
        return result;
      };
    } catch (e) { /* 忽略 */ }
  }

  /** 节点 DOM 新增时合并触发操作按钮翻译，避免逐节点全量扫描 */
  static scheduleNodeActionButtonSync() {
    if (this._actionBtnRaf) return;
    this._actionBtnRaf = requestAnimationFrame(() => {
      this._actionBtnRaf = null;
      this.syncNodeActionButtons();
    });
  }

  static syncCurrentGraphTranslations() {
    if (!isTranslationEnabled()) return;
    try {
      const app = window.comfyAPI?.app?.app || window.app;
      const seen = new Set();
      for (const graph of [app?.canvas?.graph, app?.graph]) {
        for (const node of this.collectAllNodes(graph)) {
          if (!node || seen.has(node)) continue;
          seen.add(node);
          if (this.isSubgraphNode(node)) continue;
          this.applyNodeTranslation(node);
        }
      }
      app?.canvas?.setDirty?.(true, true);
      app?.graph?.setDirtyCanvas?.(true, true);
      app?.canvas?.draw?.(true, true);
    } catch (e) { /* 忽略 */ }
  }

  /** 取按钮真实文本，跳过图标字体元素 */
  static getButtonText(btn) {
    if (!btn) return "";
    let text = "";
    try {
      const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (parent?.closest("i, svg, [class*='icon-'], [class*='lucide']")) continue;
        text += node.nodeValue || "";
      }
    } catch (e) { /* 忽略 */ }
    return text.trim();
  }

  /** 翻译节点上的操作按钮（Issues / Show advanced / Hide advanced inputs 等） */
  static syncNodeActionButtons() {
    if (!isTranslationEnabled()) return;
    try {
      document.querySelectorAll(".lg-node button, .lg-node [role='button']").forEach((btn) => {
        // 控件内部按钮交给控件/下拉翻译，避免误改值显示
        if (btn.closest('[data-testid="node-widget"], .lg-node-widget')) return;
        const text = this.getButtonText(btn);
        if (!text) return;
        if (!this.T?.Menu?.[text] && !/^(Enter|Exit)( subgraph)?$/i.test(text)) return;
        this.translateSubgraphButtonText(btn);
        this.watchSubgraphButton(btn);
      });
    } catch (e) { /* 忽略 */ }
  }

  /** 扫描当前 DOM 中全部子图入口按钮并翻译（进入/退出子图后补一次） */
  static syncSubgraphButtons() {
    if (!isTranslationEnabled()) return;
    try {
      let buttons = Array.from(
        document.querySelectorAll('[data-testid="subgraph-enter-button"]')
      );
      if (!buttons.length) {
        buttons = Array.from(document.querySelectorAll("button")).filter((btn) =>
          /^(Enter|Exit)( subgraph)?$/i.test((btn.textContent || "").trim())
        );
      }
      for (const btn of buttons) {
        if (!btn.closest(".lg-node")) continue;
        this.translateSubgraphButtonText(btn);
        this.watchSubgraphButton(btn);
      }
    } catch (e) { /* 忽略 */ }
  }

  /** 查找子图入口按钮（兼容不同版本是否有 data-testid） */
  static findSubgraphButton(root) {
    if (!root) return null;
    try {
      const known = root.querySelector('[data-testid="subgraph-enter-button"]');
      if (known) return known;
      return Array.from(root.querySelectorAll("button")).find((btn) =>
        /^(Enter|Exit)( subgraph)?$/i.test((btn.textContent || "").trim())
      ) || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 子图按钮文案由 Vue 的 i18n 渲染，组件重渲染时可能用英文覆盖 DOM 译文。
   * 观察按钮文本，一旦被覆盖立即重新翻译。
   */
  static watchSubgraphButton(btn) {
    if (!btn || btn._uiiaiii_btn_watch) return;
    btn._uiiaiii_btn_watch = true;
    try {
      const observer = new MutationObserver(() => {
        if (!isTranslationEnabled()) return;
        // 组件重渲染可能用 i18n 英文覆盖文本；只处理文本节点，忽略图标
        TUtils.translateSubgraphButtonText(btn);
      });
      observer.observe(btn, { childList: true, characterData: true, subtree: true });
      if (!TUtils._subgraphBtnObservers) TUtils._subgraphBtnObservers = new Set();
      TUtils._subgraphBtnObservers.add(observer);
    } catch (e) { /* 忽略 */ }
  }

  static stopSubgraphButtonWatch() {
    try {
      for (const observer of this._subgraphBtnObservers || []) observer.disconnect();
    } catch (e) { /* 忽略 */ }
    this._subgraphBtnObservers = null;
  }

  /** 一次性收集全部节点 DOM 根并按 id 分组，避免逐节点做全文档查询 */
  static getNodeDomRootMap() {
    const map = new Map();
    try {
      document.querySelectorAll("[data-node-id]").forEach((el) => {
        const id = String(el.dataset.nodeId || "");
        if (!id) return;
        const list = map.get(id);
        if (list) list.push(el);
        else map.set(id, [el]);
      });
    } catch (e) { /* 忽略 */ }
    return map;
  }

  /** 用户手动改过的端口/控件名：有自定义 label 且不是插件写入的译文标记 */
  static isUserCustomLabel(item, node = null) {
    if (!item) return false;
    if (item._uiiaiii_applied !== undefined) return false;
    const label = item.label;
    if (typeof label !== "string" || !label || label === item.name) return false;
    // 命中字典译文的 label 是翻译残留，不是用户自定义，关闭时要恢复
    if (isAlreadyTranslatedText(label)) return false;
    // 节点字典里存在该字段译文时，英文 label 是插件提供的显示名
    // （例如多行文本控件的浮动标签），不是用户手动改的名字
    if (node) {
      const cls = node.constructor?.comfyClass || node.constructor?.type;
      const dict = cls ? this.T.Nodes?.[cls] : null;
      if (dict?.widgets?.[item.name] || dict?.inputs?.[item.name] || dict?.outputs?.[item.name]) {
        return false;
      }
    }
    return true;
  }

  /**
   * 关闭翻译时按节点数据强制恢复英文：
   * 端口名/控件名直接使用 name（或插件的英文 label），不依赖反向字典。
   * 用户手动改过的中文 label 保留。
   */
  static restoreNodeDomToEnglish(nodes) {
    try {
      const rootMap = this.getNodeDomRootMap();
      for (const node of nodes || []) {
        if (!node || node.id === undefined) continue;
        // 子图内部节点可能与主图节点使用相同 id，处理该 id 下全部匹配的 DOM 根
        const roots = rootMap.get(String(node.id)) || [];
        if (!roots.length) continue;

        if (this.isSubgraphNode(node)) {
          // 子图接口保持用户命名，只恢复容器入口按钮。
          // 优先用记录的原本文案，兼容 "Enter" / "Enter subgraph"。
          for (const root of roots) {
            const enterBtn = this.findSubgraphButton(root);
            if (!enterBtn) continue;
            const orig = enterBtn.dataset.uiiaiiiOrigText || "Enter subgraph";
            const walker = document.createTreeWalker(enterBtn, NodeFilter.SHOW_TEXT);
            let textNode;
            while ((textNode = walker.nextNode())) {
              const parent = textNode.parentElement;
              if (parent?.closest("i, svg, [class*='icon-'], [class*='lucide']")) continue;
              if (TUtils.containsCjk(textNode.nodeValue || "")) {
                textNode.nodeValue = orig;
              }
            }
          }
          continue;
        }

        for (const root of roots) {
          // 节点标题：把已知译文恢复为英文原名（2.0 标题是 DOM 文本）
          if (!node._translation_custom_title) {
            const header = root.querySelector('[data-testid^="node-header-"]');
            if (header) {
              const englishTitle = node.constructor?._uiiaiii_orig_title
                || node.constructor?.comfyClass
                || node.constructor?.type;
              if (englishTitle) {
                const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
                let textNode;
                while ((textNode = walker.nextNode())) {
                  const value = textNode.nodeValue;
                  const key = value && value.trim();
                  if (key && isAlreadyTranslatedText(key)) {
                    textNode.nodeValue = value.replace(key, englishTitle);
                  }
                }
              }
            }
          }

          for (const wEl of root.querySelectorAll('[data-testid="node-widget"][data-widget-name]')) {
            const name = wEl.getAttribute("data-widget-name");
            if (!name) continue;
            const labelEl = wEl.querySelector('[data-testid="widget-layout-field-label"]')
              || wEl.querySelector("label");
            const widget = (node.widgets || []).find(item => item && item.name === name);
            // 布尔开关的 on/off 文案恢复为插件原始英文
            if (widget?.options) {
              for (const k of ["on", "off"]) {
                const origKey = `_uiiaiii_orig_${k}`;
                if (widget.options[origKey] !== undefined) {
                  widget.options[k] = widget.options[origKey];
                  delete widget.options[origKey];
                }
              }
            }
            if (!labelEl || this.isUserCustomLabel(widget, node)) continue;
            if (labelEl.dataset.uiiaiiiOrigText !== undefined) {
              // 优先恢复翻译前的真实英文文本
              if (labelEl.textContent !== labelEl.dataset.uiiaiiiOrigText) {
                labelEl.textContent = labelEl.dataset.uiiaiiiOrigText;
              }
              delete labelEl.dataset.uiiaiiiOrigText;
              continue;
            }
            const label = widget?.label;
            const english = (typeof label === "string" && label && !isAlreadyTranslatedText(label))
              ? label
              : (widget?.name || name);
            if (labelEl.textContent !== english) labelEl.textContent = english;
          }

          for (const slotEl of root.querySelectorAll(".lg-slot--input, .lg-slot--output")) {
            const dot = slotEl.querySelector("[data-slot-key]");
            const key = dot?.getAttribute("data-slot-key") || "";
            const isInput = slotEl.classList.contains("lg-slot--input");
            const match = key.match(isInput ? /-in-(\d+)$/ : /-out-(\d+)$/);
            if (!match) continue;
            const index = parseInt(match[1], 10);
            const slot = (isInput ? node.inputs : node.outputs)?.[index];
            if (!slot || typeof slot.name !== "string") continue;
            if (this.isUserCustomLabel(slot, node)) continue;
            const labelEl = slotEl.querySelector(".editable-text span") || slotEl.querySelector("span");
            if (!labelEl) continue;
            if (labelEl.dataset.uiiaiiiOrigText !== undefined) {
              if (labelEl.textContent !== labelEl.dataset.uiiaiiiOrigText) {
                labelEl.textContent = labelEl.dataset.uiiaiiiOrigText;
              }
              delete labelEl.dataset.uiiaiiiOrigText;
              continue;
            }
            // 端口英文名优先用 slot.label（插件的显示名），没有时才用后端字段名
            const english = (typeof slot.label === "string" && slot.label && !isAlreadyTranslatedText(slot.label))
              ? slot.label
              : slot.name;
            if (labelEl.textContent !== english) {
              labelEl.textContent = english;
            }
          }
        }
      }
      // 节点操作按钮（Issues / Show advanced 等）恢复原始英文文案
      try {
        document.querySelectorAll(
          ".lg-node button[data-uiiaiii-orig-text], .lg-node [role='button'][data-uiiaiii-orig-text]"
        ).forEach((btn) => {
          const orig = btn.dataset.uiiaiiiOrigText;
          if (!orig) return;
          const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
          let textNode;
          while ((textNode = walker.nextNode())) {
            const parent = textNode.parentElement;
            if (parent?.closest("i, svg, [class*='icon-'], [class*='lucide']")) continue;
            if (TUtils.containsCjk(textNode.nodeValue || "")) {
              textNode.nodeValue = orig;
            }
          }
        });
      } catch (e) { /* 忽略 */ }

      // 下拉当前值恢复为英文（复用同一次 DOM 扫描结果）
      this.syncComboDomLabels(nodes, rootMap);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 直接同步节点下拉控件在 DOM 中显示的当前值。
   * 新版 Nodes 2.0 的 combo 控件由 DOM/渲染器缓存显示文本，数据层恢复后
   * 画面仍可能停留在旧语言；这里按 widget 的当前值直接修正可见文本。
   */
  static syncComboDomLabels(nodes, rootMap = null) {
    try {
      const menu = window.__UiTranslated?.Menu || {};
      const enabled = isTranslationEnabled();
      const rootsById = rootMap || this.getNodeDomRootMap();
      for (const node of nodes || []) {
        if (!node || node.id === undefined) continue;
        if (this.isSubgraphNode(node)) continue;
        // 子图内部节点可能与主图节点使用相同 id，处理全部匹配的 DOM 根
        const roots = rootsById.get(String(node.id)) || [];
        if (!roots.length) continue;
        for (const root of roots) {
          for (const w of node.widgets || []) {
            if (!w || w.type !== "combo" || typeof w.name !== "string" || !w.name) continue;
            let text;
            if (enabled) {
              text = this.getNodeFieldTranslation(node, "options", String(w.value));
              if (text === undefined || text === null) text = menu[w.value];
              if (text === undefined && typeof w.options?.getOptionLabel === "function") {
                try { text = w.options.getOptionLabel(w.value); } catch (e) { /* ignore */ }
              }
            }
            if (text === undefined || text === null || text === "") {
              text = w._displayValue ?? w.value;
            }
            if (text === undefined || text === null) continue;
            const escapedName = (typeof CSS !== "undefined" && CSS.escape)
              ? CSS.escape(w.name)
              : String(w.name).replace(/["\\]/g, "\\$&");
            const selector = `button[aria-label="${escapedName}"]`;
            const btn = root.querySelector(selector);
            if (!btn) continue;
            const span = btn.querySelector("span");
            if (span && span.textContent !== String(text)) {
              span.textContent = String(text);
            }
          }
        }
      }
    } catch (e) { /* 忽略，不影响切换 */ }
  }

  /**
   * 收集主图 + 子图内部的全部节点。
   * 子图容器本身跳过翻译，但内部节点需要正常翻译。
   */
  static collectAllNodes(graph) {
    const result = [];
    const seen = new Set();
    const walk = (list) => {
      for (const node of list || []) {
        if (!node || seen.has(node)) continue;
        seen.add(node);
        result.push(node);
        if (node.subgraph && Array.isArray(node.subgraph._nodes)) {
          walk(node.subgraph._nodes);
        }
      }
    };
    walk(graph?._nodes);
    return result;
  }

  /** 合并节点加载后的补翻译/补恢复，避免每个节点各自定时造成多次可见刷新 */
  static scheduleNodeBatch(node) {
    try {
      if (node) {
        if (!this._nodeBatch) this._nodeBatch = new Set();
        this._nodeBatch.add(node);
      }
      clearTimeout(this._nodeBatchTimer);
      this._nodeBatchTimer = setTimeout(() => this.flushNodeBatch(), 250);

      // 下一帧先同步一次 DOM 文本，尽量在首帧内完成，减少可见刷新；
      // 250ms 的批量仍保留，用于覆盖插件随后动态改写的 label。
      if (!this._nodeBatchRaf) {
        this._nodeBatchRaf = requestAnimationFrame(() => {
          this._nodeBatchRaf = null;
          const nodes = Array.from(this._nodeBatch || []);
          if (!nodes.length) return;
          try {
            if (isTranslationEnabled()) {
              // 插件可能在自身 onNodeCreated 里追加控件（如 rgthree 随机种按钮），
              // 下一帧先写 label 再同步 DOM，避免等到 250ms 批量才显示中文
              for (const node of nodes) this.translateNodeWidgetLabels(node);
              this.syncNodeDomLabels(nodes);
            } else this.restoreNodeDomToEnglish(nodes);
          } catch (e) { /* 忽略 */ }
        });
      }
    } catch (e) { /* 忽略 */ }
  }

  static flushNodeBatch() {
    this._nodeBatchTimer = null;
    const nodes = Array.from(this._nodeBatch || []);
    this._nodeBatch?.clear();
    if (!nodes.length) return;
    try {
      // nodeCreated/loadedGraphNode 已同步应用过翻译，批量只补轻量 widget 检查，
      // 避免整批节点再做一次 inputs/outputs 全量计算
      for (const node of nodes) this.translateNodeWidgetLabels(node);
      if (isTranslationEnabled()) this.syncNodeDomLabels(nodes);
      else this.restoreNodeDomToEnglish(nodes);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 安装已注册适配器的一次性原型钩子（例如控制器刷新包装）。
   * 核心不包含任何具体插件名；适配器内部保证幂等。
   */
  static patchLabelAdapterPrototypes() {
    try {
      patchAdapters(this.getLabelAdapterContext());
    } catch (e) { /* 忽略，不影响第三方插件自身逻辑 */ }
  }

  /**
   * 关闭翻译后，子图往往是之后才打开的：内部节点 DOM 新插入时补做一次英文恢复。
   * 只处理新增的节点 DOM；新增内容本身没有中文时直接跳过，避免无谓写入。
   * 观察器保持到重新开启翻译为止。
   */
  static watchDisabledNodeDom() {
    try {
      if (this._disabledDomObserver) return;
      const pendingRoots = new Set();
      const observer = new MutationObserver((mutations) => {
        if (isTranslationEnabled()) {
          this.stopDisabledNodeDomWatch();
          return;
        }
        for (const m of mutations) {
          for (const n of m.addedNodes || []) {
            if (n.nodeType !== 1) continue;
            if (n.matches?.("[data-node-id]")) pendingRoots.add(n);
            n.querySelectorAll?.("[data-node-id]").forEach((el) => pendingRoots.add(el));
          }
        }
        if (!pendingRoots.size) return;

        clearTimeout(this._disabledDomTimer);
        this._disabledDomTimer = setTimeout(() => {
          const roots = Array.from(pendingRoots);
          pendingRoots.clear();
          if (isTranslationEnabled()) return;
          try {
            // 新增 DOM 已经是英文时不做任何写入，切工作流/进出子图不会有可见刷新
            if (!roots.some((el) => TUtils.containsCjk(el.textContent || ""))) return;

            const app = window.comfyAPI?.app?.app || window.app;
            const allNodes = this.collectAllNodes(app?.graph);
            const ids = new Set(roots.map((el) => String(el.dataset.nodeId || "")));
            const affected = allNodes.filter((node) => ids.has(String(node.id)));
            const targets = affected.length ? affected : allNodes;
            for (const node of targets) this.applyNodeTranslation(node);
            this.restoreNodeDomToEnglish(targets);
          } catch (e) { /* 忽略 */ }
        }, 120);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      this._disabledDomObserver = observer;
    } catch (e) { /* 忽略 */ }
  }

  static stopDisabledNodeDomWatch() {
    try {
      this._disabledDomObserver?.disconnect?.();
    } catch (e) { /* 忽略 */ }
    this._disabledDomObserver = null;
    clearTimeout(this._disabledDomTimer);
    this._disabledDomTimer = null;
  }

  /** 关闭翻译时快速判断节点是否残留译文/翻译标记 */
  static nodeHasTranslationResidue(node) {
    try {
      if (!node) return false;
      if (node._uiiaiii_title !== undefined || node._original_title !== undefined) return true;
      if (typeof node.title === "string"
          && (this.containsCjk(node.title) || isAlreadyTranslatedText(node.title))) return true;

      for (const key of ["inputs", "outputs", "widgets"]) {
        const list = node[key];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (!item) continue;
          if (item._uiiaiii_applied !== undefined) return true;
          if (typeof item.label === "string"
              && (this.containsCjk(item.label) || isAlreadyTranslatedText(item.label))) return true;
          if (typeof item.localized_name === "string" && isAlreadyTranslatedText(item.localized_name)) return true;
        }
      }
    } catch (e) { /* 忽略 */ }
    return false;
  }

  static applyNodeTranslation(node) {
    try {
      if (!node || !node.constructor) return;

      let keys = ["inputs", "outputs", "widgets"];
      let nodesT = this.T.Nodes;
      let class_type = node.constructor.comfyClass ? node.constructor.comfyClass : node.constructor.type;
      
      if (!class_type) return;

      // 子图容器：端口/控件名由子图输入定义决定，禁止套用字典翻译，
      // 同时纠正历史版本写入容器的译文（如把"步数"改成"步进"）
      if (this.isSubgraphNode(node)) {
        this.syncSubgraphHostLabels(node);
        return;
      }

      // 开关/字典未变化时跳过完整翻译（退出/再次进入子图不重复处理同一节点）
      const applyState = `${isTranslationEnabled() ? 1 : 0}:${TUtils._dictVersion || 0}`;
      if (node._uiiaiii_apply_state === applyState) {
        // 叠加层节点：显示由 getter 按开关返回缓存译文，宿主回写只更新 base，无需指纹修复。
        if (displayOverlay.isManaged(node)) return;
        // 未安装叠加的节点（子图容器 / 极少数非响应式对象）保留旧指纹修复路径。
        if (this.nodeTranslationNeedsRepair(node)) {
          delete node._uiiaiii_apply_state;
        } else {
          this.syncNodeTitleTranslation(node);
          return;
        }
      }

      // 关闭翻译且没有任何中文残留时，无需逐字段恢复。
      // 叠加层管理的节点：底层 base 永远是原文，没有“残留”需要清理，直接返回。
      if (!isTranslationEnabled() && !displayOverlay.isManaged(node) && !this.nodeHasTranslationResidue(node)) {
        node._uiiaiii_apply_state = applyState;
        return;
      }

      // 原型标题可能已按搜索需要改成中文；实例标题恢复英文，显示层用 _uiiaiii_title
      this.normalizeNodeInstanceTitle(node);

      // Agnes / Qwen 图像节点：参考图插槽逐级展开（AgnesVideo 还含参考音频）
      if (["AgnesVideo", "AgnesImage", "QwenImageEdit", "QwenImage21", "MiniMaxH3Image"].includes(class_type)) {
        this.setupGrowableInputs(node);
      }

      if (!isTranslationEnabled()) {
        // 叠加层节点：只清译文缓存并通知重渲染，底层 base 从未被改写，无需还原。
        if (displayOverlay.isManaged(node)) {
          this.restoreNodeDisplay(node);
          node._uiiaiii_apply_state = applyState;
          return;
        }
        for (let key of keys) {
          // 子蓝图内部节点的 inputs/outputs 可能来自原型/投影，不能用 own property 限制
          if (!Array.isArray(node[key])) continue;
          node[key].forEach((item) => {
            if (!item) return;
            // 统一恢复原文；用户手动改名的项保留当前 label
            if (this.restoreItemLabel(item)) return;
            // 清理工作流中残留的翻译显示名
            if (typeof item.localized_name === "string" && isAlreadyTranslatedText(item.localized_name)) {
              delete item.localized_name;
            }
            // 无原文记录、但 label 是已知译文（旧工作流残留）→ 回退为英文原名
            if (typeof item.label === "string" && item.label !== item.name && isAlreadyTranslatedText(item.label)) {
              item.label = item.name;
            }
          });
        }

        // 标题还原：优先恢复首帧写入前的原始英文标题
        this.restoreNodeTitleDisplay(node);
        // 若工作流里残留的是旧译文标题，一并回退为英文原名
        if (!node._translation_custom_title && node.title && isAlreadyTranslatedText(node.title)) {
          node.title = node._original_title
            || node.constructor._uiiaiii_orig_title
            || node.constructor.comfyClass
            || node.constructor.type;
        }
        delete node._original_title;
        node._uiiaiii_apply_state = applyState;
        return;
      }
      
      // 即使该节点类型没有 Nodes 字典条目也继续：前端动态创建的控件文案可能只在 Menu 字典中
      var t = (nodesT && nodesT[class_type]) || {};
      // 宿主官方 nodeDefs（内置语言包 + 运行时注入）：优先于本插件词典的通用兜底来源。
      // 这样后端新节点、官方自带中文的节点无需逐个补词典即可自动翻译。
      const hostDef = this.getHostNodeDef(class_type);

      // 把在场节点类的字段名→译文合并进 Menu。
      // Nodes 2.0 在英文界面下不会加载官方 nodeDefs，控件名/端口名只能靠
      // DOM 翻译器查 Menu；不合并时 bit_depth/codec 等会一直显示英文。
      // outputs 的数字索引仅供节点输出槽专用查询，不能进入全局 Menu 污染普通 DOM 文本。
      if (t && this.T && this.T.Menu) {
        for (const section of ["inputs", "widgets", "options"]) {
          const kv = t[section];
          if (!kv || typeof kv !== "object") continue;
          for (const [fieldKey, fieldValue] of Object.entries(kv)) {
            if (typeof fieldKey !== "string" || typeof fieldValue !== "string") continue;
            if (!fieldKey || !fieldValue || fieldKey === fieldValue) continue;
            if (fieldKey.length > 64 || fieldValue.length > 60) continue;
            if (fieldKey.includes(" ") && fieldKey.length > 40) continue;
            if (this.T.Menu[fieldKey] === undefined) {
              this.T.Menu[fieldKey] = fieldValue;
            }
          }
        }
      }

      for (let key of keys) {
        // 子蓝图内部节点的 inputs/outputs 可能来自原型/投影，不能用 own property 限制
        if (!Array.isArray(node[key])) continue;
        
        const dict = t[key] || {};
        node[key].forEach((item, itemIndex) => {
          if (!item || !item.name) return;
          // 下拉控件创建时即安装选项显示映射（弹层打开时直接显示译文）
          if (key === "widgets") TUtils.ensureComboOptionLabel(item);
          // 官方语言包/历史脏字典可能把 tooltip 整句写成控件名：撤销异常 label，
          // 否则 Nodes 2.0 会按文字宽度把节点撑得极长
          if (key === "widgets" && typeof item.label === "string"
              && this.isOversizedFieldLabel(item.name, item.label)) {
            delete item.label;
          }
          let translation = dict[item.name];
          // 宿主 nodeDefs 兜底：节点词典没有收录的字段/输出槽，用官方语言包里的译文。
          if (!translation && hostDef) {
            if (key === "outputs") {
              const out = hostDef.outputs && hostDef.outputs[String(itemIndex)];
              if (out && typeof out.name === "string" && out.name && out.name !== item.name) {
                translation = out.name;
              }
            } else {
              const field = hostDef.inputs && hostDef.inputs[item.name];
              if (field && typeof field.name === "string" && field.name && field.name !== item.name) {
                translation = field.name;
              }
            }
          }
          // 新版前端的 inputs 同时包含“由控件转换而来的输入”，其名字与 widgets 字典对应；
          // 例如 ManualSigmas 的输入 sigmas 译文只收录在 widgets 段，这里按控件名再查一次。
          if (!translation && key === "inputs" && t.widgets && typeof t.widgets[item.name] === "string") {
            translation = t.widgets[item.name];
          }
          // 端口/控件都额外查 Menu 兜底：子图内部节点或第三方节点
          // 可能只在 Menu 里有通用字段译文（如 video → 视频）
          if (!translation) {
            const menuT = this.T.Menu || {};
            // 全局 Menu 里可能存在与字段名同名、但语义无关的条目（如 sigmas → Sigmas，
            // 来自下拉选项），不能把它当作节点字段译文；字段名只认节点词典。
            const fallback = menuT[item.name];
            if (typeof fallback === "string" && fallback && fallback !== item.name
                && !this.containsCjk(fallback) && fallback.toLowerCase() === String(item.name).toLowerCase()) {
              // 原样回写/仅大小写不同的值不是译文。
            } else if (typeof fallback === "string" && fallback && fallback !== item.name) {
              translation = fallback;
            }
            if (!translation && item.label && menuT[item.label]) {
              translation = menuT[item.label];
            }
            // 动态子字段（如 format.codec）按最后一段再查一次
            if (!translation && typeof item.name === "string" && item.name.includes(".")) {
              const tail = item.name.split(".").pop();
              translation = dict[tail] || menuT[tail] || null;
            }
          }
          if (translation && this.isOversizedFieldLabel(item.name, translation)) {
            translation = null;
          }
          if (translation) {
            if (key === "widgets") {
              // 首选叠加层：widget.label getter 按开关返回译文/原文，宿主写英文只改 base。
              if (this.overlaySetWidgetLabel(item, translation)) return;
              // 回退（无法安装 accessor 的普通对象）：直接写 label，保存时由 patchSerialization 还原。
              const hasNativeTranslation = item.label && isAlreadyTranslatedText(item.label) && item._uiiaiii_orig_label === undefined;
              if (!hasNativeTranslation) {
                this.safeApplyTranslation(item, translation);
              } else if (item._uiiaiii_applied !== translation) {
                // 官方 i18n 先写入了译文（没有本插件账本）：补记原文为 name，便于关闭翻译还原。
                this.recordItemLabelOrigin(item, item.name);
                item._uiiaiii_applied = translation;
              }
            } else {
              // 首选叠加层：slot.label/localized_name 双字段 getter 按开关返回译文/原文。
              if (!this.overlaySetSlotLabel(item, translation)) {
                // 回退：直接写 label，原文记录在账本，保存时临时还原。
                this.applySlotTranslation(item, translation);
              }
            }
          }
        });
      }
      
      // 标题：节点级字典优先，其次用 Menu 里按类名/原型标题兜底
      const protoTitle = node.constructor?._uiiaiii_orig_title || node.constructor?.title;
      // 修正刷新/加载早期被误判为用户自定义的标题：当前标题若是原型英文或已知译文，应继续翻译
      if (node._translation_custom_title
          && (isAlreadyTranslatedText(node.title)
              || (t?.title && node.title === t.title)
              || (protoTitle && node.title === protoTitle)
              || (node.constructor?._uiiaiii_orig_title
                  && node.title === node.constructor._uiiaiii_orig_title))) {
        // 标题等于原型英文说明用户没有改名，之前是字典未就绪时误判的自定义标题
        delete node._translation_custom_title;
      }
      const titleT = (t.hasOwnProperty("title") ? t["title"] : null)
        || (hostDef && typeof hostDef.display_name === "string" && hostDef.display_name && hostDef.display_name !== class_type ? hostDef.display_name : null)
        || this.T.Menu?.[class_type]
        || (protoTitle ? this.T.Menu?.[protoTitle] : null);
      if (titleT) {
        // 首帧就写入真实 title，避免节点渲染后再改一次造成可见刷新；
        // 原始标题记录在 _uiiaiii_orig_title_instance，保存时由序列化补丁恢复。
        if (!node._translation_custom_title && !this.isCustomNodeTitle(node)) {
          this.applyNodeTitleDisplay(node, titleT);
        } else {
          if (!displayOverlay.isManaged(node)) {
            delete node._uiiaiii_title;
            if (node._translation_custom_title) delete node._uiiaiii_orig_title_instance;
          }
        }
      } else {
        if (!displayOverlay.isManaged(node)) delete node._uiiaiii_title;
      }
      
      // 输入钩子只包装一次：重复 apply 时不再层层嵌套闭包
      if (!node._uiiaiii_input_hooks_patched) {
        node._uiiaiii_input_hooks_patched = true;
        const baseAddInput = node.addInput;
        node.addInput = function (name, type, extra_info) {
          var oldInputs = [];
          if (this.inputs && Array.isArray(this.inputs)) {
            this.inputs.forEach((i) => oldInputs.push(i.name));
          }
          var res = baseAddInput.apply(this, arguments);
          if (this.inputs && Array.isArray(this.inputs)) {
            const widgetsT = TUtils.T.Nodes?.[this.comfyClass || this.type]?.widgets;
            this.inputs.forEach((i) => {
              if (oldInputs.includes(i.name)) return;
              if (widgetsT && i.widget?.name in widgetsT) {
                const slotT = widgetsT[i.widget?.name];
                if (!slotT || slotT === i.name || TUtils.isOversizedFieldLabel(i.name, slotT)) return;
                // 首选叠加层：新端口立即接管，base 保持原文；装不上 accessor 才回退旧直接写入。
                if (!TUtils.overlaySetSlotLabel(i, slotT)) {
                  TUtils.applySlotTranslation(i, slotT);
                }
              }
            });
          }
          return res;
        };

        const baseOnInputAdded = node.onInputAdded;
        node.onInputAdded = function (slot) {
          let res;
          if (baseOnInputAdded) {
            res = baseOnInputAdded.apply(this, arguments);
          }
          const widgetsT = TUtils.T.Nodes?.[this.comfyClass || this.type]?.widgets;
          if (widgetsT && slot.name in widgetsT) {
            const slotT = widgetsT[slot.name];
            if (slotT && slotT !== slot.name && !TUtils.isOversizedFieldLabel(slot.name, slotT)
                && TUtils.needsTranslation(slot)) {
              // 首选叠加层：新端口立即接管，base 保持原文；装不上 accessor 才回退旧直接写入。
              if (!TUtils.overlaySetSlotLabel(slot, slotT)) {
                TUtils.applySlotTranslation(slot, slotT);
              }
            }
          }
          return res;
        };
      }

      // 拦截动态生成的小部件 (addWidget)，确保第三方插件动态添加的控件也能被翻译
      let addWidget = node.addWidget;
      if (addWidget && !node._addWidget_translated) {
        node.addWidget = function (type, name, value, callback, options) {
          // 先让底层创建控件
          let res = addWidget.apply(this, arguments);
          // 动态创建的控件：若为下拉，立即安装选项显示映射
          if (res) TUtils.ensureComboOptionLabel(res);
          // 控件创建完毕后立刻检查翻译
          if (isTranslationEnabled() && res && res.name) {
            let class_type = this.constructor.comfyClass || this.constructor.type;
              let dict = TUtils.T.Nodes[class_type];
              if (dict && dict["widgets"] && res.name in dict["widgets"]) {
                const widgetT = dict["widgets"][res.name];
                if (widgetT && !TUtils.isOversizedFieldLabel(res.name, widgetT)
                    && (TUtils.needsTranslation(res)
                        || (res._uiiaiii_applied !== undefined && res._uiiaiii_applied !== widgetT))) {
                  // 首选叠加层：新控件立即接管，base 保持原文；装不上 accessor 才回退旧直接写入。
                  if (!TUtils.overlaySetWidgetLabel(res, widgetT)) {
                    TUtils.safeApplyTranslation(res, widgetT);
                  }
                }
              }
          }
          return res;
        };
        node._addWidget_translated = true; // 防止重复拦截
      }

      node._uiiaiii_apply_state = applyState;
    } catch (e) {
      error(`为节点 ${node?.title || '未知'} 应用翻译失败:`, e);
    }
  }

  static applyNodeDescTranslation(nodeType, nodeData) {
    try {
      const className = nodeType?.comfyClass || nodeType?.type;
      if (!TUtils._nodeDefOrigDescriptions) TUtils._nodeDefOrigDescriptions = new Map();
      if (!TUtils._nodeDefAppliedDescriptions) TUtils._nodeDefAppliedDescriptions = new Set();
      // 只记录后端英文原文；nodeData 可能被旧版本写成中文，这种值不能作为恢复源。
      // 绝不能改写 nodeData.description：前端随后会用同一份定义构造
      // ComfyNodeDefImpl，description 会被固化成只读 getter 的数据源。
      if (className && !TUtils._nodeDefOrigDescriptions.has(className)
          && typeof nodeData?.description === "string"
          && !TUtils.containsCjk(nodeData.description)) {
        TUtils._nodeDefOrigDescriptions.set(className, nodeData.description);
      }

      if (!isTranslationEnabled()) {
        if (className && TUtils._nodeDefAppliedDescriptions.has(className)) {
          const orig = TUtils._nodeDefOrigDescriptions.get(className);
          if (nodeType) {
            if (orig === undefined) delete nodeType.description;
            else nodeType.description = orig;
          }
          TUtils._nodeDefAppliedDescriptions.delete(className);
        }
        return;
      }
      
      let nodesT = this.T.Nodes;
      var t = nodesT[nodeType.comfyClass];
      if (t?.["description"]) {
        // 只改 LiteGraph 节点原型的描述（经典画布帮助/提示），
        // 显示层的中文由 store 实例上的 defineProperty 负责。
        if (nodeType) nodeType.description = t["description"];
        if (className) TUtils._nodeDefAppliedDescriptions.add(className);
      }

      if (t) {
        var nodeInputT = t["inputs"] || {};
        var nodeWidgetT = t["widgets"] || {};
        // 递归应用 tooltip 翻译（含 DynamicCombo 内嵌参数）
        var translateTooltip = function (nodeInputSection) {
          if (!nodeInputSection || typeof nodeInputSection !== 'object') return;
          for (let socketname in nodeInputSection) {
            let inp = nodeInputSection[socketname];
            if (!inp || !Array.isArray(inp) || inp.length < 2) continue;
            var opts = inp[1];
            if (opts && typeof opts === 'object') {
              if (opts.tooltip) {
                var tooltip = opts.tooltip;
                var tooltipT = nodeInputT[tooltip] || nodeWidgetT[tooltip] || tooltip;
                opts.tooltip = tooltipT;
              }
              // DynamicCombo：递归 options[].inputs.{required,optional}
              if (Array.isArray(opts.options)) {
                for (const option of opts.options) {
                  if (!option || typeof option !== 'object') continue;
                  const optionInputs = option.inputs;
                  if (!optionInputs || typeof optionInputs !== 'object') continue;
                  translateTooltip(optionInputs.required);
                  translateTooltip(optionInputs.optional);
                }
              }
            }
          }
        };
        for (let itype in nodeData.input) {
          translateTooltip(nodeData.input[itype]);
        }
        
        var nodeOutputT = t["outputs"] || {};
        for (var i = 0; i < (nodeData.output_tooltips || []).length; i++) {
          var tooltip = nodeData.output_tooltips[i];
          var tooltipT = nodeOutputT[tooltip] || tooltip;
          nodeData.output_tooltips[i] = tooltipT;
        }
      }
    } catch (e) {
      error(`为节点 ${nodeType?.comfyClass || '未知'} 应用描述翻译失败:`, e);
    }
  }

  static installMenuTranslation(app) {
    try {
      if (!isTranslationEnabled()) return;
      applyMenuTranslation(TUtils.T);
      
      const dragHandle = app.ui.menuContainer.querySelector(".drag-handle");
      if (dragHandle && dragHandle.childNodes[1]) {
        // 该观察器独立于 MenuTranslate 的观察器集合，需单独保存以便关闭时断开
        TUtils._dragObserver?.disconnect?.();
        TUtils._dragObserver = observeFactory(dragHandle.childNodes[1], (mutationsList, observer) => {
          for (let mutation of mutationsList) {
            for (let node of mutation.addedNodes) {
              var match = node.data?.match(/(Queue size:) (\w+)/);
              if (match?.length == 3) {
                const t = TUtils.T.Menu[match[1]] ? TUtils.T.Menu[match[1]] : match[1];
                node.data = t + " " + match[2];
              }
            }
          }
        });
      }
    } catch (e) {
      error("应用菜单翻译失败:", e);
    }
  }

  static applyContextMenuTranslation(app) {
    try {
      if (!isTranslationEnabled()) return;
      
      var f = LGraphCanvas.prototype.getCanvasMenuOptions;
      LGraphCanvas.prototype.getCanvasMenuOptions = function () {
        var res = f.apply(this, arguments);
        let menuT = TUtils.T.Menu;
        for (let item of res) {
          if (item == null || !item.hasOwnProperty("content")) continue;
          if (item.content in menuT) {
            if (!item._originalContent) item._originalContent = item.content;
            item.content = menuT[item.content];
          }
        }
        return res;
      };
      
      // 节点右键菜单：同步翻译 Menu 字典中的词条
      // （官方只处理 contextMenu.* i18n 键，插件自定义词条在这里补，
      //  避免菜单展开后再做 DOM 文本替换）
      const getNodeMenuOptions = LGraphCanvas.prototype.getNodeMenuOptions;
      if (typeof getNodeMenuOptions === "function") {
        LGraphCanvas.prototype.getNodeMenuOptions = function () {
          const res = getNodeMenuOptions.apply(this, arguments);
          const menuT = TUtils.T.Menu;
          for (let item of res) {
            if (item == null || !item.hasOwnProperty("content")) continue;
            if (item.content in menuT) {
              if (!item._originalContent) item._originalContent = item.content;
              item.content = menuT[item.content];
            }
          }
          return res;
        };
      }
      
      const f2 = LiteGraph.ContextMenu;
      LiteGraph.ContextMenu = function (values, options) {
        if (options?.hasOwnProperty("title") && options.title in TUtils.T.Nodes) {
          options.title = TUtils.T.Nodes[options.title]["title"] || options.title;
        }
        
        var t = TUtils.T.Menu;
        var tN = TUtils.T.Nodes;
        var reInput = /Convert (.*) to input/;
        var reWidget = /Convert (.*) to widget/;
        var cvt = t["Convert "] || "Convert ";
        var tinp = t[" to input"] || " to input";
        var twgt = t[" to widget"] || " to widget";
        
        for (let value of values) {
          if (value == null || !value.hasOwnProperty("content")) continue;
          
          // 保存原始英文 content（优先保留最早的原始值，防止多次翻译覆盖）
          let originalContent = value._originalContent || value.content;
          let isTranslated = false;
          
          if (value.value in tN) {
            value.content = tN[value.value]["title"] || value.content;
            isTranslated = true;
          } else if (isOptionTranslationEnabled() && value.content in t) {
            value.content = t[value.content];
            isTranslated = true;
          } else {
            var extra_info = options.extra || options.parentMenu?.options?.extra;
            
            var matchInput = value.content?.match(reInput);
            if (matchInput) {
              var match = matchInput[1];
              extra_info?.inputs?.find((i) => {
                if (i.name != match) return false;
                match = i.label ? i.label : i.name;
              });
              extra_info?.widgets?.find((i) => {
                if (i.name != match) return false;
                match = i.label ? i.label : i.name;
              });
              value.content = cvt + match + tinp;
              isTranslated = true;
            } else {
              var matchWidget = value.content?.match(reWidget);
              if (matchWidget) {
                var match = matchWidget[1];
                extra_info?.inputs?.find((i) => {
                  if (i.name != match) return false;
                  match = i.label ? i.label : i.name;
                });
                extra_info?.widgets?.find((i) => {
                  if (i.name != match) return false;
                  match = i.label ? i.label : i.name;
                });
                value.content = cvt + match + twgt;
                isTranslated = true;
              }
            }
          }
          
          // 仅对实际翻译过的菜单项包装回调，执行前恢复英文、执行后恢复中文
          if (isTranslated) {
            value._originalContent = originalContent;
            
            if (typeof value.callback === "function") {
              const originalCallback = value.callback;
              value.callback = function(v, ...args) {
                const translatedContent = v.content;
                v.content = v._originalContent;
                const result = originalCallback.apply(this, [v, ...args]);
                v.content = translatedContent;
                return result;
              };
            }
          }
        }
        
        // 共享回调也需要拦截：执行前恢复英文、执行后恢复中文
        if (options && typeof options.callback === "function") {
          const originalOptCallback = options.callback;
          options.callback = function(v, ...args) {
            if (v && v._originalContent) {
              const translatedContent = v.content;
              v.content = v._originalContent;
              const result = originalOptCallback.apply(this, [v, ...args]);
              v.content = translatedContent;
              return result;
            }
            return originalOptCallback.apply(this, [v, ...args]);
          };
        }
        
        const ctx = f2.call(this, values, options);
        return ctx;
      };
      LiteGraph.ContextMenu.prototype = f2.prototype;
    } catch (e) {
      error("应用上下文菜单翻译失败:", e);
    }
  }

  static addRegisterNodeDefCB(app) {
    try {
      const f = app.registerNodeDef;
      app.registerNodeDef = async function (nodeId, nodeData) {
        var res = f.apply(this, arguments);
        res.then(() => {
          TUtils.applyNodeTypeTranslationEx(nodeId);
        });
        return res;
      };
    } catch (e) {
      error("添加节点定义注册回调失败:", e);
    }
  }

  static addNodeTitleMonitoring(app) {
    try {
      if (typeof LGraphNode === 'undefined') return;
      const originalSetTitle = LGraphNode.prototype.setTitle || function(title) { this.title = title; };
      LGraphNode.prototype.setTitle = function(title) {
        if (title && title !== this.constructor.title) { this._translation_custom_title = true; }
        return originalSetTitle.call(this, title);
      };
    } catch (e) {
      error("添加节点标题监听失败:", e);
    }
  }
}

const ext = {
  name: "ComfyUI.TranslationNode",
  
  async init(app) {
    try {
      // 暴露给设置面板/顶部按钮，用于实时切换语言与翻译开关
      window.__UiUtils = TUtils;
      window.__UiConfig = currentConfig;
      await initConfig();
      await registerSettings(app);

      TUtils.enhanceDrawNodeWidgets();
      TUtils.watchSubgraphGraphChange();
      await TUtils.syncTranslation();
    } catch (e) {
      error("扩展初始化失败:", e);
    }
  },
  
  async setup(app) {
    try {      
      // init 阶段 canvas 可能尚未就绪，这里再挂一次（内部幂等）
      TUtils.watchSubgraphGraphChange();
      TUtils.addNodeTitleMonitoring(app);

      // 保存工作流时临时剥离翻译字段，保证 JSON 干净
      TUtils.patchSerialization();

      // 节点标题按开关应用或还原（函数内部自行判断开关）
      TUtils.applyNodeTypeTranslation(app);
      // 已注册的可选适配器：安装一次性原型钩子（如控制器刷新后重算显示译文）
      TUtils.patchLabelAdapterPrototypes();

      // setup 阶段 Pinia 可能尚未就绪，延迟重建搜索索引，
      // 否则英文界面下 Fuse 索引仍是旧英文，中文查询命中不了
      setTimeout(() => TUtils.refreshNodeSearchIndex(), 300);
      setTimeout(() => TUtils.refreshNodeSearchIndex(), 1500);

      // 以下函数均按开关决定是否安装翻译钩子（关闭时内部提前返回，不做任何改写）
      TUtils.applyContextMenuTranslation(app);
      TUtils.installMenuTranslation(app);
      TUtils.installDynamicLabelTemplates();
      TUtils.addRegisterNodeDefCB(app);

      addPanelButtons(app);
      setupPluginManager();

      // 页面加载时翻译已关闭：继续监听之后打开的子图内部节点
      if (!isTranslationEnabled()) TUtils.watchDisabledNodeDom();
      // 开启状态：子图按钮的 i18n 文案也切换到目标语言，并监听新插入的按钮
      TUtils.applySubgraphButtonI18n(isTranslationEnabled());
      if (isTranslationEnabled()) TUtils.watchEnabledSubgraphButtons();

      // 进入/退出子图、切换工作流后补扫子图入口按钮：
      // 这些按钮是 Vue 后渲染的，DOM 观察器可能错过“隐藏→显示”的情况
      if (!TUtils._subgraphBtnClickBound) {
        TUtils._subgraphBtnClickBound = true;
        window.addEventListener("pointerup", () => {
          if (!isTranslationEnabled()) return;
          // 选中/取消选择会立即重渲染右侧面板：先同步补译一次（微任务合批，绘制前完成）
          translateAllDom(TUtils.T);
          clearTimeout(TUtils._subgraphBtnClickTimer);
          TUtils._subgraphBtnClickTimer = setTimeout(() => {
            TUtils.syncSubgraphButtons();
            TUtils.syncNodeActionButtons();
            TUtils.syncCurrentGraphTranslations();
            // 选中/取消选择会触发右侧面板重渲染，补译面板文本
            if (isTranslationEnabled()) translateAllDom(TUtils.T);
          }, 150);
          setTimeout(() => {
            TUtils.syncSubgraphButtons();
            TUtils.syncNodeActionButtons();
            TUtils.syncCurrentGraphTranslations();
            if (isTranslationEnabled()) translateAllDom(TUtils.T);
          }, 600);
        }, true);
      }

      // 右侧面板等界面骨架可能早于扩展 setup 渲染完成，
      // 延迟再全量补译两次，覆盖这类初始渲染
      if (isTranslationEnabled()) {
        setTimeout(() => { try { translateAllDom(TUtils.T); } catch (e) { /* 忽略 */ } }, 600);
        setTimeout(() => { try { translateAllDom(TUtils.T); } catch (e) { /* 忽略 */ } }, 1800);
        // vue-i18n composer 可能晚于 init 就绪，延迟再注入一次
        setTimeout(() => TUtils.injectI18nTranslations(true), 500);
        setTimeout(() => TUtils.injectI18nTranslations(true), 2000);
      }
    } catch (e) {
      error("扩展设置失败:", e);
    }
  },
  
  async beforeRegisterNodeDef(nodeType, nodeData, app) {
    try {
      TUtils.applyNodeDescTranslation(nodeType, nodeData);
    } catch (e) {
      error(`注册节点定义前处理失败 (${nodeType?.comfyClass || '未知'}):`, e);
    }
  },
  
  beforeRegisterVueAppNodeDefs(nodeDefs) {
    try {
      // 只保存原始定义，不在此阶段改写 display_name / description / category。
      // 前端会用这些 raw 定义构造 ComfyNodeDefImpl，display_name/description 会被
      // 固化为 backendDisplayName/backendDescription，而它们是只读 getter 的数据源，
      // 关闭翻译后无法恢复。显示层翻译统一在 store 就绪后应用。
      TUtils._vueNodeDefs = nodeDefs;
    } catch (e) {
      error("注册Vue应用节点定义前处理失败:", e);
    }
  },
  
  loadedGraphNode(node, app) {
    try {
      // 英文原文标题取原型层记录值（由 applyNodeTypeTranslationEx 保存）。
      // 未记录时不做自定义判断：避免把英文显示名误判为用户自定义标题而阻断翻译。
      const origTitle = node.constructor._uiiaiii_orig_title;
      const nodeT = TUtils.T.Nodes[node.constructor.comfyClass || node.constructor.type];
      const translatedTitle = nodeT?.title;

      // 叠加层节点：node.title 的 getter 已按开关返回译文/原文，底层 base 由宿主 configure()
      // 写入英文原文即可，无需清状态重译；只需刷新标题译文缓存（字典可能刚加载/切换语言）。
      if (displayOverlay.isManaged(node)) {
        // 宿主 configure() 已把工作流中的原文/宿主译文写回实例（slot.label/localized_name、
        // widget label 都可能被重置）：清除去重状态，让 applyNodeTranslation 重新完整应用，
        // 由叠加层恢复/刷新全部译文缓存与访问器。
        delete node._uiiaiii_apply_state;
        TUtils.applyNodeTranslation(node);
        TUtils.scheduleNodeBatch(node);
        return;
      }

      // 已知译文标题是历史残留，不能当成用户自定义标题；
      // 否则刷新工作流后关闭翻译也恢复不回来。
      // 字典尚未加载时无法判断，不能贸然标记为自定义标题。
      if (translatedValueSet.size > 0
          && origTitle !== undefined && node.title && node.title !== origTitle
          && node.title !== translatedTitle && !isAlreadyTranslatedText(node.title)) {
        node._translation_custom_title = true;
      }
      // configure() 已把序列化数据里的英文 title 写回实例，清掉 nodeCreated 阶段的去重状态，
      // 让 loadedGraphNode 重新完整应用一次译文（否则提前返回会让 Nodes 2.0 标题停留英文）。
      delete node._uiiaiii_apply_state;
      TUtils.applyNodeTranslation(node);
      // 合并到全局防抖批量：DOM 渲染完成后统一补一次翻译/恢复，
      // 避免每个节点各自安排定时器造成多次可见刷新
      TUtils.scheduleNodeBatch(node);
    } catch (e) {
      error(`加载图表节点处理失败 (${node?.title || '未知'}):`, e);
    }
  },
  
  nodeCreated(node, app) {
    try {
      TUtils.applyNodeTranslation(node);
      // 部分插件会在自身钩子里动态创建控件（addWidget）或改写控件 label，
      // 交给全局批量稍后统一补一次，避免每个节点单独定时刷新
      TUtils.scheduleNodeBatch(node);
    } catch (e) {
      error(`创建节点处理失败 (${node?.title || '未知'}):`, e);
    }
  },
};

if (app && typeof app.registerExtension === "function") {
  app.registerExtension(ext);
} else {
  console.error("[UIIIAIII Toolkit] 无法获取 ComfyUI app，界面翻译未注册");
}

// 内置可选适配器：只声明“如何识别/翻译该插件的显示层”，由核心按需调度。
// 新增第三方兼容时在 web/js/adapters/ 下增加模块并在此注册即可，核心 main.js 无需改动。
registerLabelAdapter(rgthreeLabelAdapter);

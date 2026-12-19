/**
 * rgthree-comfy 2.0.x 可选适配器（原生 toggle 行）。
 *
 * RG 2.0 的控制器行是原生 toggle widget：行名由 `Enable ${targetNode.title}` 动态生成，
 * RG 在 stabilize/refreshWidgets 时直接改写 `widget.name`（不是 `label`）。
 * 通用数据层 + 动态文案模板已能翻译 `Enable ${title}`；本适配器只保留 RG 专属的
 * 识别与刷新点：
 *
 * 1. 按控件形状（nodeKey/fastGroupKey + toggle/inputSlot）识别 RG 原生行；
 * 2. 包装 refreshWidgets / handleLinkedNodesStabilization，在 RG 重写 name 后重算译文；
 * 3. 行名变化时同步叠加层 base（关闭翻译显示 RG 当前原始行名，而不是旧名）。
 *
 * 只写 widget.label 的叠加缓存与统一账本，绝不改 name/value/nodeKey/targetNode/callback。
 * 所有 RG 相关代码集中在此文件；核心 main.js 不含任何 rgthree 名字或类型判断。
 */

/** RG 2.0 原生 toggle 行的形状识别：有稳定身份键 + 原生 toggle 的 name 是动态文案。 */
export function isRgthreeNativeRow(node, widget) {
  try {
    if (!widget || typeof widget !== "object") return false;
    const hasRowKey = (typeof widget.nodeKey === "string" && widget.nodeKey)
      || (typeof widget.fastGroupKey === "string" && widget.fastGroupKey);
    if (!hasRowKey) return false;
    // 不依赖节点类型名：任何插件只要用 nodeKey/fastGroupKey 作为稳定身份键，
    // 且该控件是原生 toggle / 带 inputSlot，就按同一套显示层规则处理。
    return widget.type === "toggle" || widget.type === "boolean" || !!widget.inputSlot;
  } catch (e) {
    return false;
  }
}

/** 把 RG 动态行名 `Enable ${title}` 翻译成 `启用 ${中文标题}`（通用模板已覆盖）。 */
export function translateRgthreeRowLabel(raw, widget, ctx) {
  try {
    if (!ctx?.isEnabled?.()) return null;
    const T = ctx.TUtils;
    if (!T || typeof T.translateDynamicLabelTemplate !== "function") return null;
    const translated = T.translateDynamicLabelTemplate(raw, widget);
    if (translated) return translated;
    // 回退：若模板表尚未安装（字典未就绪），至少按内置中文前缀翻译 Enable 行。
    if (typeof raw === "string") {
      const m = /^Enable\s+(.+)$/.exec(raw.trim());
      if (m) return `启用 ${m[1].trim()}`;
    }
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * 同步 RG 原生 toggle 行的显示译文。
 * 只写 widget.label 的叠加缓存与统一账本；不触碰 RG 的 name、value、nodeKey/fastGroupKey、
 * targetNode、callback 或任何 slot 字段。
 */
export function syncRgthreeRowLabels(node, ctx) {
  try {
    const widgets = node?.widgets;
    if (!Array.isArray(widgets)) return;
    const T = ctx?.TUtils;
    if (!T) return;
    if (!ctx.isEnabled?.()) {
      // 关闭翻译：叠加层 getter 已返回 base（RG 当前原始行名）；未安装叠加的行走旧还原。
      for (const w of widgets) {
        if (!isRgthreeNativeRow(node, w)) continue;
        if (w._uiiaiii_applied === undefined) continue;
        ctx.restoreItemLabel(w);
      }
      return;
    }
    for (const w of widgets) {
      if (!isRgthreeNativeRow(node, w)) continue;
      const raw = w.name;
      if (typeof raw !== "string" || !raw) continue;
      // RG 会在运行时改写 widget.name（如目标标题变化后行名随之变化）：把叠加层 base
      // 同步为 RG 当前原始行名，关闭翻译时才能显示 RG 的真实当前显示而不是旧名。
      if (typeof T.overlaySyncAdapterBase === "function") T.overlaySyncAdapterBase(w, raw);
      const translated = translateRgthreeRowLabel(raw, w, ctx);
      if (!translated) continue;
      // 首选叠加层：widget.label 的 getter 按开关返回译文/原文；RG 用 name 重写 label 只更新 base，
      // 不会把显示还原成英文。TUtils.overlaySetWidgetLabel 同时写入统一账本。
      if (typeof T.overlaySetWidgetLabel === "function" && T.overlaySetWidgetLabel(w, translated)) continue;
      const current = typeof w.label === "string" ? w.label : "";
      const applied = w._uiiaiii_applied;
      // 用户手动改过显示名（非英文回退、非已知译文）时尊重用户输入，不覆盖；
      // RG 自己把 label 重置回 raw name 或官方英文译名时则补回中文。
      if (current && applied !== undefined && current !== applied && current !== raw
          && !ctx.isAlreadyTranslatedText?.(current) && ctx.containsCjk?.(current)) continue;
      // 首次翻译前记录 RG 原始显示；原生 widget 的 label 读取会回退到 name，记 null 即可还原到 name。
      if (w._uiiaiii_orig_label === undefined) {
        ctx.recordItemLabelOrigin(w, (typeof w.label === "string" && w.label && w.label !== raw) ? w.label : null);
      }
      w._uiiaiii_applied = translated;
      if (w.label !== translated) w.label = translated;
    }
  } catch (e) { /* 不影响 RG 自身逻辑 */ }
}

/** RG 控制器刷新/稳定阶段会动态改写行控件的 name，包装后重算显示译文。 */
export function patchRgthreeControllerRefresh(ctx) {
  try {
    if (typeof LGraphNode === "undefined") return;
    const registry = globalThis.LiteGraph?.registered_node_types || {};
    const types = [
      "Fast Muter (rgthree)",
      "Fast Bypasser (rgthree)",
      "Fast Groups Muter (rgthree)",
      "Fast Groups Bypasser (rgthree)",
    ];
    for (const type of types) {
      const NodeType = registry[type];
      if (!NodeType || !NodeType.prototype || NodeType.prototype._uiiaiii_rg_refresh_patched) continue;
      NodeType.prototype._uiiaiii_rg_refresh_patched = true;
      for (const methodName of ["refreshWidgets", "handleLinkedNodesStabilization"]) {
        const original = NodeType.prototype[methodName];
        if (typeof original !== "function") continue;
          NodeType.prototype[methodName] = function () {
            const result = original.apply(this, arguments);
            try { syncRgthreeRowLabels(this, ctx); } catch (e) { /* 忽略 */ }
            return result;
          };
      }
    }
  } catch (e) { /* 不影响 RG 自身逻辑 */ }
}

/**
 * 适配器对象：由 main.js 通过 registerLabelAdapter 注册。
 * detect 使用控件形状（nodeKey/fastGroupKey）而非节点类型名，所以同形状的
 * 其它控制器插件也能受益。
 */
export const rgthreeLabelAdapter = {
  id: "rgthree",

  /** 节点是否含 RG 原生 toggle 行。 */
  detect(node, widget) {
    if (!node) return false;
    if (widget !== undefined) return isRgthreeNativeRow(node, widget);
    const widgets = node.widgets;
    if (!Array.isArray(widgets)) return false;
    return widgets.some((w) => isRgthreeNativeRow(node, w));
  },

  /** 原生 toggle 行的通用模板翻译（由核心统一写入叠加层/账本）。 */
  translateWidget(node, widget, ctx) {
    if (!isRgthreeNativeRow(node, widget)) return null;
    return translateRgthreeRowLabel(widget.name, widget, ctx);
  },

  syncNode(node, ctx) {
    syncRgthreeRowLabels(node, ctx);
  },

  restoreNode(node, ctx) {
    syncRgthreeRowLabels(node, ctx);
  },

  patchPrototypes(ctx) {
    patchRgthreeControllerRefresh(ctx);
  },
};

export default rgthreeLabelAdapter;

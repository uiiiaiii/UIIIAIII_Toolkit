/**
 * 可选标签适配器注册表（第三方插件兼容层）。
 *
 * 设计目标：
 * - 核心翻译流程只依赖这里的统一接口，不认识任何具体插件名；
 * - 大多数 ComfyUI 节点走宿主官方 nodeDefs + 通用数据层 + 通用动态文案模板，
 *   不需要适配器；
 * - 只有绕过 ComfyUI 数据模型（例如自己创建 DOM widget、自己重写 label、自己刷新
 *   原生控件）的插件，才在 web/js/adapters/ 下放一个数据描述或小模块。
 *
 * 适配器接口（对象或类实例均可）：
 *   id: string                      唯一标识
 *   detect(node, widget?) => bool   必需；按控件形状识别该插件管理的控件
 *   translateWidget(node, widget, ctx) => string|null
 *                                   可选；返回显示层译文（不写字段）
 *   syncNode(node, ctx) => void     可选；开启时同步/刷新显示层译文缓存
 *   restoreNode(node, ctx) => void  可选；关闭翻译时清理显示层状态
 *   patchPrototypes(ctx) => void    可选；安装一次性的原型钩子（内部需幂等）
 *
 * ctx 由 main.js 提供：
 *   isEnabled() / TUtils / isAlreadyTranslatedText / containsCjk
 *   recordItemLabelOrigin / restoreItemLabel
 *
 * 适配器返回的译文只允许写入显示层字段（如 widget.label），绝不能改
 * widget.name / value / 插件内部匹配键（如 nodeKey、fastGroupKey）。
 */

const adapters = [];
const patched = new Set();

/**
 * 注册一个适配器。id 重复时忽略后者，返回先注册的实例。
 * @param {object} adapter
 */
export function registerLabelAdapter(adapter) {
  if (!adapter || typeof adapter !== "object" || !adapter.id) return null;
  const existing = adapters.find((a) => a.id === adapter.id);
  if (existing) return existing;
  adapters.push(adapter);
  return adapter;
}

/** 当前已注册的适配器 id 列表。 */
export function listLabelAdapters() {
  return adapters.map((a) => a.id);
}

/**
 * 查找声明支持该节点/控件的适配器。
 * 按适配器自己的 detect（控件形状识别）匹配；不按节点类型名猜测。
 */
export function findLabelAdapters(node, widget) {
  const result = [];
  for (const adapter of adapters) {
    try {
      if (typeof adapter.detect === "function") {
        if (adapter.detect(node, widget)) result.push(adapter);
      }
    } catch (e) { /* 单个适配器异常不影响其它适配器 */ }
  }
  return result;
}

/**
 * 遍历节点所有控件：先调用可选的 translateWidget 得到显示译文，
 * 再交给 onResult 写入（由核心统一走账本，适配器不直接改字段）。
 * @returns {Array<{adapter: object, widget: object, translated: string}>}
 */
export function collectWidgetTranslations(node, ctx) {
  const applied = [];
  if (!node || !Array.isArray(node.widgets)) return applied;
  for (const widget of node.widgets) {
    if (!widget) continue;
    for (const adapter of findLabelAdapters(node, widget)) {
      if (typeof adapter.translateWidget !== "function") continue;
      try {
        const translated = adapter.translateWidget(node, widget, ctx);
        if (typeof translated === "string" && translated) {
          applied.push({ adapter, widget, translated });
        }
      } catch (e) { /* 忽略单个控件的适配失败 */ }
    }
  }
  return applied;
}

/** 调用所有已匹配适配器的 syncNode（开启翻译时）。 */
export function syncAdaptersForNode(node, ctx) {
  for (const adapter of findLabelAdapters(node)) {
    if (typeof adapter.syncNode !== "function") continue;
    try { adapter.syncNode(node, ctx); } catch (e) { /* 忽略 */ }
  }
}

/** 调用所有已匹配适配器的 restoreNode（关闭翻译时）。 */
export function restoreAdaptersForNode(node, ctx) {
  for (const adapter of findLabelAdapters(node)) {
    if (typeof adapter.restoreNode !== "function") continue;
    try { adapter.restoreNode(node, ctx); } catch (e) { /* 忽略 */ }
  }
}

/**
 * 安装适配器的一次性原型钩子。由核心在 setup/开启翻译时调用；
 * 每个适配器只安装一次，适配器自身负责幂等。
 */
export function patchAdapters(ctx) {
  for (const adapter of adapters) {
    if (typeof adapter.patchPrototypes !== "function") continue;
    if (patched.has(adapter.id)) continue;
    try {
      adapter.patchPrototypes(ctx);
      patched.add(adapter.id);
    } catch (e) { /* 忽略 */ }
  }
}

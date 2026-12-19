/**
 * Node 单元测试：显示层叠加管理器（不依赖浏览器/ComfyUI）。
 * 运行：node tests/test_display_overlay.mjs
 */
import assert from "node:assert/strict";
import { DisplayOverlayManager } from "../web/js/display_overlay.js";

function makeNode() {
  // 模拟宿主 LGraphNode：title 是 _state.title 的访问器，setter 触发 graph 通知。
  const state = { title: "KSampler" };
  const events = [];
  const node = {
    type: "KSampler",
    constructor: { type: "KSampler", title: "KSampler" },
    _state: state,
    _uiiaiii_title: undefined,
    _translation_custom_title: false,
  };
  Object.defineProperty(node, "title", {
    configurable: true,
    enumerable: true,
    get() { return state.title; },
    set(v) {
      if (state.title !== v) {
        events.push(["title", state.title, v]);
        state.title = v;
      }
    },
  });
  node._events = events;
  return node;
}

function makeWidget() {
  // 模拟宿主 BaseWidget：label 是 _state.label 的访问器。
  const state = { label: undefined, name: "seed" };
  const events = [];
  const widget = { name: "seed", _state: state, _uiiaiii_applied: undefined };
  Object.defineProperty(widget, "label", {
    configurable: true,
    enumerable: true,
    get() { return state.label; },
    set(v) {
      if (state.label !== v) {
        events.push(["label", state.label, v]);
        state.label = v;
      }
    },
  });
  widget._events = events;
  return widget;
}

const ov = new DisplayOverlayManager();
ov.configure({ isKnownTranslation: () => false, containsCjk: (t) => /[\u3400-\u9fff]/.test(t || "") });
const baseOf = (item) => ov._records.get(item)?.base;

// ---- 节点标题 ----
const node = makeNode();
assert.equal(ov.installNodeTitle(node).installed, true);
ov.setNodeTitle(node, "K采样器");
// 未激活：返回原文
assert.equal(node.title, "KSampler");
// 激活：返回译文，并通过宿主 setter 通知（事件应为 old=KSampler,new=K采样器）
ov.setActive(true);
assert.equal(node.title, "K采样器");
assert.ok(node._events.some(([, oldV, newV]) => oldV === "KSampler" && newV === "K采样器"));
// 外部把底层写成英文原文：只更新 base，显示层仍是译文
node.title = "KSampler";
assert.equal(node.title, "K采样器");
assert.equal(baseOf(node), "KSampler");
// 序列化挂起：getter 返回 base 原文
assert.equal(ov.runSuspended(() => node.title), "KSampler");
assert.equal(node.title, "K采样器");
// 关闭：返回 base 原文
ov.setActive(false);
assert.equal(node.title, "KSampler");
// 重开：返回译文
ov.setActive(true);
assert.equal(node.title, "K采样器");
// 用户手动改名（中文自定义标题）：固定为自定义值，不被译文覆盖
node.title = "我的自定义标题";
assert.equal(node.title, "我的自定义标题");
ov.setNodeTitle(node, "K采样器");
assert.equal(node.title, "我的自定义标题");
ov.setActive(false);
assert.equal(node.title, "我的自定义标题");

// ---- 控件 label ----
const widget = makeWidget();
assert.equal(ov.installWidget(widget).installed, true);
ov.setWidgetLabel(widget, "种子");
assert.equal(widget.label, "seed");
ov.setActive(true);
assert.equal(widget.label, "种子");
// 插件写回英文 name：只更新 base，显示层仍译文
widget.label = "seed";
assert.equal(widget.label, "种子");
assert.equal(baseOf(widget), "seed");
// 适配器接管的动态行：重写 label 为含中文的动态文案不应误判为自定义
const row = makeWidget();
row.name = "Enable 自定义Sigmas";
ov.installWidget(row);
ov.markAdapterManaged(row);
ov.setWidgetLabel(row, "启用 自定义Sigmas");
assert.equal(row.label, "启用 自定义Sigmas");
row.label = "Enable 自定义Sigmas";
assert.equal(row.label, "启用 自定义Sigmas");
// 序列化挂起：返回 base 原文
assert.equal(ov.runSuspended(() => row.label), "Enable 自定义Sigmas");
// 用户手改中文标签：固定为自定义
widget.label = "我的自定义权重";
assert.equal(widget.label, "我的自定义权重");
ov.setWidgetLabel(widget, "种子");
assert.equal(widget.label, "我的自定义权重");
// 插件把自定义 label 重置回英文 name：结束自定义，恢复可翻译
widget.label = "seed";
assert.equal(widget.label, "种子");

// 适配器同步原始行名（RG 目标标题变化）：关闭翻译时返回当前原始行名，而不是旧 base
const adapterRow = makeWidget();
adapterRow.name = "Enable 自定义Sigmas";
ov.installWidget(adapterRow);
ov.markAdapterManaged(adapterRow);
ov.setWidgetLabel(adapterRow, "启用 自定义Sigmas");
adapterRow.name = "Enable 新目标";
ov.syncAdapterBase(adapterRow, adapterRow.name);
ov.setWidgetLabel(adapterRow, "启用 新目标");
assert.equal(adapterRow.label, "启用 新目标");
assert.equal(baseOf(adapterRow), "Enable 新目标");
ov.setActive(false);
assert.equal(adapterRow.label, "Enable 新目标");
ov.setActive(true);
assert.equal(adapterRow.label, "启用 新目标");

// ---- 端口 slot ----
const slot = { name: "model", dir: 3 };
assert.equal(ov.installSlot(slot).installed, true);
assert.equal(ov.setSlotLabel(slot, "模型"), true);
assert.equal(slot.label, "模型");
assert.equal(slot.localized_name, "模型");
// 外部写回英文：只更新 base，显示仍是译文
ov.setActive(true);
assert.equal(slot.label, "模型");
slot.localized_name = "model";
assert.equal(slot.localized_name, "模型");
assert.equal(ov._records.get(slot)._locRec.base, "model");
slot.label = "model";
assert.equal(slot.label, "模型");
// 关闭返回原文
ov.setActive(false);
assert.equal(slot.localized_name, "model");
assert.equal(slot.label, "model");

// ---- 性能特征：读取不查字典、切换只翻标志位 ----
const big = [];
for (let i = 0; i < 1000; i++) {
  const w = makeWidget();
  ov.installWidget(w);
  ov.setWidgetLabel(w, `字段${i}`);
  big.push(w);
}
ov.setActive(true);
const t0 = process.hrtime.bigint();
let sink = 0;
for (let k = 0; k < 200; k++) for (const w of big) sink += w.label.length;
const readNs = Number(process.hrtime.bigint() - t0) / (200 * big.length);
const t1 = process.hrtime.bigint();
for (let k = 0; k < 100; k++) ov.setActive(k % 2 === 0);
const toggleNs = Number(process.hrtime.bigint() - t1) / 100;
assert.ok(sink > 0);
assert.ok(readNs < 2000, `read cost unexpectedly high: ${readNs}ns`);
assert.ok(toggleNs < 5_000_000, `toggle cost unexpectedly high: ${toggleNs}ns`);

console.log(`display_overlay tests passed (read=${readNs.toFixed(1)}ns, toggle(1000 records)=${(toggleNs / 1e6).toFixed(3)}ms)`);

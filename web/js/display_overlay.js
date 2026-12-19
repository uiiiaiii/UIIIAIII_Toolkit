/**
 * 显示层叠加（Display Overlay）——实时切换与宿主/插件回写解耦的根治方案。
 *
 * 设计：
 * - 不改写会被序列化/插件匹配的底层字段值；在宿主实际读取的响应式状态对象上安装
 *   accessor（node._state.title / widget._state.label / slot.label / slot.localized_name）。
 * - getter 根据全局 active 状态返回 base（原文）或 translated（译文），所以：
 *     * 宿主/插件把英文写回底层字段时，只更新 base，显示层仍返回译文，不会被还原；
 *     * 关闭翻译只翻一个布尔并通知 Vue 重渲染，不需要逐字段写英文，也不会残留；
 *     * 开启/切换语言只更新缓存的 translated 字符串，切换成本与节点数无关。
 * - 切换时通过宿主自己的 setter 路径做一次“通知写”（临时让 getter 返回旧值，再赋新值），
 *   让 Vue 的响应式依赖观察到变化并重渲染；通知写不会污染 base。
 * - 序列化期间挂起叠加（runSuspended），getter 返回 base，工作流 JSON 永远只有原文。
 *
 * 非响应式对象（经典模式的普通 widget/节点）退化为在对象自身上定义 accessor；
 * 无法定义 accessor 时返回 false，由调用方走原有直接写入回退路径。
 */

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export class DisplayOverlayManager {
  constructor() {
    /** @type {WeakMap<object, object>} target -> record */
    this._records = new WeakMap();
    /** @type {Set<object>} all installed records (for bulk toggle notifications) */
    this._all = new Set();
    this._active = false;
    this._suspended = 0;
    this._isKnownTranslation = (text) => false;
    this._containsCjk = (text) => typeof text === "string" && /[\u3400-\u9fff]/.test(text);
  }

  configure({ isKnownTranslation, containsCjk } = {}) {
    if (typeof isKnownTranslation === "function") this._isKnownTranslation = isKnownTranslation;
    if (typeof containsCjk === "function") this._containsCjk = containsCjk;
  }

  /** 当前叠加是否激活（= 翻译开关开启）。 */
  get active() {
    return this._active;
  }

  /** 是否处于序列化挂起期间。 */
  get suspended() {
    return this._suspended > 0;
  }

  /** 序列化等场景临时挂起所有叠加读取（getter 返回 base）。 */
  runSuspended(fn) {
    this._suspended += 1;
    try {
      return fn();
    } finally {
      this._suspended -= 1;
    }
  }

  _looksLikeTranslation(value) {
    if (typeof value !== "string" || !value) return false;
    try {
      if (this._isKnownTranslation(value)) return true;
    } catch (e) { /* 忽略 */ }
    return false;
  }

  /**
   * 外部写入的值是否是“翻译产物”（另一个译文/插件的中文显示名/官方 i18n 的英文译名），
   * 而不是用户真正自定义的文本。翻译产物只更新显示，不污染 base。
   */
  _isExternalTranslationWrite(rec, value, baseValue = rec.base) {
    if (typeof value !== "string" || !value) return false;
    if (value === rec.translated) return true;
    if (this._looksLikeTranslation(value)) return true;
    // 中文写入且当前 base 是英文原文：视为翻译产物（官方/其它翻译插件/适配器写入的中文）；
    // 如果 base 本身已是中文（用户先前自定义的中文标题），后续不同中文写入按用户编辑处理。
    // 但当前译文本身就是中文时，用户手动写入的“另一个中文”是自定义输入（如“我的自定义权重”），
    // 不能当成外部翻译覆盖。
    if (this._containsCjk(value) && !this._containsCjk(baseValue)
        && !(typeof rec.translated === "string" && this._containsCjk(rec.translated) && value !== rec.translated)) {
      return true;
    }
    return false;
  }

  _isRecordActive(rec) {
    if (!rec || !rec.installed) return false;
    if (this._suspended > 0) return false;
    if (rec.custom) return false;
    if (!this._active) return false;
    return typeof rec.translated === "string" && rec.translated.length > 0;
  }

  _readRecordValue(rec) {
    if (!rec || !rec.installed) return undefined;
    // 通知写期间强制返回旧显示值，让宿主 setter 的“是否变化”比较成立。
    if (rec._forceGet) return rec._forcedValue;
    if (this._isRecordActive(rec)) return rec.translated;
    return rec.base;
  }

  // ------------------------------------------------------------------
  // 通用 accessor 安装
  // ------------------------------------------------------------------

  _defineAccessor(host, prop, rec) {
    try {
      const desc = Object.getOwnPropertyDescriptor(host, prop);
      if (desc && desc.configurable === false) return false;
      Object.defineProperty(host, prop, {
        configurable: true,
        enumerable: true,
        get: () => this._readRecordValue(rec),
        set: (value) => this._writeRecordBase(rec, value),
      });
      rec.installed = true;
      rec.host = host;
      rec.prop = prop;
      return true;
    } catch (e) {
      return false;
    }
  }

  _writeRecordBase(rec, value) {
    if (rec._internalSet) return; // 通知写：只驱动宿主响应式更新，不改 base
    if (rec._forceGet) return;
    // 适配器接管的控件（如 RG 原生 toggle 行）：插件自己重写 label 是正常刷新（其文案可能
    // 含目标节点中文标题，如 `Enable 自定义Sigmas`），绝不能误判为用户自定义输入，也不能
    // 因插件把 label 写成英文/原始 name 而改动 base —— RG 行名由 widget.name 决定，base 只由
    // 适配器 syncAdapterBase 同步；外部对 label 的英文写回一律忽略。
    if (rec.adapterManaged) {
      // 插件把 label 重写为当前原始行名（即使行名含中文）是正常刷新，不是用户自定义。
      if (typeof value === "string" && rec.target && typeof rec.target.name === "string"
          && value === rec.target.name) {
        return;
      }
      if (typeof value === "string" && this._containsCjk(value) && rec.translated && value !== rec.translated) {
        // 用户手改的中文显示名：固定为自定义值（优先于翻译覆盖）。
        rec.base = value;
        rec.custom = true;
      }
      return;
    }
    // 控件/端口被插件重置回原始 name（如 RG 控制器用 `widget.label = widget.name` 重写行文案，
    // 或插件运行时把 label 重置为 name）：表示自定义状态结束，恢复为可翻译状态。
    if (rec.kind !== "title" && typeof value === "string" && rec.target
        && typeof rec.target.name === "string" && value === rec.target.name) {
      rec.custom = false;
      rec.base = value;
      return;
    }
    // 控件自定义显示名：插件把 label 重新写成英文原名（如运行时重置 label = widget.name）时，
    // 表示自定义状态结束，恢复为可翻译状态（与旧 isCustomWidgetLabel 的行为一致）。
    if (rec.custom && rec.kind === "widgetLabel" && typeof value === "string" && value
        && !this._containsCjk(value)) {
      rec.custom = false;
      rec.translated = null;
      rec.base = value;
      return;
    }
    if (this._isExternalTranslationWrite(rec, value, rec.base)) return;
    // 用户手动输入另一个中文显示名：固定为自定义值（优先于翻译覆盖）。
    if (typeof value === "string" && value && this._containsCjk(value)
        && typeof rec.translated === "string" && this._containsCjk(rec.translated)
        && value !== rec.translated) {
      rec.base = value;
      rec.custom = true;
      return;
    }
    // 宿主/插件把底层字段写成英文原文（configure 回写、RG 重写行 name、官方 i18n 写英文）：
    // 只更新 base，显示层仍返回译文（active 时），从结构上杜绝“翻译被还原成英文”。
    if (typeof value === "string" && value && value !== rec.base && !this._containsCjk(value)
        && rec.translated && this._containsCjk(rec.translated)) {
      // 插件/宿主写入新的英文原文（非翻译产物）：更新 base 原文，译文由 overlay 继续返回。
      rec.base = value;
      return;
    }
    rec.base = value;
  }

  _notifyChange(rec, targetObj, oldValue, newValue) {
    if (!rec || !rec.installed || !rec.host) return;
    if (oldValue === newValue) return;
    if (rec._notifying) return;
    rec._notifying = true;
    rec._forceGet = true;
    rec._forcedValue = oldValue;
    rec._internalSet = true;
    try {
      if (rec.kind === "title") {
        // 走宿主 LGraphNode.title setter：setTrackedNodeState 观察到 oldValue→newValue，
        // 触发 graph 事件，Vue 组件随之重渲染。
        targetObj.title = newValue;
      } else if (rec.kind === "widgetLabel") {
        // 走 BaseWidget.label setter → 响应式 store 写入 → Vue effect 重算。
        targetObj.label = newValue;
      } else if (rec.kind === "slotLabel") {
        // NodeInputSlot/NodeOutputSlot 是响应式代理，普通赋值即触发依赖。
        targetObj.label = newValue;
        if (rec._locRec && rec._locRec.installed) {
          // localized_name 的 getter 在 rec._forceGet 时返回 rec._forcedLocValue
          targetObj.localized_name = newValue;
        }
      } else if (rec.kind === "slotLoc") {
        targetObj.localized_name = newValue;
      }
    } catch (e) { /* 通知失败不影响显示 getter */ }
    finally {
      rec._internalSet = false;
      rec._forceGet = false;
      rec._forcedValue = undefined;
      rec._forcedLocValue = undefined;
      rec._notifying = false;
    }
  }

  // ------------------------------------------------------------------
  // 节点标题
  // ------------------------------------------------------------------

  _nodeStateHost(node) {
    if (!node) return null;
    const st = node._state;
    if (st && typeof st === "object") return st;
    return node;
  }

  _englishTitleBase(node) {
    let cur;
    try { cur = node.title; } catch (e) { cur = undefined; }
    if (node._translation_custom_title) return cur;
    if (typeof cur === "string" && cur) {
      const isTranslated = this._looksLikeTranslation(cur) || this._containsCjk(cur);
      // 英文原文（含普通英文自定义标题）直接用当前值
      if (!isTranslated) return cur;
    }
    const orig = node.constructor?._uiiaiii_orig_title
      || node.constructor?.comfyClass
      || node.constructor?.type
      || cur;
    return typeof orig === "string" && orig ? orig : cur;
  }

  installNodeTitle(node) {
    if (!node) return null;
    let rec = this._records.get(node);
    if (rec) {
      // 宿主在节点加入图时可能用 registerNodeState 把 node._state 换成新的响应式对象：
      // 必须把 accessor 迁移到最新的 _state 上，否则宿主读写的是新对象，叠加失效。
      try {
        const currentHost = this._nodeStateHost(node);
        if (currentHost && rec.host !== currentHost) {
          this._defineAccessor(currentHost, "title", rec);
        }
      } catch (e) { /* 忽略 */ }
      return rec;
    }
    const host = this._nodeStateHost(node);
    if (!host) return null;
    const base = this._englishTitleBase(node);
    rec = {
      kind: "title",
      target: node,
      host,
      prop: "title",
      base: base,
      translated: null,
      installed: false,
      custom: !!node._translation_custom_title,
    };
    this._records.set(node, rec);
    if (!this._defineAccessor(host, "title", rec)) {
      rec.installed = false;
      return rec;
    }
    this._all.add(rec);
    return rec;
  }

  /** 节点标题是否已被标记为自定义（rec.custom）。 */
  getNodeTitleCustom(node) {
    const rec = this._records.get(node);
    return !!(rec && rec.custom);
  }

  /** 设置节点标题译文（安装 accessor + 缓存译文 + 需要时通知宿主重渲染）。 */
  setNodeTitle(node, translation) {
    if (!node || !translation) return false;
    const rec = this.installNodeTitle(node);
    if (!rec || !rec.installed) return false;
    if (node._translation_custom_title) { rec.custom = true; return true; }
    if (rec.custom) return true; // 用户自定义标题：保持自定义，不覆盖
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    const changed = rec.translated !== translation;
    rec.translated = translation;
    node._uiiaiii_title = translation;
    if (changed && this._active && this._suspended === 0) {
      const newDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
      this._notifyChange(rec, node, oldDisplayed, newDisplayed);
    }
    return true;
  }

  clearNodeTitle(node) {
    const rec = this._records.get(node);
    if (!rec) return false;
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    rec.translated = null;
    if (this._active && this._suspended === 0 && oldDisplayed !== rec.base) {
      this._notifyChange(rec, node, oldDisplayed, rec.base);
    }
    return true;
  }

  // ------------------------------------------------------------------
  // 控件 label（原生 BaseWidget 的响应式 _state.label / 普通对象回退）
  // ------------------------------------------------------------------

  _widgetStateHost(widget) {
    if (!widget) return null;
    const st = widget._state;
    if (st && typeof st === "object") return st;
    return widget;
  }

  _englishWidgetLabelBase(widget) {
    let cur;
    try { cur = widget.label; } catch (e) { cur = undefined; }
    const name = typeof widget.name === "string" ? widget.name : "";
    if (typeof cur === "string" && cur) {
      if (cur === name) return cur;
      const isTranslated = this._looksLikeTranslation(cur) || (this._containsCjk(cur) && cur !== name);
      if (!isTranslated) return cur;
      // 当前是译文/宿主写入的中文：原文回退到控件 name（原生控件读取 label 回退 name 的约定）
      return name || cur;
    }
    return name || cur;
  }

  installWidget(widget) {
    if (!widget || typeof widget !== "object") return null;
    let rec = this._records.get(widget);
    if (rec) {
      try {
        const currentHost = this._widgetStateHost(widget);
        const needReinstall = (() => {
          if (!currentHost) return false;
          if (rec.host !== currentHost) return true;
          try {
            const desc = Object.getOwnPropertyDescriptor(currentHost, "label");
            return !(desc && typeof desc.get === "function");
          } catch (e) { return false; }
        })();
        if (needReinstall) {
          // 宿主 reload 可能把 widget._state 换成新对象或重写 label 为普通属性：
          // 读取被覆盖后的值（中文译文记回缓存、英文记回 base）再重装访问器。
          try {
            const cur = widget.label;
            if (typeof cur === "string" && cur) {
              if (this._containsCjk(cur) && cur !== widget.name && !rec.translated) rec.translated = cur;
              else if (!this._containsCjk(cur)) rec.base = cur;
            }
          } catch (e) { /* 忽略 */ }
          this._defineAccessor(currentHost, "label", rec);
        }
        if (typeof rec.translated !== "string" && typeof widget._uiiaiii_applied === "string"
            && widget._uiiaiii_applied) {
          rec.translated = widget._uiiaiii_applied;
        }
      } catch (e) { /* 忽略 */ }
      return rec;
    }
    const host = this._widgetStateHost(widget);
    if (!host) return null;
    const base = this._englishWidgetLabelBase(widget);
    rec = {
      kind: "widgetLabel",
      target: widget,
      host,
      prop: "label",
      base: base,
      translated: null,
      installed: false,
      custom: false,
    };
    this._records.set(widget, rec);
    if (!this._defineAccessor(host, "label", rec)) {
      rec.installed = false;
      return rec;
    }
    this._all.add(rec);
    return rec;
  }

  /** 标记控件由适配器接管：插件对 label 的重写只更新 base，不当作自定义输入。 */
  markAdapterManaged(widget) {
    const rec = this._records.get(widget);
    if (rec) rec.adapterManaged = true;
    return !!rec;
  }

  /**
   * 适配器同步控件原始显示名（如 RG 行名随目标标题变化）：更新 base，让关闭翻译时
   * 返回当前原始行名而不是旧名；译文缓存由调用方随后 setWidgetLabel 刷新。
   */
  syncAdapterBase(widget, base) {
    const rec = this._records.get(widget);
    if (!rec) return false;
    if (typeof base === "string" && base) rec.base = base;
    return true;
  }

  setWidgetLabel(widget, translation) {
    if (!widget || !translation) return false;
    const rec = this.installWidget(widget);
    if (!rec || !rec.installed) return false;
    if (rec.custom) return true;
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    const changed = rec.translated !== translation;
    rec.translated = translation;
    if (changed && this._active && this._suspended === 0) {
      const newDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
      this._notifyChange(rec, widget, oldDisplayed, newDisplayed);
    }
    return true;
  }

  clearWidgetLabel(widget) {
    const rec = this._records.get(widget);
    if (!rec) return false;
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    rec.translated = null;
    if (this._active && this._suspended === 0 && oldDisplayed !== rec.base) {
      this._notifyChange(rec, widget, oldDisplayed, rec.base);
    }
    return true;
  }

  // ------------------------------------------------------------------
  // 端口 slot：label 与 localized_name 双字段叠加
  // ------------------------------------------------------------------

  installSlot(slot) {
    if (!slot || typeof slot !== "object") return null;
    let rec = this._records.get(slot);
    if (rec) {
      // 宿主 reload/configure 会把 slot 的字段重写为普通数据属性（访问器被覆盖）：
      // 记录已存在但访问器/译文缓存可能已丢失，这里按需修复。
      try {
        const descL = Object.getOwnPropertyDescriptor(slot, "label");
        const hasGetterL = !!(descL && typeof descL.get === "function");
        const descN = Object.getOwnPropertyDescriptor(slot, "localized_name");
        const hasGetterN = !!(descN && typeof descN.get === "function");
        const cachedTranslation = rec.translated;
        // 先读取重写后的原始值：若此时是中文译文（宿主/本插件之前写入），记回译文缓存；
        // 若是英文（宿主 configure 写入原文），更新为 base。
        if (hasGetterL) {
          // label 访问器还在：base 可能被宿主直接写到 slot.label 上（已走 setter 更新 base）。
        } else if (typeof slot.label === "string" && slot.label) {
          if (this._containsCjk(slot.label) && slot.label !== slot.name) {
            if (!rec.translated) rec.translated = slot.label;
          } else if (typeof rec.base !== "string" || rec.base === undefined) {
            rec.base = slot.label;
          }
        }
        if (!hasGetterN && typeof slot.localized_name === "string" && slot.localized_name) {
          if (this._containsCjk(slot.localized_name)) {
            if (!rec.translated) rec.translated = slot.localized_name;
          } else if (!rec._locRec) {
            rec._locRec = { kind: "slotLoc", target: slot, host: slot, prop: "localized_name", base: slot.localized_name, translated: null, installed: false, custom: false, _parent: rec, _forceGet: false, _forcedValue: undefined, _internalSet: false };
          } else if (!rec._locRec.installed) {
            rec._locRec.base = slot.localized_name;
          }
        }
        if (!hasGetterL) this._defineAccessor(slot, "label", rec);
        if (!hasGetterN && rec._locRec && !rec._locRec.installed) {
          this._installSlotLocAccessor(slot, rec);
        }
        if (rec.installed && typeof rec.translated !== "string" && cachedTranslation) rec.translated = cachedTranslation;
      } catch (e) { /* 忽略 */ }
      return rec;
    }
    let curLabel, curLoc;
    try { curLabel = slot.label; } catch (e) { curLabel = undefined; }
    try { curLoc = slot.localized_name; } catch (e) { curLoc = undefined; }
    // slot.label 的 base：空/undefined 保持 undefined（显示回退 name）；已知译文回退 name；
    // 其它（含插件自定义 label，如 RG 的 Enable ...）保留为原文。
    let baseLabel;
    if (typeof curLabel === "string" && curLabel && curLabel !== slot.name
        && !this._looksLikeTranslation(curLabel)) {
      baseLabel = curLabel;
    } else {
      baseLabel = undefined;
    }
    // localized_name 是宿主 i18n 显示字段：英文原文保留，中文/已知译文回退 undefined。
    let baseLoc;
    if (typeof curLoc === "string" && curLoc && !this._containsCjk(curLoc) && !this._looksLikeTranslation(curLoc)) {
      baseLoc = curLoc;
    } else {
      baseLoc = undefined;
    }
    const hasLoc = hasOwn(slot, "localized_name") || typeof curLoc === "string";
    rec = {
      kind: "slotLabel",
      target: slot,
      host: slot,
      prop: "label",
      base: baseLabel,
      baseLoc: baseLoc,
      hasLoc: hasLoc,
      translated: null,
      installed: false,
      custom: false,
      _locRec: null,
      _forcedLocValue: undefined,
    };
    this._records.set(slot, rec);
    const okLabel = this._defineAccessor(slot, "label", rec);
    // localized_name 复用同一 rec 的 active/translated/custom，但需要独立 base/force 读取逻辑
    let locRec = {
      kind: "slotLoc",
      target: slot,
      host: slot,
      prop: "localized_name",
      base: baseLoc,
      translated: null,
      installed: false,
      custom: false,
      _parent: rec,
      _forceGet: false,
      _forcedValue: undefined,
      _internalSet: false,
    };
    rec._locRec = locRec;
    let okLoc = false;
    try {
      okLoc = this._installSlotLocAccessor(slot, rec);
    } catch (e) { okLoc = false; }
    if (okLabel) {
      rec.installed = true;
      rec._locOk = okLoc;
      this._all.add(rec);
    } else if (okLoc) {
      rec.installed = true;
      this._all.add(rec);
    }
    return rec;
  }

  /**
   * 按节点同步一个 slot 的叠加层：
   * 宿主 reload/configure 会把 slot 字段重写为普通数据属性（或把访问器覆盖为普通值），
   * 这里在每次节点同步时检查并修复访问器；若当前值仍是中文译文则恢复译文缓存，
   * 若宿主写回英文原文则只更新 base（显示层继续由 overlay 返回译文）。
   */
  syncSlotOverlay(slot) {
    if (!slot || typeof slot !== "object") return null;
    let rec = this._records.get(slot);
    if (!rec) rec = this.installSlot(slot);
    if (!rec) return null;
    try {
      const descL = Object.getOwnPropertyDescriptor(slot, "label");
      const hasGetterL = !!(descL && typeof descL.get === "function");
      const descN = Object.getOwnPropertyDescriptor(slot, "localized_name");
      const hasGetterN = !!(descN && typeof descN.get === "function");
      if (!hasGetterL) {
        const cur = typeof slot.label === "string" ? slot.label : undefined;
        if (typeof cur === "string" && cur) {
          if (this._containsCjk(cur) && cur !== slot.name && typeof rec.translated !== "string") rec.translated = cur;
          else if (!this._containsCjk(cur) && rec.base === undefined) rec.base = cur;
        }
        this._defineAccessor(slot, "label", rec);
      } else if (rec.base === undefined) {
        // label 访问器仍在但 base 未记录（首次安装时 label 是译文）：从当前显示值推断
        const cur = typeof slot.label === "string" ? slot.label : undefined;
        if (typeof cur === "string" && cur && cur !== slot.name && !this._containsCjk(cur)) rec.base = cur;
      }
      if (rec._locRec) {
        if (!hasGetterN) {
          const curLoc = typeof slot.localized_name === "string" ? slot.localized_name : undefined;
          if (!rec._locRec.installed) {
            if (typeof curLoc === "string" && curLoc) {
              if (this._containsCjk(curLoc) && curLoc !== slot.name) {
                if (typeof rec.translated !== "string") rec.translated = curLoc;
              } else {
                rec._locRec.base = curLoc;
              }
            }
          }
          this._installSlotLocAccessor(slot, rec);
        }
        if (rec._locRec.base === undefined) {
          const curLoc = typeof slot.localized_name === "string" ? slot.localized_name : undefined;
          if (typeof curLoc === "string" && curLoc && !this._containsCjk(curLoc)) rec._locRec.base = curLoc;
        }
      }
      // 若此前因宿主重写而丢失了译文缓存：从宿主账本 slot._uiiaiii_applied 恢复。
      if (typeof rec.translated !== "string" && typeof slot._uiiaiii_applied === "string" && slot._uiiaiii_applied) {
        rec.translated = slot._uiiaiii_applied;
      }
    } catch (e) { /* 忽略 */ }
    return rec;
  }

  /** 安装/修复 slot.localized_name 的访问器（与 label 共用 rec.translated/active/custom）。 */
  _installSlotLocAccessor(slot, rec) {
    try {
      const locRec = rec._locRec;
      if (!locRec) return false;
      const desc = Object.getOwnPropertyDescriptor(slot, "localized_name");
      if (desc && desc.configurable === false) return false;
      Object.defineProperty(slot, "localized_name", {
        configurable: true,
        enumerable: true,
        get: () => {
          if (rec._forceGet) return rec._forcedLocValue;
          if (this._suspended > 0) return locRec.base;
          if (rec.custom) return locRec.base;
          if (this._active && typeof rec.translated === "string" && rec.translated) return rec.translated;
          return locRec.base;
        },
        set: (value) => {
          if (locRec._internalSet) return;
          if (rec._forceGet) return;
          if (this._isExternalTranslationWrite(rec, value, locRec.base)) return;
          if (typeof value === "string" && value && this._containsCjk(value)
              && typeof rec.translated === "string" && this._containsCjk(rec.translated)
              && value !== rec.translated) {
            locRec.base = value;
            rec.custom = true;
            return;
          }
          locRec.base = value;
        },
      });
      locRec.installed = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  setSlotLabel(slot, translation) {
    if (!slot || !translation) return false;
    const rec = this.installSlot(slot);
    if (!rec || !rec.installed) return false;
    if (rec.custom) return true;
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    const changed = rec.translated !== translation;
    rec.translated = translation;
    if (changed && this._active && this._suspended === 0) {
      const newDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
      // 通知 label；若 label 不可写或未触发，再通知 localized_name
      if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = oldDisplayed;
      this._notifyChange(rec, slot, oldDisplayed, newDisplayed);
      if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = undefined;
    }
    return true;
  }

  clearSlotLabel(slot) {
    const rec = this._records.get(slot);
    if (!rec) return false;
    const oldDisplayed = this._isRecordActive(rec) ? rec.translated : rec.base;
    rec.translated = null;
    if (this._active && this._suspended === 0 && oldDisplayed !== rec.base) {
      if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = oldDisplayed;
      this._notifyChange(rec, slot, oldDisplayed, rec.base);
      if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = undefined;
    }
    return true;
  }

  // ------------------------------------------------------------------
  // 统一入口 / 批量切换
  // ------------------------------------------------------------------

  isManaged(item) {
    const rec = this._records.get(item);
    return !!(rec && rec.installed);
  }

  /**
   * 切换全局激活状态：翻标志位并通知所有已安装的叠加记录重渲染。
   * 不逐节点写字段，O(已安装记录数) 的轻量通知。
   */
  setActive(active) {
    const next = !!active;
    if (this._active === next) return;
    const prev = this._active;
    this._active = next;
    for (const rec of Array.from(this._all)) {
      if (!rec || !rec.installed) continue;
      try {
        const oldVal = prev ? (rec.translated || rec.base) : rec.base;
        const newVal = next ? (rec.translated || rec.base) : rec.base;
        if (oldVal === newVal) continue;
        if (rec.kind === "title") {
          this._notifyChange(rec, rec.target, oldVal, newVal);
        } else if (rec.kind === "widgetLabel") {
          this._notifyChange(rec, rec.target, oldVal, newVal);
        } else if (rec.kind === "slotLabel") {
          if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = oldVal;
          this._notifyChange(rec, rec.target, oldVal, newVal);
          if (rec._locRec && rec._locRec.installed) rec._forcedLocValue = undefined;
        }
      } catch (e) { /* 单条通知失败不影响其它记录 */ }
    }
  }

}

/** 全局单例：main.js 与适配器共用。 */
export const displayOverlay = new DisplayOverlayManager();

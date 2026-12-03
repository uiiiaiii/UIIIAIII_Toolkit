/**
 * ComfyUI-Translation-node 工具模块
 * 提供通用的工具函数和配置管理功能
 */

export function error(...args) {
    console.error("[Translation-node]", ...args);
}

// 初始默认值必须为 false：真实值由 initConfig() 异步从服务端读取。
// 若默认 true，配置尚未加载完成时 setup() 会误判为"已启用"而提前安装翻译钩子，
// 造成切换开关后界面状态与配置不一致。
export let currentConfig = {
    translation_enabled: false,
    locale: "zh-CN",
    button_style: "plain",
    disabled_plugins: [],
    translate_options: true
};

// 存储所有翻译后的目标文本集合，用于判断是否已翻译
export const translatedValueSet = new Set();

/**
 * 检查文本是否已经被翻译过 (替代之前的中文正则判断)
 * @param {string} text 要检查的文本
 * @returns {boolean}
 */
export function isAlreadyTranslatedText(text) {
    if (!text) return false;
    return translatedValueSet.has(text) || translatedValueSet.has(text.trim());
}

/**
 * 检查节点属性是否看起来已经被翻译过
 */
export function isAlreadyTranslated(originalName, currentLabel) {
    if (!originalName || !currentLabel) return false;
    
    if (currentLabel !== originalName && isAlreadyTranslatedText(currentLabel)) {
        return true;
    }
    
    if (currentLabel !== originalName && 
        currentLabel !== originalName.toLowerCase() &&
        currentLabel !== originalName.toUpperCase()) {
        return true;
    }
    
    return false;
}

export const nativeTranslatedSettings = [
    "Comfy", "画面", "外观", "3D", "遮罩编辑器",
];

async function loadConfig() {
    try {
        // 配置随时可能被修改（开关/语言），禁用 HTTP 缓存，
        // 否则刷新或重启后可能读到旧配置，导致界面语言状态错乱
        const response = await fetch("./translation_node/get_config", { cache: "no-store" });
        if (response.ok) {
            const config = await response.json();
            
            currentConfig.translation_enabled = config.translation_enabled;
            currentConfig.locale = config.locale || "zh-CN";
            currentConfig.button_style = "plain";
            currentConfig.disabled_plugins = config.disabled_plugins || [];
            currentConfig.translate_options = config.translate_options !== false;
            
            return currentConfig.translation_enabled;
        }
    } catch (e) {
        error("获取配置失败:", e);
    }
    return true;
}

export async function saveConfig(enabled, locale = currentConfig.locale, button_style = currentConfig.button_style, disabled_plugins = currentConfig.disabled_plugins, translate_options = currentConfig.translate_options) {
    try {
        const formData = new FormData();
        formData.append('translation_enabled', enabled.toString());
        formData.append('locale', locale);
        formData.append('button_style', button_style);
        formData.append('disabled_plugins', JSON.stringify(disabled_plugins));
        formData.append('translate_options', translate_options.toString());

        const response = await fetch("./translation_node/set_config", {
            method: "POST",
            body: formData
        });

        if (response.ok) {
            const result = await response.json();
            if (result.success) {
                currentConfig.translation_enabled = enabled;
                currentConfig.locale = locale;
                currentConfig.button_style = button_style;
                currentConfig.disabled_plugins = disabled_plugins;
                currentConfig.translate_options = translate_options;
                return true;
            }
        }
    } catch (e) {
        error("保存配置失败:", e);
    }
    return false;
}

export function isTranslationEnabled() {
    return currentConfig.translation_enabled;
}

export function isOptionTranslationEnabled() {
    return currentConfig.translate_options;
}

export async function initConfig() {
    await loadConfig();
}

export async function toggleTranslation() {
    const newEnabled = !currentConfig.translation_enabled;
    const success = await saveConfig(newEnabled);
    if (success) {
        await window.__UiUtils?.setTranslationEnabled?.(newEnabled);
    } else {
        error("切换翻译状态失败");
    }
}
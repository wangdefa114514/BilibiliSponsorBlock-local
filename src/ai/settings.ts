export interface AISettings {
    /** Use the LLM on subtitles. Needs baseUrl/apiKey/model. */
    enabled: boolean;
    /** Use free signals: UP-marked chapters and description timestamps. */
    freeSignals: boolean;
    /** OpenAI-compatible base URL, e.g. https://api.deepseek.com/v1 */
    baseUrl: string;
    apiKey: string;
    model: string;
    /** Drop LLM segments below this confidence (0-1). */
    minConfidence: number;
}

export const DEFAULT_AI_SETTINGS: AISettings = {
    enabled: false,
    freeSignals: true,
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "",
    model: "deepseek-v4-flash",
    minConfidence: 0.6,
};

export const AI_SETTINGS_KEY = "aiSettings";
export const AI_LAST_RUN_KEY = "aiLastRun";
export const AI_CACHE_PREFIX = "aiseg:";

export async function loadAISettings(): Promise<AISettings> {
    const stored = await chrome.storage.local.get(AI_SETTINGS_KEY);
    return { ...DEFAULT_AI_SETTINGS, ...((stored?.[AI_SETTINGS_KEY] as Partial<AISettings>) ?? {}) };
}

export async function saveAISettings(settings: AISettings): Promise<void> {
    await chrome.storage.local.set({ [AI_SETTINGS_KEY]: settings });
}

export function llmReady(settings: AISettings): boolean {
    return settings.enabled && !!settings.baseUrl.trim() && !!settings.apiKey.trim() && !!settings.model.trim();
}

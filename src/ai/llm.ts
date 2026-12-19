import { AISettings } from "./settings";

const LLM_TIMEOUT_MS = 120_000;

/** Pulls the JSON object out of a model reply (handles ```json fences and <think> blocks). */
export function parseJSONLoose(text: string): unknown {
    let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) cleaned = fenced[1];
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("model reply has no JSON object");
    return JSON.parse(cleaned.slice(start, end + 1));
}

/** One chat call against an OpenAI-compatible /chat/completions endpoint, returning parsed JSON. */
export async function chatJSON(settings: AISettings, system: string, user: string, signal?: AbortSignal): Promise<unknown> {
    const url = settings.baseUrl.trim().replace(/\/+$/, "") + "/chat/completions";
    const body: Record<string, unknown> = {
        model: settings.model.trim(),
        messages: [
            { role: "system", content: system },
            { role: "user", content: user },
        ],
        temperature: 0,
        response_format: { type: "json_object" },
    };

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), LLM_TIMEOUT_MS);
    const onAbort = () => timeout.abort();
    signal?.addEventListener("abort", onAbort);

    const send = () =>
        fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.apiKey.trim()}` },
            body: JSON.stringify(body),
            signal: timeout.signal,
        });

    try {
        let response = await send();
        if (response.status === 400 || response.status === 422) {
            // Some providers reject response_format; retry once without it.
            delete body.response_format;
            response = await send();
        }
        if (!response.ok) {
            throw new Error(`LLM HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
        }
        const data = await response.json();
        const text: string = data?.choices?.[0]?.message?.content ?? "";
        return parseJSONLoose(text);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}

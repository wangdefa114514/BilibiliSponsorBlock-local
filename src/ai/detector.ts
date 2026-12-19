import { chatJSON } from "./llm";
import { Chapter, fetchVideoContext, SubtitleLine, VideoContext } from "./bilibiliData";
import { AI_CACHE_PREFIX, AI_LAST_RUN_KEY, AISettings, llmReady, loadAISettings } from "./settings";

export type DetectedCategory = "sponsor" | "selfpromo" | "interaction";

export interface DetectedSegment {
    start: number;
    end: number;
    category: DetectedCategory;
    source: "chapter" | "description" | "llm";
    confidence: number;
    reason?: string;
}

export interface DetectionResult {
    segments: DetectedSegment[];
    usedLLM: boolean;
    hadSubtitles: boolean;
    duration: number;
}

const CACHE_VERSION = 1;
const AD_WORDS = /广告|恰饭|推广|赞助|商单|商务合作|广子|植入|带货|金主/;
const CATEGORIES: DetectedCategory[] = ["sponsor", "selfpromo", "interaction"];
const CHUNK_CHARS = 10_000;
const CHUNK_OVERLAP_LINES = 30;

// ---------------------------------------------------------------- free signals

function fromChapters(chapters: Chapter[]): DetectedSegment[] {
    return chapters
        .filter((c) => AD_WORDS.test(c.content) && c.to > c.from)
        .map((c) => ({ start: c.from, end: c.to, category: "sponsor", source: "chapter", confidence: 0.95, reason: c.content }));
}

function parseTimestamp(text: string): number {
    const parts = text.split(":").map(Number);
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** "05:30 恰饭" style lines in the description: the ad runs until the next timestamp. */
function fromDescription(desc: string, duration: number): DetectedSegment[] {
    const stamps: Array<{ t: number; text: string }> = [];
    const re = /(?:^|[\s\n])((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[-—–:：]?\s*([^\n]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(desc))) stamps.push({ t: parseTimestamp(m[1]), text: m[2] });
    stamps.sort((a, b) => a.t - b.t);
    const out: DetectedSegment[] = [];
    stamps.forEach((s, i) => {
        if (!AD_WORDS.test(s.text)) return;
        const next = stamps.slice(i + 1).find((n) => n.t > s.t);
        const end = next ? next.t : null;
        if (end === null || end - s.t > 600 || (duration && end > duration)) return;
        out.push({ start: s.t, end, category: "sponsor", source: "description", confidence: 0.85, reason: s.text.slice(0, 40) });
    });
    return out;
}

// ---------------------------------------------------------------- LLM on subtitles

const SYSTEM_PROMPT = `你是 B 站视频广告片段识别器。输入是视频标题、简介和带时间戳（秒）的字幕，每行格式为 "[开始秒] 文本"。
找出字幕中的以下片段：
- sponsor：付费推广/商单/带货/产品口播（UP 主收钱推荐商品、App、游戏、课程、服务等，常见话术：感谢××赞助、链接放在评论区/简介、优惠券、下单、限时、点击购买、既然说到××就不得不提…）
- selfpromo：UP 主无偿推广自己的东西（自己的店铺、周边、课程、其他账号、直播、粉丝群）
- interaction：求点赞、投币、收藏、一键三连、关注、充电的提醒

要求：
1. start 取片段第一句（包括引出广告的转场句）的开始秒数；end 取片段结束后、回到正题的第一句的开始秒数。
2. 视频本身就在评测、讨论某产品时，只有出现明显推销话术（购买引导、优惠、链接、感谢赞助）才算 sponsor。
3. 不确定的片段给较低 confidence（0~1）。
4. 只输出 JSON，格式：{"segments":[{"start":秒,"end":秒,"category":"sponsor|selfpromo|interaction","confidence":0.0,"reason":"不超过20字"}]}。没有就输出 {"segments":[]}。`;

function formatLines(lines: SubtitleLine[]): string {
    return lines.map((l) => `[${Math.round(l.from)}] ${l.content}`).join("\n");
}

function chunkLines(lines: SubtitleLine[]): SubtitleLine[][] {
    const chunks: SubtitleLine[][] = [];
    let current: SubtitleLine[] = [];
    let size = 0;
    for (const line of lines) {
        current.push(line);
        size += line.content.length + 8;
        if (size >= CHUNK_CHARS) {
            chunks.push(current);
            current = current.slice(-CHUNK_OVERLAP_LINES);
            size = current.reduce((n, l) => n + l.content.length + 8, 0);
        }
    }
    if (current.length > 0 && (chunks.length === 0 || current.length > CHUNK_OVERLAP_LINES)) chunks.push(current);
    return chunks;
}

/** Snap model times onto subtitle line boundaries. */
function snap(seg: { start: number; end: number }, lines: SubtitleLine[]): { start: number; end: number } {
    const startLine = lines.find((l) => l.from >= seg.start - 1) ?? lines[lines.length - 1];
    // `end` is the first line back on topic: stop right where it begins
    const backOnTopic = lines.find((l) => l.from >= seg.end - 1);
    const end = backOnTopic ? backOnTopic.from : lines[lines.length - 1].to;
    return { start: startLine.from, end };
}

async function fromLLM(ctx: VideoContext, settings: AISettings, signal?: AbortSignal): Promise<DetectedSegment[]> {
    if (!ctx.subtitles) return [];
    const header = `标题：${ctx.title}\n简介：${ctx.desc.slice(0, 300)}\n时长：${Math.round(ctx.duration)} 秒\n字幕：\n`;
    const chunks = chunkLines(ctx.subtitles);
    const results = await Promise.all(
        chunks.map(async (chunk) => {
            const reply = (await chatJSON(settings, SYSTEM_PROMPT, header + formatLines(chunk), signal)) as {
                segments?: Array<Record<string, unknown>>;
            };
            return Array.isArray(reply?.segments) ? reply.segments : [];
        })
    );
    const out: DetectedSegment[] = [];
    for (const raw of results.flat()) {
        const start = Number(raw.start);
        const end = Number(raw.end);
        const category = String(raw.category) as DetectedCategory;
        const confidence = Number(raw.confidence ?? 0.7);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        if (!CATEGORIES.includes(category) || confidence < settings.minConfidence) continue;
        const snapped = snap({ start, end }, ctx.subtitles);
        if (snapped.end - snapped.start < 3) continue;
        out.push({ ...snapped, category, source: "llm", confidence, reason: String(raw.reason ?? "").slice(0, 40) });
    }
    return out;
}

// ---------------------------------------------------------------- merge & entry point

/** Union overlapping segments of the same category; keep the highest confidence/source info. */
function mergeSegments(segments: DetectedSegment[], duration: number): DetectedSegment[] {
    const out: DetectedSegment[] = [];
    for (const category of CATEGORIES) {
        const list = segments
            .filter((s) => s.category === category)
            .map((s) => ({ ...s, start: Math.max(0, s.start), end: duration ? Math.min(duration, s.end) : s.end }))
            .filter((s) => s.end - s.start >= 3)
            .sort((a, b) => a.start - b.start);
        for (const s of list) {
            const last = out.length && out[out.length - 1].category === category ? out[out.length - 1] : null;
            if (last && s.start <= last.end + 1) {
                last.end = Math.max(last.end, s.end);
                if (s.confidence > last.confidence) {
                    last.confidence = s.confidence;
                    last.source = s.source;
                    last.reason = s.reason;
                }
            } else {
                out.push({ ...s });
            }
        }
    }
    // never skip more than 60% of a video on AI guesses
    return out.filter((s) => !duration || s.end - s.start <= duration * 0.6).sort((a, b) => a.start - b.start);
}

export async function runDetection(
    bvid: string,
    cid: string,
    settings: AISettings,
    signal?: AbortSignal
): Promise<DetectionResult> {
    const ctx = await fetchVideoContext(bvid, cid, signal);
    const found: DetectedSegment[] = [];
    if (settings.freeSignals) {
        found.push(...fromChapters(ctx.chapters), ...fromDescription(ctx.desc, ctx.duration));
    }
    const useLLM = llmReady(settings) && !!ctx.subtitles;
    if (useLLM) found.push(...(await fromLLM(ctx, settings, signal)));
    return {
        segments: mergeSegments(found, ctx.duration),
        usedLLM: useLLM,
        hadSubtitles: !!ctx.subtitles,
        duration: ctx.duration,
    };
}

interface CacheEntry {
    v: number;
    time: number;
    usedLLM: boolean;
    result: DetectionResult;
}

export interface CachedDetection {
    result: DetectionResult | null;
    status: string;
}

const inFlight = new Map<string, Promise<CachedDetection>>();

function summarize(result: DetectionResult, ms: number | null, cached: boolean): string {
    const segs = result.segments.map((s) => `${s.category} ${s.start.toFixed(1)}-${s.end.toFixed(1)} (${s.source} ${s.confidence})`);
    return (
        `${cached ? "cache" : `ran ${((ms ?? 0) / 1000).toFixed(1)}s`}; subtitles=${result.hadSubtitles}; llm=${result.usedLLM}; ` +
        (segs.length ? `segments: ${segs.join(", ")}` : "no segments")
    );
}

/** Cached detection for the background segment pipeline. Never throws. */
export function detectSegmentsCached(bvid: string, cid: string): Promise<CachedDetection> {
    const key = `${AI_CACHE_PREFIX}${bvid}:${cid}`;
    const pending = inFlight.get(key);
    if (pending) return pending;

    const task = (async (): Promise<CachedDetection> => {
        const settings = await loadAISettings();
        if (!settings.freeSignals && !llmReady(settings)) return { result: null, status: "AI detection is off in settings" };

        const stored = (await chrome.storage.local.get(key))?.[key] as CacheEntry | undefined;
        // reuse the cache unless it was made without the LLM and the LLM is available now
        if (stored?.v === CACHE_VERSION && (stored.usedLLM || !llmReady(settings) || !stored.result.hadSubtitles)) {
            return { result: stored.result, status: summarize(stored.result, null, true) };
        }

        const startedAt = Date.now();
        try {
            const result = await runDetection(bvid, cid, settings);
            const entry: CacheEntry = { v: CACHE_VERSION, time: Date.now(), usedLLM: result.usedLLM, result };
            await chrome.storage.local.set({
                [key]: entry,
                [AI_LAST_RUN_KEY]: { bvid, cid, time: Date.now(), ms: Date.now() - startedAt, result },
            });
            return {
                result,
                status: summarize(result, Date.now() - startedAt, false) + (llmReady(settings) ? "" : "; LLM not configured"),
            };
        } catch (e) {
            await chrome.storage.local.set({
                [AI_LAST_RUN_KEY]: { bvid, cid, time: Date.now(), ms: Date.now() - startedAt, error: String(e) },
            });
            return { result: null, status: "error: " + String(e).slice(0, 200) };
        }
    })().finally(() => inFlight.delete(key));

    inFlight.set(key, task);
    return task;
}

export async function clearDetectionCache(): Promise<number> {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith(AI_CACHE_PREFIX));
    if (keys.length) await chrome.storage.local.remove(keys);
    return keys.length;
}

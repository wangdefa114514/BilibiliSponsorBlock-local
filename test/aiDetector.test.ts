/** @jest-environment node */
import { createHash } from "crypto";
import { runDetection } from "../src/ai/detector";
import { parseJSONLoose } from "../src/ai/llm";
import { AISettings } from "../src/ai/settings";
import { md5 } from "../src/ai/wbi";

const NAV = { code: 0, data: { wbi_img: { img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png", sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png" } } };

const SUBTITLES = [
    { from: 380, to: 383, content: "这剧情反转了" },
    { from: 393.82, to: 395.16, content: "既然说到看嘚瑟" },
    { from: 395.16, to: 397.12, content: "怎么少得了不烧心的零食呢" },
    { from: 490, to: 491.8, content: "京东包邮到家了" },
    { from: 495.32, to: 497.56, content: "感兴趣的朋友可以点击视频下方链接" },
    { from: 504.06, to: 505.02, content: "我们再回到正题" },
    { from: 505.02, to: 510, content: "董子大败对于欧洲而言" },
];

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function mockBilibili(options: { chapters?: unknown[]; desc?: string; llmReply?: string; llmRejectsJsonMode?: boolean }) {
    const calls: { url: string; body?: Record<string, unknown> }[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, body });
        if (url.includes("/x/web-interface/nav")) return json(NAV);
        if (url.includes("/x/web-interface/view")) {
            return json({ code: 0, data: { title: "测试视频", desc: options.desc ?? "", duration: 1211, pages: [{ cid: 42, page: 1, duration: 1211 }] } });
        }
        if (url.includes("/x/player/wbi/v2")) {
            return json({ code: 0, data: { view_points: options.chapters ?? [], subtitle: { subtitles: [{ lan: "ai-zh", subtitle_url: "//aisubtitle.hdslb.com/x.json" }] } } });
        }
        if (url.includes("aisubtitle.hdslb.com")) return json({ body: SUBTITLES });
        if (url.endsWith("/chat/completions")) {
            if (options.llmRejectsJsonMode && body?.response_format) return json({ error: "unsupported" }, 400);
            return json({ choices: [{ message: { content: options.llmReply ?? '{"segments":[]}' } }] });
        }
        throw new Error("unexpected fetch " + url);
    }) as typeof fetch;
    return calls;
}

const settings = (over: Partial<AISettings> = {}): AISettings => ({
    enabled: true, freeSignals: true, baseUrl: "https://llm.test/v1", apiKey: "k", model: "m", minConfidence: 0.6, ...over,
});

test("md5 与 Node crypto 一致（含中文）", () => {
    for (const text of ["", "abc", "中文测试 wbi", "a".repeat(1000)]) {
        expect(md5(text)).toBe(createHash("md5").update(text).digest("hex"));
    }
});

test("parseJSONLoose 能处理 <think> 和代码块", () => {
    expect(parseJSONLoose('<think>想一想</think>\n```json\n{"segments":[1]}\n```')).toEqual({ segments: [1] });
    expect(() => parseJSONLoose("没有 JSON")).toThrow();
});

test("播放器请求带 WBI 签名", async () => {
    const calls = mockBilibili({});
    await runDetection("BV1xx411c7mD", "42", settings({ enabled: false }));
    const player = calls.find((c) => c.url.includes("/x/player/wbi/v2"));
    expect(player?.url).toMatch(/wts=\d+&w_rid=[0-9a-f]{32}$/);
});

test("大模型结果对齐到字幕边界，低置信度被过滤；不支持 JSON 模式时自动重试", async () => {
    const reply =
        "```json\n" +
        JSON.stringify({
            segments: [
                { start: 394, end: 504, category: "sponsor", confidence: 0.93, reason: "带货" },
                { start: 380, end: 383, category: "sponsor", confidence: 0.3 },
            ],
        }) +
        "\n```";
    const calls = mockBilibili({ llmReply: reply, llmRejectsJsonMode: true });
    const result = await runDetection("BV1xx411c7mD", "42", settings({ freeSignals: false }));
    expect(result.usedLLM).toBe(true);
    expect(result.segments).toEqual([
        expect.objectContaining({ start: 393.82, end: 504.06, category: "sponsor", source: "llm" }),
    ]);
    expect(calls.filter((c) => c.url.endsWith("/chat/completions"))).toHaveLength(2);
});

test("免费信号：广告章节和简介时间戳，不调用大模型", async () => {
    const calls = mockBilibili({
        chapters: [{ from: 0, to: 393, content: "正片" }, { from: 393, to: 505, content: "恰饭时间" }],
        desc: "00:00 开场\n12:00 本期赞助商\n13:30 回到正题",
    });
    const result = await runDetection("BV1xx411c7mD", "42", settings({ enabled: false }));
    expect(result.usedLLM).toBe(false);
    expect(result.segments.map((s) => [s.start, s.end, s.source])).toEqual([
        [393, 505, "chapter"],
        [720, 810, "description"],
    ]);
    expect(calls.some((c) => c.url.endsWith("/chat/completions"))).toBe(false);
});

test("字幕明显长于视频时视为别的视频的字幕，丢弃", async () => {
    mockBilibili({});
    const original = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("aisubtitle.hdslb.com")) return json({ body: [{ from: 0, to: 5000, content: "别的视频" }] });
        return original(input, init);
    }) as typeof fetch;
    const result = await runDetection("BV1xx411c7mD", "42", settings());
    expect(result.hadSubtitles).toBe(false);
    expect(result.usedLLM).toBe(false);
});

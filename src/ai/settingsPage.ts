import { clearDetectionCache, DetectedSegment, runDetection } from "./detector";
import { AI_LAST_RUN_KEY, AISettings, llmReady, loadAISettings, saveAISettings } from "./settings";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);

function fmt(t: number): string {
    const m = Math.floor(t / 60);
    const s = Math.round(t % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}

function setMsg(id: string, text: string, kind: "ok" | "bad" | "" = "") {
    const el = $(id);
    el.textContent = text;
    el.className = "msg " + kind;
}

function readForm(): AISettings {
    return {
        enabled: input("enabled").checked,
        freeSignals: input("freeSignals").checked,
        baseUrl: input("baseUrl").value.trim(),
        apiKey: input("apiKey").value.trim(),
        model: input("model").value.trim(),
        minConfidence: Math.min(1, Math.max(0, Number(input("minConfidence").value) || 0)),
    };
}

async function fillForm() {
    const s = await loadAISettings();
    input("enabled").checked = s.enabled;
    input("freeSignals").checked = s.freeSignals;
    input("baseUrl").value = s.baseUrl;
    input("apiKey").value = s.apiKey;
    input("model").value = s.model;
    input("minConfidence").value = String(s.minConfidence);
}

async function ensureOriginPermission(baseUrl: string): Promise<boolean> {
    const origin = new URL(baseUrl).origin + "/*";
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return chrome.permissions.request({ origins: [origin] });
}

async function onSave() {
    const settings = readForm();
    try {
        if (settings.enabled) {
            if (!llmReady(settings)) {
                setMsg("saveMsg", "启用大模型需要填写 API 地址、Key 和模型名", "bad");
                return;
            }
            if (!(await ensureOriginPermission(settings.baseUrl))) {
                setMsg("saveMsg", "没有获得访问该 API 地址的权限，未保存", "bad");
                return;
            }
        }
        await saveAISettings(settings);
        setMsg("saveMsg", "已保存", "ok");
    } catch (e) {
        setMsg("saveMsg", "保存失败：" + String(e), "bad");
    }
}

function parseVideoInput(text: string): { bvid: string; page: number } | null {
    const bv = text.match(/BV[0-9A-Za-z]{10}/);
    if (!bv) return null;
    const p = Number(text.match(/[?&]p=(\d+)/)?.[1] ?? 1);
    return { bvid: bv[0], page: p };
}

async function cidForPage(bvid: string, page: number): Promise<string> {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { credentials: "include" });
    const j = await r.json();
    if (j.code !== 0) throw new Error(j.message);
    const p = (j.data.pages ?? []).find((x) => x.page === page) ?? j.data.pages?.[0];
    return String(p?.cid ?? j.data.cid);
}

function describe(segs: DetectedSegment[]): string {
    if (!segs.length) return "（无）";
    return segs.map((s) => `${s.category} ${fmt(s.start)}–${fmt(s.end)} [${s.source} ${s.confidence.toFixed(2)}] ${s.reason ?? ""}`).join("\n");
}

async function onTest() {
    const parsed = parseVideoInput(input("testVideo").value);
    if (!parsed) return setMsg("testMsg", "没找到 BV 号", "bad");
    const out = $("testOut");
    out.hidden = true;
    setMsg("testMsg", "识别中…");
    const started = Date.now();
    try {
        const cid = await cidForPage(parsed.bvid, parsed.page);
        const result = await runDetection(parsed.bvid, cid, readForm());
        setMsg(
            "testMsg",
            `完成，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒；字幕：${result.hadSubtitles ? "有" : "无"}；大模型：${result.usedLLM ? "已调用" : "未调用"}`,
            "ok"
        );
        out.textContent = describe(result.segments);
        out.hidden = false;
    } catch (e) {
        setMsg("testMsg", "失败：" + String(e), "bad");
    }
}

// ---------------------------------------------------------------- evaluation

interface Sample {
    bvid: string;
    cid: string;
    sponsor: Array<[number, number]>;
}

let stopRequested = false;

function overlap(a: [number, number], b: [number, number]): number {
    return Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]));
}

async function onEval() {
    const settings = readForm();
    if (!llmReady(settings)) return setMsg("evalMsg", "先在上面启用大模型并保存", "bad");
    const count = Math.min(60, Math.max(1, Number(input("evalCount").value) || 20));
    const samples: Sample[] = (await (await fetch(chrome.runtime.getURL("ai-eval-samples.json"))).json()).slice(0, count);

    stopRequested = false;
    $<HTMLButtonElement>("runEval").disabled = true;
    $<HTMLButtonElement>("stopEval").disabled = false;
    const tbody = $("evalTable").querySelector("tbody");
    tbody.innerHTML = "";
    $("evalTable").hidden = false;

    let done = 0, skipped = 0, labeled = 0, found = 0, extra = 0, startErr = 0, endErr = 0, predicted = 0;
    const render = () => {
        const recall = labeled ? (found / labeled) * 100 : 0;
        const precision = predicted ? ((predicted - extra) / predicted) * 100 : 0;
        $("evalSummary").innerHTML = [
            ["已评估视频", `${done}`],
            ["跳过（无字幕/不可见）", `${skipped}`],
            ["人工广告段被找到", `${found}/${labeled}（${recall.toFixed(0)}%）`],
            ["识别段与标注重合", `${predicted - extra}/${predicted}（${precision.toFixed(0)}%）`],
            ["起点平均误差", found ? `${(startErr / found).toFixed(1)} 秒` : "-"],
            ["终点平均误差", found ? `${(endErr / found).toFixed(1)} 秒` : "-"],
        ]
            .map(([k, v]) => `<div class="stat"><b>${v}</b>${k}</div>`)
            .join("");
    };

    for (const s of samples) {
        if (stopRequested) break;
        setMsg("evalMsg", `评估中 ${done + skipped + 1}/${samples.length}：${s.bvid}`);
        const row = document.createElement("tr");
        const labelText = s.sponsor.map((x) => `${fmt(x[0])}–${fmt(x[1])}`).join("<br>");
        try {
            const result = await runDetection(s.bvid, s.cid, settings);
            if (!result.hadSubtitles) {
                skipped++;
                row.innerHTML = `<td>${s.bvid}</td><td>${labelText}</td><td colspan="2">无字幕，跳过</td>`;
            } else {
                done++;
                const preds = result.segments.filter((x) => x.category === "sponsor");
                predicted += preds.length;
                const verdicts: string[] = [];
                for (const lab of s.sponsor) {
                    labeled++;
                    const best = preds
                        .map((p) => ({ p, ov: overlap(lab, [p.start, p.end]) }))
                        .sort((a, b) => b.ov - a.ov)[0];
                    if (best && best.ov >= 0.5 * (lab[1] - lab[0])) {
                        found++;
                        startErr += Math.abs(best.p.start - lab[0]);
                        endErr += Math.abs(best.p.end - lab[1]);
                        verdicts.push(`<span class="ok">找到</span>（起 ${(best.p.start - lab[0]).toFixed(0)}s，终 ${(best.p.end - lab[1]).toFixed(0)}s）`);
                    } else {
                        verdicts.push(`<span class="bad">漏掉</span>`);
                    }
                }
                const extras = preds.filter((p) => !s.sponsor.some((lab) => overlap(lab, [p.start, p.end]) > 0));
                extra += extras.length;
                if (extras.length) verdicts.push(`<span class="bad">多出 ${extras.length} 段</span>`);
                row.innerHTML = `<td><a href="https://www.bilibili.com/video/${s.bvid}" target="_blank">${s.bvid}</a></td><td>${labelText}</td><td>${describe(result.segments).replace(/\n/g, "<br>")}</td><td>${verdicts.join("<br>")}</td>`;
            }
        } catch (e) {
            skipped++;
            row.innerHTML = `<td>${s.bvid}</td><td>${labelText}</td><td colspan="2" class="bad">${String(e).slice(0, 120)}</td>`;
        }
        tbody.appendChild(row);
        render();
    }
    setMsg("evalMsg", stopRequested ? "已停止" : "评估完成", "ok");
    $<HTMLButtonElement>("runEval").disabled = false;
    $<HTMLButtonElement>("stopEval").disabled = true;
}

async function showLastRun() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const last = (await chrome.storage.local.get(AI_LAST_RUN_KEY))?.[AI_LAST_RUN_KEY] as any;
    if (!last) return;
    const head = `${new Date(last.time).toLocaleString()}  ${last.bvid} (cid ${last.cid})  用时 ${(last.ms / 1000).toFixed(1)} 秒`;
    $("lastRun").textContent = last.error
        ? `${head}\n失败：${last.error}`
        : `${head}\n字幕：${last.result.hadSubtitles ? "有" : "无"}；大模型：${last.result.usedLLM ? "已调用" : "未调用"}\n${describe(last.result.segments)}`;
}

document.addEventListener("DOMContentLoaded", () => {
    fillForm();
    showLastRun();
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes[AI_LAST_RUN_KEY]) showLastRun();
    });
    $<HTMLSelectElement>("preset").addEventListener("change", (e) => {
        const value = (e.target as HTMLSelectElement).value;
        if (!value) return;
        const [url, model] = value.split("|");
        input("baseUrl").value = url;
        input("model").value = model;
    });
    $("save").addEventListener("click", onSave);
    $("clearCache").addEventListener("click", async () => setMsg("saveMsg", `已清除 ${await clearDetectionCache()} 条缓存`, "ok"));
    $("runTest").addEventListener("click", onTest);
    $("runEval").addEventListener("click", onEval);
    $("stopEval").addEventListener("click", () => (stopRequested = true));
});

/** Fetches the public data the AI detector works from. Runs in extension contexts
 *  that hold the bilibili.com / hdslb.com host permissions (cookies are sent, so
 *  subtitles that need a logged-in user are returned too). */

import { signWbi } from "./wbi";

export interface SubtitleLine {
    from: number;
    to: number;
    content: string;
}

export interface Chapter {
    from: number;
    to: number;
    content: string;
}

export interface VideoContext {
    bvid: string;
    cid: string;
    title: string;
    desc: string;
    duration: number;
    chapters: Chapter[];
    subtitles: SubtitleLine[] | null;
    subtitleLang: string | null;
}

async function getJSON(url: string, withCookies: boolean, signal?: AbortSignal) {
    const response = await fetch(url, { credentials: withCookies ? "include" : "omit", signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.json();
}

function absoluteUrl(url: string): string {
    if (url.startsWith("//")) return "https:" + url;
    return url.replace(/^http:/, "https:");
}

export async function fetchVideoContext(bvid: string, cid: string, signal?: AbortSignal): Promise<VideoContext> {
    const view = await getJSON(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, true, signal);
    if (view.code !== 0) throw new Error(`view: ${view.message}`);
    const page = (view.data.pages ?? []).find((p) => String(p.cid) === String(cid));
    const duration = Number(page?.duration ?? view.data.duration ?? 0);

    // Signed endpoint: the unsigned /x/player/v2 sometimes hands back another video's AI subtitles.
    const query = await signWbi({ bvid, cid });
    const player = await getJSON(`https://api.bilibili.com/x/player/wbi/v2?${query}`, true, signal);
    if (player.code !== 0) throw new Error(`player: ${player.message}`);

    const chapters: Chapter[] = (player.data?.view_points ?? []).map((v) => ({
        from: Number(v.from),
        to: Number(v.to),
        content: String(v.content ?? ""),
    }));

    const tracks: Array<{ lan: string; subtitle_url: string }> = player.data?.subtitle?.subtitles ?? [];
    // Prefer uploader-provided Chinese subtitles, then Bilibili's AI Chinese track.
    const track =
        tracks.find((t) => /^zh/i.test(t.lan) && t.subtitle_url) ??
        tracks.find((t) => t.lan === "ai-zh" && t.subtitle_url) ??
        null;

    let subtitles: SubtitleLine[] | null = null;
    if (track) {
        const body = await getJSON(absoluteUrl(track.subtitle_url), false, signal);
        subtitles = (body.body ?? [])
            .map((line) => ({ from: Number(line.from), to: Number(line.to), content: String(line.content ?? "").trim() }))
            .filter((line) => line.content && Number.isFinite(line.from) && Number.isFinite(line.to));
        if (subtitles.length === 0) subtitles = null;
        // sanity check: a track that runs well past the video's end belongs to another video
        if (subtitles && duration && subtitles[subtitles.length - 1].to > duration + 10) subtitles = null;
    }

    return {
        bvid,
        cid: String(cid),
        title: String(view.data.title ?? ""),
        desc: String(view.data.desc ?? ""),
        duration,
        chapters,
        subtitles,
        subtitleLang: track?.lan ?? null,
    };
}

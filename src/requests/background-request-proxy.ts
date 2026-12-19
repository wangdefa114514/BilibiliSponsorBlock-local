import * as CompileConfig from "../../config.json";
import Config from "../config";
import { getEffectiveServers } from "../config/serverPreferences";
import { SERVER_ROUTER_STORAGE_KEY } from "../config/serverConfig";
import { readResponseText } from "./readResponseText";
import { objectToURI } from "../utils/";
import { ServerRouter } from "./serverRouter";
import type { ServerRouterState } from "./serverRouter";
import type { RequestClientOptions } from "./type/requestType";
import { FetchResponse } from "./type/requestType";

/** 后台 HTTP 传输：GET 数据编码为查询参数，其他方法使用 JSON 请求体。 */
export async function sendRealRequestToCustomServer(
    type: string,
    url: string,
    data: Record<string, unknown> | null = {},
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    clientOptions: RequestClientOptions = {}
): Promise<FetchResponse> {
    if (type.toLowerCase() === "get") {
        url = objectToURI(url, data, true);

        data = null;
    }

    const requestHeaders: Record<string, string> = {
        ...headers,
    };
    if (data) {
        requestHeaders["Content-Type"] = "application/json";
    }
    if (Object.keys(headers).length > 0) {
        requestHeaders["X-EXT-VERSION"] = chrome.runtime.getManifest().version;
    }

    const response = await fetch(url, {
        method: type,
        headers: requestHeaders,
        redirect: "follow",
        body: data ? JSON.stringify(data) : null,
        signal,
    });

    const retryAfter = response.headers.get("Retry-After");
    const retryHeader = retryAfter ? { retryAfter } : {};
    let responseText: string;
    if (clientOptions.maxResponseBytes !== undefined) {
        try {
            responseText = await readResponseText(response, clientOptions.maxResponseBytes);
        } catch (error) {
            if (signal?.aborted) throw error;
            // 保留已收到的 HTTP 状态；正文读取失败由路由的校验、重试和失败记录策略处理。
            return { responseText: "", status: response.status, ok: false, ...retryHeader };
        }
    } else {
        responseText = await response.text();
    }
    return { responseText, status: response.status, ok: response.ok, ...retryHeader };
}

async function getServerAddresses(): Promise<string[]> {
    await Config.ready;
    if (Config.config.testingServer) return [CompileConfig.testingServerAddress];

    const servers = getEffectiveServers();
    return [servers.primary, ...servers.mirrors];
}

export const serverRouter = new ServerRouter({
    getServerAddresses,
    executeRequest: (type, url, data, headers, signal, clientOptions) =>
        sendRealRequestToCustomServer(type, url, data, headers, signal, clientOptions),
    loadState: () =>
        new Promise((resolve) => {
            chrome.storage.local.get(SERVER_ROUTER_STORAGE_KEY, (items) => {
                resolve((items?.[SERVER_ROUTER_STORAGE_KEY] as ServerRouterState) ?? null);
            });
        }),
    saveState: (state) =>
        new Promise((resolve) => {
            chrome.storage.local.set({ [SERVER_ROUTER_STORAGE_KEY]: state }, resolve);
        }),
});

// ---- Local database mode -------------------------------------------------
// The official server was shut down (2026-12-04). Segment lookups are answered
// from the bundled archive in /localdb/<2 hex>.json; every other server call
// fails fast instead of waiting on a dead host.
const LOCAL_HASH_ENDPOINT = /^\/api\/(skipSegments|videoLabels)\/([0-9a-f]{4})(?:\?.*)?$/i;
type LocalShard = Record<string, Array<{ videoID: string; segments: Array<{ actionType: string; votes?: number; locked?: number }> }>>;
const localShardCache = new Map<string, Promise<LocalShard>>();

function loadLocalShard(shard: string): Promise<LocalShard> {
    let pending = localShardCache.get(shard);
    if (!pending) {
        pending = fetch(chrome.runtime.getURL(`localdb/${shard}.json`))
            .then((r) => (r.ok ? (r.json() as Promise<LocalShard>) : {}))
            .catch(() => ({}));
        localShardCache.set(shard, pending);
        // keep memory bounded: drop the oldest shard beyond 32
        if (localShardCache.size > 32) {
            localShardCache.delete(localShardCache.keys().next().value);
        }
    }
    return pending;
}

async function localAPI(type: string, endpoint: string): Promise<FetchResponse> {
    const match = type.toUpperCase() === "GET" ? LOCAL_HASH_ENDPOINT.exec(endpoint) : null;
    if (!match) {
        return { responseText: "Local database mode: server unavailable", status: 503, ok: false };
    }
    const prefix = match[2].toLowerCase();
    const shard = await loadLocalShard(prefix.slice(0, 2));
    let videos = shard[prefix] ?? [];
    if (match[1] === "videoLabels") {
        videos = videos
            .map((v) => ({
                ...v,
                // the label shown is segments[0]: put the best-supported full-video label first
                segments: v.segments
                    .filter((s) => s.actionType === "full")
                    .sort((a, b) => (b.locked ?? 0) - (a.locked ?? 0) || (b.votes ?? 0) - (a.votes ?? 0)),
            }))
            .filter((v) => v.segments.length > 0);
    }
    if (videos.length === 0) {
        return { responseText: "Not Found", status: 404, ok: false };
    }
    return { responseText: JSON.stringify(videos), status: 200, ok: true };
}

/**
 * All server calls go through here. In local mode only segment / label lookups are answered
 * (from the bundled database); the remaining parameters are kept for call-site compatibility.
 */
export async function callAPI(
    type: string,
    endpoint: string,
    /* eslint-disable @typescript-eslint/no-unused-vars */
    _extraRequestData: Record<string, unknown> = {},
    _skipServerCache: boolean = false,
    _headers: Record<string, string> = {},
    _clientOptions: RequestClientOptions = {}
    /* eslint-enable @typescript-eslint/no-unused-vars */
): Promise<FetchResponse> {
    return localAPI(type, endpoint);
}

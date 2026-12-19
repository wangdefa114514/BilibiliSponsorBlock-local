/** @jest-environment node */
import { callAPI, sendRealRequestToCustomServer } from "../src/requests/background-request-proxy";

jest.mock("../src/config", () => ({
    __esModule: true,
    default: {
        ready: Promise.resolve(),
        config: { serverPreferences: { primary: "https://primary.test", followOfficial: false, added: [], excludedIds: [] } },
    },
}));

beforeEach(() => {
    (global as unknown as { chrome: unknown }).chrome = {
        storage: { local: {
            get: (_key: string, callback: (value: object) => void) => callback({}),
            set: (_items: object, callback: () => void) => callback(),
        } },
        runtime: { getManifest: () => ({ version: "test" }) },
    };
});

test("所有接口沿用普通请求的重定向行为", async () => {
    const fetchMock = jest.fn().mockImplementation(async () => new Response("{}"));
    global.fetch = fetchMock;
    for (const endpoint of ["/api/ota", "/api/userInfo"]) {
        expect((await sendRealRequestToCustomServer("GET", "https://primary.test" + endpoint)).ok).toBe(true);
        expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][1].redirect).toBe("follow");
    }
});

test("响应大小限制由客户端选项控制，适用于任意接口", async () => {
    global.fetch = jest.fn().mockImplementation(async () => new Response("12345"));
    expect(await sendRealRequestToCustomServer("GET", "https://primary.test/api/userInfo", {}, {}, undefined, {
        maxResponseBytes: 4,
    })).toEqual({ ok: false, status: 200, responseText: "" });
    expect(await sendRealRequestToCustomServer("GET", "https://primary.test/api/ota")).toEqual({
        ok: true, status: 200, responseText: "12345",
    });
});

test("请求超时不会误报成响应大小错误", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("12345"));
    const controller = new AbortController(); controller.abort();
    await expect(sendRealRequestToCustomServer("GET", "https://primary.test/api/userInfo", {}, {}, controller.signal, {
        maxResponseBytes: 4,
    })).rejects.toThrow();
});

describe("本地数据库模式", () => {
    const shard = {
        abcd: [
            {
                videoID: "BV1xx411c7mD",
                segments: [
                    { segment: [10, 20], cid: "1", UUID: "u1", category: "sponsor", actionType: "skip", votes: 3, locked: 0 },
                    { segment: [0, 0], cid: "1", UUID: "u2", category: "selfpromo", actionType: "full", votes: 1, locked: 0 },
                    { segment: [0, 0], cid: "1", UUID: "u3", category: "sponsor", actionType: "full", votes: 9, locked: 0 },
                ],
            },
        ],
    };

    beforeEach(() => {
        (global as unknown as { chrome: { runtime: object } }).chrome.runtime = {
            getManifest: () => ({ version: "test" }),
            getURL: (path: string) => `chrome-extension://test/${path}`,
        };
    });

    test("片段查询从打包的分片文件读取，不访问服务器", async () => {
        const fetchMock = jest.fn().mockResolvedValue(new Response(JSON.stringify(shard)));
        global.fetch = fetchMock;
        const response = await callAPI("GET", "/api/skipSegments/abcd");
        expect(fetchMock).toHaveBeenCalledWith("chrome-extension://test/localdb/ab.json");
        expect(response.status).toBe(200);
        expect(JSON.parse(response.responseText)[0].segments).toHaveLength(3);
    });

    test("整视频标签只返回 full 片段，票数高的排在前面", async () => {
        // a different shard file (cd.json): shards are cached per file for the worker's lifetime
        global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({ cdef: shard.abcd })));
        const response = await callAPI("GET", "/api/videoLabels/cdef");
        const segments = JSON.parse(response.responseText)[0].segments;
        expect(segments.map((s) => s.UUID)).toEqual(["u3", "u2"]);
    });

    test("分片里没有的前缀返回 404", async () => {
        global.fetch = jest.fn().mockResolvedValue(new Response("{}"));
        expect((await callAPI("GET", "/api/skipSegments/ffff")).status).toBe(404);
    });

    test("其他接口立即失败，不发出网络请求", async () => {
        const fetchMock = jest.fn();
        global.fetch = fetchMock;
        const response = await callAPI("POST", "/api/skipSegments", { userID: "test" });
        expect(response).toMatchObject({ ok: false, status: 503 });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

test("Retry-After is returned to CID cooldown handling", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("busy", { status: 429, headers: { "Retry-After": "1200" } }));
    expect(await sendRealRequestToCustomServer("POST", "https://primary.test/api/cidReplacement")).toEqual({
        ok: false, status: 429, responseText: "busy", retryAfter: "1200",
    });
});

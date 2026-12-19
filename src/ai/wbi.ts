/** WBI request signing for api.bilibili.com (needed by /x/player/wbi/v2, which returns the
 *  correct subtitle track; the unsigned /x/player/v2 sometimes returns another video's AI subtitles). */

const MIXIN_KEY_TABLE = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
    13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
    44, 52,
];

// ---- MD5 (RFC 1321), UTF-8 input, hex output
export function md5(input: string): string {
    const bytes = new TextEncoder().encode(input);
    const len = bytes.length;
    const words = new Uint32Array((((len + 8) >>> 6) + 1) * 16);
    for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[len >> 2] |= 0x80 << ((len % 4) * 8);
    words[words.length - 2] = len * 8;
    words[words.length - 1] = Math.floor(len / 0x20000000);

    const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;

    for (let chunk = 0; chunk < words.length; chunk += 16) {
        let a = a0, b = b0, c = c0, d = d0;
        for (let i = 0; i < 64; i++) {
            let f: number, g: number;
            if (i < 16) { f = (b & c) | (~b & d); g = i; }
            else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
            else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
            else { f = c ^ (b | ~d); g = (7 * i) % 16; }
            const tmp = d;
            d = c;
            c = b;
            const sum = (a + f + K[i] + words[chunk + g]) >>> 0;
            const s = S[(i >> 4) * 4 + (i % 4)];
            b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0;
            a = tmp;
        }
        a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
    }
    return [a0, b0, c0, d0]
        .map((n) => Array.from({ length: 4 }, (_, i) => ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, "0")).join(""))
        .join("");
}

let cachedKey: { key: string; time: number } | null = null;

async function getMixinKey(): Promise<string> {
    if (cachedKey && Date.now() - cachedKey.time < 60 * 60 * 1000) return cachedKey.key;
    const nav = await (await fetch("https://api.bilibili.com/x/web-interface/nav", { credentials: "include" })).json();
    const img: string = nav?.data?.wbi_img?.img_url ?? "";
    const sub: string = nav?.data?.wbi_img?.sub_url ?? "";
    const name = (u: string) => u.slice(u.lastIndexOf("/") + 1).split(".")[0];
    const raw = name(img) + name(sub);
    if (raw.length < 64) throw new Error("wbi keys unavailable");
    const key = MIXIN_KEY_TABLE.map((i) => raw[i]).join("").slice(0, 32);
    cachedKey = { key, time: Date.now() };
    return key;
}

/** Returns the query string with wts and w_rid appended. */
export async function signWbi(params: Record<string, string | number>): Promise<string> {
    const key = await getMixinKey();
    const all: Record<string, string> = { ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) };
    all.wts = String(Math.floor(Date.now() / 1000));
    const query = Object.keys(all)
        .sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(all[k].replace(/[!'()*]/g, ""))}`)
        .join("&");
    return `${query}&w_rid=${md5(query + key)}`;
}

import Config from "../../config";
import { isCategoryEnabled } from "../../config/categoryConfig";
import { ActionType, NewVideoID, SponsorSourceType, SponsorTime, SponsorTimeHashedID } from "../../types";
import { detectSegmentsCached } from "../../ai/detector";
import { getVideoIDHash } from "../../utils/hash";
import { parseBvidAndCidFromVideoId } from "../../utils/videoIdUtils";
import { callAPI } from "../background-request-proxy";
import { FetchResponse, SegmentResponse } from "../type/requestType";
import { segmentsCache } from "./backgroundCache";

function getEnabledActionTypes(forceFullVideo = false): ActionType[] {
    const actionTypes = [ActionType.Skip, ActionType.Poi];
    if (Config.config.muteSegments) {
        actionTypes.push(ActionType.Mute);
    }
    if (Config.config.fullVideoSegments || forceFullVideo) {
        actionTypes.push(ActionType.Full);
    }
    return actionTypes;
}

async function fetchSegmentsByHash(
    hashPrefix: string,
    ignoreCache: boolean
): Promise<FetchResponse> {
    if (ignoreCache) {
        await segmentsCache.delete(hashPrefix);
    } else {
        const cachedData = await segmentsCache.get(hashPrefix, true);
        if (cachedData) {
            return cachedData;
        }
    }

    const response = await callAPI("GET", `/api/skipSegments/${hashPrefix}`, {}, ignoreCache);
    if (response.status == 200 || response.status == 404) {
        await segmentsCache.set(hashPrefix, response);
    }
    return response;
}

async function getSegmentsFromDatabase(
    videoID: NewVideoID,
    ignoreCache: boolean = false
): Promise<SegmentResponse> {
    const { bvId } = parseBvidAndCidFromVideoId(videoID);
    if (!bvId) {
        return { segments: null, status: 404 };
    }

    const categories: string[] = Config.config.categorySelections.filter(isCategoryEnabled).map((category) => category.name);
    const hashPrefix = (await getVideoIDHash(bvId)).slice(0, 4);
    const response = await fetchSegmentsByHash(hashPrefix, ignoreCache);

    const responseSegments: SegmentResponse = { segments: null, status: response.status };
    if (!response?.ok) {
        return responseSegments;
    }

    const allSegments: SponsorTimeHashedID[] = JSON.parse(response?.responseText);

    for (const segmentResponse of allSegments) {
        const segment = segmentResponse.segments
            ?.filter(
                (segment: SponsorTime) =>
                    getEnabledActionTypes().includes(segment.actionType) && categories.includes(segment.category)
            )
            ?.map((segment: SponsorTime) => ({
                ...segment,
                source: SponsorSourceType.Server,
            }))
            ?.sort((a: SponsorTime, b: SponsorTime) => a.segment[0] - b.segment[0]);

        if (bvId == segmentResponse.videoID) {
            responseSegments.segments = segment;
            responseSegments.rawSegments = segmentResponse.segments?.map(s => ({ ...s, source: SponsorSourceType.Server }));
        }
    }

    return responseSegments;
}

/** Local database first; when it has nothing for this part (cid), fall back to AI detection. */
export async function getSegmentsBackground(
    videoID: NewVideoID,
    ignoreCache: boolean = false
): Promise<SegmentResponse> {
    const response = await getSegmentsFromDatabase(videoID, ignoreCache);
    const { bvId, cid } = parseBvidAndCidFromVideoId(videoID);
    if (!bvId || !cid) return response; // thumbnails preload without a cid: database only

    const hasPartSegments = (response.rawSegments ?? []).some((s) => s.cid === cid && s.actionType !== ActionType.Full);
    if (hasPartSegments) return { ...response, aiStatus: "local database has segments for this part; AI skipped" };

    const { result: detection, status } = await detectSegmentsCached(bvId, cid);
    if (!detection || detection.segments.length === 0) return { ...response, aiStatus: status };

    const aiSegments: SponsorTime[] = detection.segments.map((s, i) => ({
        segment: [s.start, s.end],
        cid,
        UUID: `ai-${bvId}-${cid}-${i}-${s.category}` as SponsorTime["UUID"],
        locked: 0,
        category: s.category as SponsorTime["category"],
        actionType: ActionType.Skip,
        source: SponsorSourceType.Server,
        videoDuration: detection.duration,
    }));
    const categories: string[] = Config.config.categorySelections.filter(isCategoryEnabled).map((c) => c.name);
    const enabled = aiSegments.filter((s) => categories.includes(s.category));

    return {
        status: 200,
        segments: [...(response.segments ?? []), ...enabled].sort((a, b) => a.segment[0] - b.segment[0]),
        rawSegments: [...(response.rawSegments ?? []), ...aiSegments],
        aiStatus: status + (enabled.length < aiSegments.length ? `; ${aiSegments.length - enabled.length} hidden by category settings` : ""),
    };
}

/**
 * 消息查询公共原语：MsgApi 门面、转发与语音子模块共用——原生 `{ result, msgList }`
 * 解包 → 业务消息数组。
 */
import type { Logger } from "pino";
import { errorMessage, isKernelError } from "../../infra/index.js";
import type {
    GeneralCallResult,
    NodeIKernelMsgService,
    Peer,
    RawMessage,
} from "../../types/index.js";
import { unwrapResult } from "../result.js";

const NO_MORE_HISTORY = "no any more msg!";

function unwrapHistoryPage(
    method: string,
    raw: GeneralCallResult & { msgList?: RawMessage[] },
): RawMessage[] {
    if (raw.result !== 0 && raw.errMsg === NO_MORE_HISTORY) return [];
    unwrapResult(method, raw);
    return raw.msgList ?? [];
}

/** 按 msgId 批量拉取消息（get_msg / 精华消息 / ptt 转文字共用）。 */
export async function fetchMsgsByMsgId(
    service: NodeIKernelMsgService,
    target: Peer,
    ids: string[],
): Promise<RawMessage[]> {
    if (ids.length === 0) {
        return [];
    }
    const raw = await service.getMsgsByMsgId(target, ids);
    unwrapResult("getMsgsByMsgId", raw);
    return raw.msgList ?? [];
}

/** 按 msgSeq 直查单条消息（超近段历史反查兜底；服务无此方法时返回 undefined）。 */
export async function fetchSingleMsg(
    service: NodeIKernelMsgService,
    target: Peer,
    msgSeq: string,
): Promise<RawMessage | undefined> {
    if (service.getSingleMsg === undefined) {
        return undefined;
    }
    const raw = await service.getSingleMsg(target, msgSeq);
    unwrapResult("getSingleMsg", raw);
    return raw.msgList?.[0];
}

/**
 * 拉取历史消息（msgId 为空从最新拉；count 条，统一归一化为新→旧降序）。
 * QQNT 9.9.37-54395 中 getMsgs 第 4 参 queryOrder=true 为向历史方向拉取且返回 msgSeq 升序。
 */
export async function fetchMessages(
    service: NodeIKernelMsgService,
    target: Peer,
    opts: { count: number; msgId?: string },
): Promise<RawMessage[]> {
    const raw = await service.getMsgs(target, opts.msgId ?? "", opts.count, true);
    const list = unwrapHistoryPage("getMsgs", raw);
    if (list.length <= 1) {
        return list;
    }
    const firstSeq = Number(list[0]?.msgSeq);
    const lastSeq = Number(list.at(-1)?.msgSeq);
    if (Number.isFinite(firstSeq) && Number.isFinite(lastSeq) && firstSeq < lastSeq) {
        return [...list].reverse();
    }
    return list;
}

async function findLocalHistoryAnchor(
    service: NodeIKernelMsgService,
    target: Peer,
    before: number | undefined,
    logger: Pick<Logger, "debug"> | undefined,
): Promise<RawMessage | undefined> {
    if (before === undefined) return undefined;
    try {
        return await fetchSingleMsg(service, target, String(before));
    } catch (err) {
        // 序号在本地没有对应 msgId 时，仍可直接向 QQ 查询此区间。
        logger?.debug({ error: errorMessage(err), before }, "群历史游标不在本地消息库");
        return undefined;
    }
}

/** 群历史使用 QQ 序号，不把序号误作为本地 msgId。 */
export async function fetchGroupHistory(
    service: NodeIKernelMsgService,
    target: Peer,
    count: number,
    before: number | undefined,
    logger: Pick<Logger, "warn" | "debug"> | undefined,
): Promise<RawMessage[]> {
    const anchor = await findLocalHistoryAnchor(service, target, before, logger);
    const coldAnchor = before !== undefined && anchor === undefined;
    // QQNT can decline an anchor that is not itself a stored message (e.g. latest + 1).
    // Search the recent window for usable older rows while requesting its sequence range.
    const opts = {
        count: coldAnchor ? Math.max(100, count) : count,
        ...(anchor === undefined ? {} : { msgId: anchor.msgId }),
    };
    const local = await fetchMessages(service, target, opts);
    const messages = new Map<number, RawMessage>();
    let newest = 0;
    let oldest = Number.POSITIVE_INFINITY;
    const collect = (page: RawMessage[]): void => {
        for (const msg of page) {
            const seq = Number(msg.msgSeq);
            if (Number.isSafeInteger(seq) && seq > 0 && (before === undefined || seq < before)) {
                messages.set(seq, msg);
                newest = Math.max(newest, seq);
                oldest = Math.min(oldest, seq);
            }
        }
    };
    const needsBackfill = () => messages.size < count || newest - oldest + 1 > messages.size;
    collect(local);
    // 本机可以有足量旧记录，但不知道 QQ 上的最新序号。
    if (before === undefined && service.getAioFirstViewLatestMsgs !== undefined) {
        try {
            const raw = await service.getAioFirstViewLatestMsgs(target, count);
            collect(unwrapHistoryPage("getAioFirstViewLatestMsgs", raw));
        } catch (err) {
            logger?.warn({ error: errorMessage(err) }, "QQ 群首屏历史拉取失败");
        }
    }
    if ((coldAnchor || needsBackfill()) && service.getMsgsBySeqAndCount !== undefined) {
        try {
            const seq = before ?? newest;
            const raw = await service.getMsgsBySeqAndCount(target, String(seq), count, true, true);
            collect(unwrapHistoryPage("getMsgsBySeqAndCount", raw));
            // 原生读序号区间也会触发同步，补齐的数据可能在常规历史接口中可见。
            if (needsBackfill() && !coldAnchor) {
                collect(await fetchMessages(service, target, opts));
            }
            if (messages.size < count && oldest > 1 && Number.isFinite(oldest)) {
                const older = await service.getMsgsBySeqAndCount(
                    target,
                    String(oldest - 1),
                    count - messages.size,
                    true,
                    true,
                );
                collect(unwrapHistoryPage("getMsgsBySeqAndCount", older));
            }
        } catch (err) {
            if (!isKernelError(err) || err.code !== "NOT_FOUND") {
                if (messages.size === 0) throw err;
                logger?.warn({ error: errorMessage(err) }, "QQ 群历史补拉失败，返回可读记录");
            }
        }
    }
    logger?.debug({ before, count, local: local.length, combined: messages.size }, "QQ 群历史");
    return [...messages.entries()]
        .sort(([a], [b]) => b - a)
        .slice(0, count)
        .map(([, msg]) => msg);
}

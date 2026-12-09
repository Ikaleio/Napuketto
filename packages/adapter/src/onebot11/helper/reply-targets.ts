import { errorMessage, type Peer, type RawMessage } from "@napuketto/kernel";
import type { OneBotApi } from "../api/onebot-api.js";
import {
    isValidReplyRef,
    type ReceiveReply,
    type ReceiveTranslateContext,
    type ReplyTarget,
} from "./data.js";
import { messageSequence } from "./message-seq.js";

type ReplyDeps = Pick<OneBotApi, "logger" | "messageUnique" | "msgApi">;
const SEQ_LOOKUP_BATCH = 4;

async function lookupReplyRows<T>(
    query: () => Promise<T>,
    logger: ReplyDeps["logger"],
): Promise<T | undefined> {
    try {
        return await query();
    } catch (err) {
        logger?.debug({ error: errorMessage(err) }, "ob11: 原引用消息查询失败，保留可用序号");
        return undefined;
    }
}

/** replayMsgId 可能不是实际落库的 ID；有 QQ 序号时必须用同一会话的序号验证原消息。 */
export async function resolveReplyTargets(
    peer: Peer,
    replies: ReceiveReply[],
    deps: ReplyDeps,
    page: readonly RawMessage[] = [],
): Promise<ReceiveTranslateContext["resolveReply"]> {
    if (replies.length === 0) return undefined;
    const { messageUnique, msgApi, logger } = deps;
    const byId = new Map<string, ReplyTarget>();
    const bySeq = new Map<number, ReplyTarget>();
    const requestedIds = new Set<string>();
    const requestedSeqs = new Set<number>();

    for (const reply of replies) {
        const seq = messageSequence(reply.msgSeq).message_seq;
        if (seq !== undefined) requestedSeqs.add(seq);
        else if (isValidReplyRef(reply.messageId)) requestedIds.add(reply.messageId);
    }

    const register = (msg: RawMessage): void => {
        if (msg.chatType !== peer.chatType || msg.peerUid !== peer.peerUid) return;
        if (!isValidReplyRef(msg.msgId)) return;
        const seq = messageSequence(msg.msgSeq).message_seq;
        const forId = requestedIds.has(msg.msgId);
        const forSeq = seq !== undefined && requestedSeqs.has(seq);
        if (!forId && !forSeq) return;
        const target: ReplyTarget = {
            id: messageUnique.allocMessage(msg),
            ...(seq === undefined ? {} : { seq: String(seq) }),
        };
        if (forId) byId.set(msg.msgId, target);
        if (forSeq) bySeq.set(seq, target);
    };

    const resolved = (reply: ReceiveReply): ReplyTarget | undefined => {
        const seq = messageSequence(reply.msgSeq).message_seq;
        return seq === undefined ? byId.get(reply.messageId) : bySeq.get(seq);
    };

    for (const msg of page) register(msg);
    const missingIds = new Set<string>();
    for (const reply of replies) {
        if (resolved(reply) !== undefined) continue;
        const seq = messageSequence(reply.msgSeq).message_seq;
        const knownId =
            seq === undefined ? undefined : messageUnique.getMsgIdBySeq(peer, String(seq));
        const msgId = knownId ?? reply.messageId;
        if (isValidReplyRef(msgId)) missingIds.add(msgId);
    }
    if (missingIds.size > 0) {
        const rows = await lookupReplyRows(
            () => msgApi.fetchMsgsByMsgId(peer, [...missingIds]),
            logger,
        );
        for (const row of rows ?? []) register(row);
    }

    const missingSeqs = [...requestedSeqs].filter((seq) => !bySeq.has(seq));
    for (let i = 0; i < missingSeqs.length; i += SEQ_LOOKUP_BATCH) {
        const rows = await Promise.all(
            missingSeqs
                .slice(i, i + SEQ_LOOKUP_BATCH)
                .map((seq) =>
                    lookupReplyRows(() => msgApi.fetchSingleMsg(peer, String(seq)), logger),
                ),
        );
        for (const row of rows) if (row !== undefined) register(row);
    }

    if (missingSeqs.some((seq) => !bySeq.has(seq))) {
        const rows = await lookupReplyRows(() => msgApi.fetchMessages(peer, { count: 60 }), logger);
        for (const row of rows ?? []) register(row);
    }
    return resolved;
}

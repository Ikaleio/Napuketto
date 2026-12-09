/**
 * OB11 入站引用消息（reply）ID 解析与降级单测（Issue #240）。
 *
 * 覆盖真实链路（RawMessage → Ob11Enrichment.messageContext → toOb11MessageEvent → MessageUnique）：
 *  - replayMsgId="0" + sourceMsgIdInRecords（重启后未入 MessageUnique → 幂等分配且 get_msg 可反查）
 *  - 已登记消息被引用（复用既有 OB11 message_id，与原消息一致）
 *  - replayMsgId="0" + records 匹配（按 replayMsgSeq 定位）
 *  - 仅有 replayMsgSeq → 近段历史反查命中 / 失败时保留序号，不生成占位句柄
 *  - 彻底缺失有效 ID → array 与 CQ 字符串均不下发 id="0"
 *  - get_msg 返回含未登记引用的消息 → 同步幂等分配 OB11 message_id
 */
import type { Peer, RawElement, RawMessage } from "@napuketto/kernel";
import {
    ChatType,
    ElementType,
    MsgApi,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
} from "@napuketto/kernel";
import { describe, expect, it, vi } from "vitest";
import { createHistoryActions } from "../../src/onebot11/action/message/history.js";
import type { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { Ob11Enrichment } from "../../src/onebot11/enrichment.js";
import { toOb11MessageEvent } from "../../src/onebot11/helper/message-event.js";
import { MessageUnique, resolveMsgIdAndPeer } from "../../src/onebot11/helper/message-unique.js";
import type { OB11MessageInfo } from "../../src/onebot11/types/index.js";
import { stub } from "../internal/stub.js";

function makeGroupMsg(overrides: Partial<RawMessage> & { elements: RawElement[] }): RawMessage {
    return {
        msgId: "74100999",
        msgSeq: "200",
        msgTime: "1760000100",
        msgType: 2,
        chatType: ChatType.GROUP,
        peerUid: "661952433",
        peerUin: "661952433",
        senderUid: "u_sender",
        senderUin: "2248264185",
        peerName: "测试群",
        sendNickName: "凉溯",
        ...overrides,
    };
}

function makeEnrichment(opts?: {
    messageUnique?: MessageUnique;
    fetchMessages?: (peer: Peer, query?: { count?: number }) => Promise<RawMessage[]>;
    messages?: RawMessage[];
}) {
    const messageUnique = opts?.messageUnique ?? new MessageUnique();
    const fetchMessages = opts?.fetchMessages ?? vi.fn().mockResolvedValue([]);
    const messages = opts?.messages ?? [];
    const success = { result: 0, errMsg: "" };
    const service = stub<NodeIKernelMsgService>({
        sendMsg: async () => success,
        recallMsg: async () => success,
        getMsgs: async (peer, _id, count) => ({
            ...success,
            msgList: await fetchMessages(peer, { count }),
        }),
        getMsgsByMsgId: async (peer, ids) => ({
            ...success,
            msgList: messages.filter((m) => m.peerUid === peer.peerUid && ids.includes(m.msgId)),
        }),
        getSingleMsg: async (peer, seq) => ({
            ...success,
            msgList: messages.filter((m) => m.peerUid === peer.peerUid && m.msgSeq === seq),
        }),
    });
    const api = stub<OneBotApi>({
        messageUnique,
        msgApi: new MsgApi(stub<NodeIQQNTWrapperSession>({ getMsgService: () => service })),
        uidToUin: vi.fn().mockResolvedValue(new Map()),
        groupMemberRole: vi.fn().mockResolvedValue("member"),
    });
    return {
        api,
        messageUnique,
        enrichment: new Ob11Enrichment({ api }),
    };
}

describe("OB11 入站 reply ID 解析（Issue #240）", () => {
    it("replayMsgId=0 + sourceMsgIdInRecords（重启后未登记）→ 幂等分配 OB11 ID 且可被 get_msg 反查", async () => {
        const original = makeGroupMsg({ msgId: "74100001", msgSeq: "42", elements: [] });
        const { enrichment, messageUnique } = makeEnrichment({ messages: [original] });
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100001",
                        replayMsgSeq: "42",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "照这个画一张" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);

        expect(Array.isArray(event.message)).toBe(true);
        const segments = Array.isArray(event.message) ? event.message : [];
        const replySeg = segments.find((s) => s.type === "reply");
        expect(replySeg).toMatchObject({ data: { message_seq: 42 } });
        const replyId = replySeg?.type === "reply" ? String(replySeg.data.id) : "";
        expect(replyId).not.toBe("0");
        expect(Number(replyId)).toBeGreaterThan(0);

        // 下游调用 get_msg(replyId) 必须能反查到真实 NT msgId 与 peer
        expect(resolveMsgIdAndPeer(replyId, messageUnique)).toEqual({
            msgId: "74100001",
            peer: { chatType: ChatType.GROUP, peerUid: "661952433" },
        });
    });

    it("已登记过的被引用消息 → 复用既有 OB11 message_id", async () => {
        const messageUnique = new MessageUnique();
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "661952433" };
        const originalId = messageUnique.alloc("74100002", peer);
        const original = makeGroupMsg({ msgId: "74100002", msgSeq: "52", elements: [] });
        const { enrichment } = makeEnrichment({ messageUnique, messages: [original] });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100002",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "复读" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        expect(segments[0]).toEqual({
            type: "reply",
            data: { id: String(originalId), message_seq: 52 },
        });
    });

    it("replayMsgId=0 + records 按 replayMsgSeq 匹配 → 分配有效 OB11 ID", async () => {
        const originals = [
            makeGroupMsg({ msgId: "74100076", msgSeq: "76", elements: [] }),
            makeGroupMsg({ msgId: "74100077", msgSeq: "77", elements: [] }),
        ];
        const { enrichment, messageUnique } = makeEnrichment({ messages: originals });
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0", replayMsgSeq: "77" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "看这条" } },
            ],
            records: originals,
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];
        expect(segments[0]?.type).toBe("reply");
        const replyId = segments[0]?.type === "reply" ? String(segments[0].data.id) : "";
        expect(resolveMsgIdAndPeer(replyId, messageUnique).msgId).toBe("74100077");
    });

    it("仅有 replayMsgSeq 时通过近段历史反查 msgId 并幂等登记", async () => {
        const fetchMessages = vi
            .fn()
            .mockResolvedValue([makeGroupMsg({ msgId: "74100088", msgSeq: "88", elements: [] })]);
        const { enrichment, messageUnique } = makeEnrichment({ fetchMessages });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0", replayMsgSeq: "88" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "引用历史" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const segments = Array.isArray(event.message) ? event.message : [];

        expect(segments[0]).toMatchObject({ type: "reply", data: { message_seq: 88 } });
        const replyId = segments[0]?.type === "reply" ? String(segments[0].data.id) : "";
        expect(resolveMsgIdAndPeer(replyId, messageUnique).msgId).toBe("74100088");
    });

    it("引用反查失败时保留 QQ 序号，但不向消费者发无效句柄", async () => {
        const fetchMessages = vi.fn().mockRejectedValue(new Error("timeout"));
        const { enrichment, messageUnique } = makeEnrichment({ fetchMessages });

        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "74999999", replayMsgSeq: "88" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "正文保留" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const event = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        expect(event.message).toEqual([
            { type: "reply", data: { message_seq: 88 } },
            { type: "text", data: { text: "正文保留" } },
        ]);
        expect(event.raw_message).toBe("[CQ:reply,message_seq=88]正文保留");
    });

    it("彻底缺失有效 ID → array 与 string 格式均不下发 reply id=0", async () => {
        const { enrichment, messageUnique } = makeEnrichment();
        const msg = makeGroupMsg({
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: { replayMsgId: "0" },
                },
                { elementType: ElementType.TEXT, textElement: { content: "你好" } },
            ],
        });

        const ctx = await enrichment.messageContext(msg);
        const arrayEvent = toOb11MessageEvent(msg, "10000", messageUnique, "array", ctx);
        const stringEvent = toOb11MessageEvent(msg, "10000", messageUnique, "string", ctx);

        expect(arrayEvent.message).toEqual([{ type: "text", data: { text: "你好" } }]);
        expect(stringEvent.message).toBe("你好");
        expect(arrayEvent.raw_message).not.toContain("CQ:reply");
    });

    it("get_msg 返回含未登记引用的消息时，同步幂等分配 reply 的 OB11 ID", async () => {
        const messageUnique = new MessageUnique();
        const peer: Peer = { chatType: ChatType.GROUP, peerUid: "661952433" };
        const targetOb11Id = messageUnique.alloc("74100500", peer);
        const targetMsg = makeGroupMsg({
            msgId: "74100500",
            elements: [
                {
                    elementType: ElementType.REPLY,
                    replyElement: {
                        replayMsgId: "0",
                        sourceMsgIdInRecords: "74100499",
                    },
                },
                { elementType: ElementType.TEXT, textElement: { content: "二级引用" } },
            ],
        });
        const original = makeGroupMsg({ msgId: "74100499", msgSeq: "199", elements: [] });
        const { api } = makeEnrichment({ messageUnique, messages: [targetMsg, original] });

        const getMsgAction = createHistoryActions(api).find((a) => a.name === "get_msg");
        expect(getMsgAction).toBeDefined();
        const result = await getMsgAction?.handle({ message_id: targetOb11Id });
        expect(result?.status).toBe("ok");
        const info = result?.status === "ok" ? (result.data as OB11MessageInfo) : undefined;
        const replySeg = info?.message[0];
        expect(replySeg).toMatchObject({ type: "reply", data: { message_seq: 199 } });
        const replyId = replySeg?.type === "reply" ? String(replySeg.data.id) : "";
        expect(replyId).not.toBe("0");
        expect(await getMsgAction?.handle({ message_id: replyId })).toMatchObject({
            status: "ok",
            data: { message_seq: 199 },
        });
    });
});

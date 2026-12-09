/**
 * 消息转发域动作
 *
 * - send_group_forward_msg / send_private_forward_msg：messages 每项为
 *   node 元素 `{ type: "node", data: { id } }`——id 是此前 send_msg 返回的 OB11
 *   message_id。经 MessageUnique 反查源 msgId + peer，组装到目标 peer（群直通 /
 *   私聊 uinToUid）→ MsgApi.sendForwardMessage
 * - forward_group_single_msg / forward_friend_single_msg：message_id 反查
 *   源 msgId + peer；group_id/user_id 为目标 → MsgApi.forwardSingleMessage
 * - get_forward_msg：message_id / id → fetchForwardMessage（getMultiMsg）
 *   → 每条 toOb11MessageInfo → { messages }
 */

import { ChatType, errorMessage, kernelError, type Peer } from "@napuketto/kernel";
import { z } from "zod";
import type { OneBotApi } from "../../api/onebot-api.js";
import type { ForwardMediaContext } from "../../helper/media-index.js";
import { forwardSenderNeedsLookup, toOb11MessageInfo } from "../../helper/message-info.js";
import { type MessageUnique, resolveMsgIdAndPeer } from "../../helper/message-unique.js";
import type { OB11MessageInfo } from "../../types/index.js";
import {
    defineOb11Action,
    type Ob11Action,
    positiveIdSchema,
    resolveTargetPeer,
    resolveUid,
} from "../base-action.js";
import { MAX_FORWARD_NODES } from "../limits.js";

const forwardNodeSchema = z.object({
    type: z.literal("node").optional(),
    data: z
        .object({
            id: z.unknown().optional(),
            content: z.unknown().optional(),
        })
        .optional(),
});

const sendGroupForwardMsgSchema = z.object({
    group_id: positiveIdSchema,
    // 上界见 action/limits.ts
    messages: z.array(z.unknown()).max(MAX_FORWARD_NODES).default([]),
});

const sendPrivateForwardMsgSchema = z.object({
    user_id: positiveIdSchema,
    // 上界见 action/limits.ts
    messages: z.array(z.unknown()).max(MAX_FORWARD_NODES).default([]),
});

const forwardSingleMsgSchema = z.object({
    message_id: z.union([z.number(), z.string()]),
    group_id: positiveIdSchema.optional(),
    user_id: positiveIdSchema.optional(),
});

type ForwardSingleMsgPayload = z.infer<typeof forwardSingleMsgSchema>;

const getForwardMsgSchema = z.object({
    message_id: z.union([z.number(), z.string()]).optional(),
    id: z.union([z.number(), z.string()]).optional(),
});

/** 合并转发依赖（OneBotApi 视图，由装配方注入）。 */
type ForwardMsgDeps = Pick<OneBotApi, "msgApi" | "messageUnique" | "uinToUid">;

/** 解析 node 元素列表 → 源消息 (msgId, peer) 列表（id 反查，跳过无法解析的项）。 */
function resolveSourceMessages(
    messages: unknown[],
    unique: MessageUnique,
): Array<{ msgId: string; peer: Peer }> {
    const out: Array<{ msgId: string; peer: Peer }> = [];
    for (const raw of messages) {
        const parsed = forwardNodeSchema.safeParse(raw);
        if (parsed.success) {
            if (parsed.data.data?.content !== undefined) {
                throw kernelError("合并转发仅支持 node.data.id 引用", "INVALID_PARAM");
            }
            const id = parsed.data.data?.id;
            if (typeof id === "number" || typeof id === "string") {
                const msgId = unique.getMsgId(Number(id));
                if (msgId !== undefined) {
                    const peer = unique.getPeer(msgId);
                    if (peer !== undefined) {
                        out.push({ msgId, peer });
                    }
                }
            }
        }
    }
    return out;
}

/** 合并转发发送（群/私聊共用：解析源消息 → 发送 → 映射 message_id）。 */
async function sendForward(
    messages: unknown[],
    target: Peer,
    deps: ForwardMsgDeps,
): Promise<{ message_id: number }> {
    const sources = resolveSourceMessages(messages, deps.messageUnique);
    const [firstSource] = sources;
    if (firstSource === undefined) {
        throw kernelError("合并转发需要至少一条可解析的源消息（node.id）", "INVALID_PARAM");
    }
    const { msgId } = await deps.msgApi.sendForwardMessage(
        target,
        firstSource.peer,
        sources.map((s) => s.msgId),
    );
    return { message_id: deps.messageUnique.alloc(msgId, target) };
}

/** 单条转发共用实现：message_id 反查源消息 + 目标 Peer 解析 → forwardSingleMessage。 */
async function forwardSingleMsg(
    payload: ForwardSingleMsgPayload,
    deps: ForwardMsgDeps,
): Promise<null> {
    const { msgId, peer: sourcePeer } = resolveMsgIdAndPeer(payload.message_id, deps.messageUnique);
    const dstPeer = await resolveTargetPeer(payload, deps, "单条转发需要 group_id 或 user_id");
    await deps.msgApi.forwardSingleMessage(sourcePeer, [msgId], dstPeer);
    return null;
}

const MAX_FORWARD_DEPTH = 16;
const MAX_EXPANDED_NODES = 10_000;

async function readForward(
    api: OneBotApi,
    location: ForwardMediaContext,
    ancestors: Set<string>,
    budget: { nodes: number },
): Promise<OB11MessageInfo[]> {
    const { peer, rootMsgId, parentMsgId } = location;
    if (ancestors.has(parentMsgId) || ancestors.size >= MAX_FORWARD_DEPTH) {
        throw kernelError("转发记录嵌套过深或存在循环", "INVALID_PARAM");
    }
    const msgs = await api.msgApi.fetchForwardMessage(peer, parentMsgId, rootMsgId);
    budget.nodes -= msgs.length;
    if (budget.nodes < 0) throw kernelError("转发记录包含的消息过多", "INVALID_PARAM");
    const uids = new Set<string>();
    for (const msg of msgs) {
        if (forwardSenderNeedsLookup(msg) && msg.senderUid?.startsWith("u_")) {
            uids.add(msg.senderUid);
        }
    }
    const uidToUin =
        uids.size === 0
            ? undefined
            : await api.uidToUin([...uids]).catch((err: unknown) => {
                  api.logger?.debug(
                      { err: errorMessage(err) },
                      "ob11: 转发记录发送者 UID 转换失败",
                  );
                  return undefined;
              });
    const ctx = uidToUin === undefined ? {} : { uidToUin };
    const messages: OB11MessageInfo[] = [];
    ancestors.add(parentMsgId);
    try {
        for (const msg of msgs) {
            const info = toOb11MessageInfo(msg, api.messageUnique, ctx, location);
            let content: OB11MessageInfo[] | undefined;
            for (const segment of info.message) {
                if (segment.type === "forward") {
                    content ??= await readForward(
                        api,
                        { peer, rootMsgId, parentMsgId: msg.msgId },
                        ancestors,
                        budget,
                    );
                    segment.data.content = content;
                }
            }
            messages.push(info);
        }
    } finally {
        ancestors.delete(parentMsgId);
    }
    return messages;
}

/** 消息转发域动作工厂（合并转发 ×2 / get_forward_msg / 单条转发 ×2）。 */
export function createForwardActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "send_group_forward_msg",
            schema: sendGroupForwardMsgSchema,
            handle: async (payload) => {
                const target: Peer = {
                    chatType: ChatType.GROUP,
                    peerUid: String(payload.group_id),
                };
                return await sendForward(payload.messages, target, api);
            },
        }),
        defineOb11Action({
            name: "send_private_forward_msg",
            schema: sendPrivateForwardMsgSchema,
            handle: async (payload) => {
                const uid = await resolveUid(String(payload.user_id), api.uinToUid);
                const target: Peer = { chatType: ChatType.C2C, peerUid: uid };
                return await sendForward(payload.messages, target, api);
            },
        }),
        defineOb11Action({
            name: "get_forward_msg",
            schema: getForwardMsgSchema,
            handle: async (payload) => {
                const id = payload.message_id ?? payload.id;
                if (id === undefined) {
                    throw kernelError("get_forward_msg 需要 message_id 或 id", "INVALID_PARAM");
                }
                const byResId = api.messageUnique.resolveForward(String(id));
                const { msgId, peer } = byResId ?? resolveMsgIdAndPeer(id, api.messageUnique);
                return {
                    messages: await readForward(
                        api,
                        { peer, rootMsgId: msgId, parentMsgId: msgId },
                        new Set(),
                        { nodes: MAX_EXPANDED_NODES },
                    ),
                };
            },
        }),
        defineOb11Action({
            name: "forward_group_single_msg",
            schema: forwardSingleMsgSchema,
            handle: (payload) => forwardSingleMsg(payload, api),
        }),
        defineOb11Action({
            name: "forward_friend_single_msg",
            schema: forwardSingleMsgSchema,
            handle: (payload) => forwardSingleMsg(payload, api),
        }),
    ];
}

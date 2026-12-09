/**
 * OB11 消息信息翻译（RawMessage → OB11 消息信息结构）
 *
 * get_msg / get_group_msg_history / get_friend_msg_history 返回项用。
 * 纯函数：只读入参，不调 API、不读缓存。
 * 与 adapter.ts 的 toOb11MessageEvent（事件格式，带 self_id/post_type）是两套结构，不复用。
 */
import type { RawMessage } from "@napuketto/kernel";
import { ChatType, ElementType, toCanonicalElements } from "@napuketto/kernel";
import { senderNickname, toUnixSeconds } from "../../internal/domain/raw-message.js";
import { numericUin } from "../../internal/domain/uid-uin.js";
import type { OB11MessageInfo } from "../types/index.js";
import {
    applyReceiveContext,
    canonicalToCqMessage,
    canonicalToSegments,
    type ReceiveTranslateContext,
} from "./data.js";
import { type ForwardMediaContext, forwardImageUrl } from "./media-index.js";
import { messageSequence } from "./message-seq.js";
import type { MessageUnique } from "./message-unique.js";

const QQ_FORWARD_PLACEHOLDER_UIN = 1094950020;

/** 转发记录只在 QQ 未直接给出发送者 QQ 号时，尝试转换其 UID。 */
export function forwardSenderNeedsLookup(msg: RawMessage): boolean {
    const uin = numericUin(msg.senderUin ?? null);
    return uin === null || uin === 0 || uin === QQ_FORWARD_PLACEHOLDER_UIN;
}

/** RawMessage → OB11 消息信息（message_id 经 MessageUnique 映射）。
 * ctx（可选）：接收方向 ID 转换上下文（at uid→uin、reply NT msgId→OB11 id）。 */
export function toOb11MessageInfo(
    msg: RawMessage,
    unique: MessageUnique,
    ctx: ReceiveTranslateContext = {},
    forward?: ForwardMediaContext,
): OB11MessageInfo {
    const elements = applyReceiveContext(toCanonicalElements(msg, forward !== undefined), ctx);
    let userId = Number(msg.senderUin);
    if (forward !== undefined) {
        if (forwardSenderNeedsLookup(msg)) {
            userId = numericUin(ctx.uidToUin?.get(msg.senderUid) ?? null) || userId;
        }
        let index = 0;
        for (const element of elements) {
            if (element.type !== "image") continue;
            while (
                index < msg.elements.length &&
                msg.elements[index]?.elementType !== ElementType.PIC
            ) {
                index++;
            }
            const pic = msg.elements[index++]?.picElement;
            if (pic == null) continue;
            const url = forwardImageUrl(pic);
            if (url !== undefined) element.url = url;
        }
    }
    let messageType: "group" | "private" = "private";
    if (msg.chatType === ChatType.GROUP) {
        messageType = "group";
    }
    const info: OB11MessageInfo = {
        message_id: unique.allocMessage(msg, forward),
        ...messageSequence(msg.msgSeq),
        message_type: messageType,
        sender: {
            user_id: userId,
            nickname: senderNickname(msg),
        },
        time: toUnixSeconds(msg.msgTime),
        message: canonicalToSegments(elements),
        raw_message: canonicalToCqMessage(elements),
    };
    if (msg.chatType === ChatType.GROUP) {
        info.group_id = Number(msg.peerUid);
        const { sender } = info;
        // 发送者角色由调用方经 ctx 注入（GroupCache 查询在协议边界，翻译纯函数）
        sender.role = ctx.senderRole ?? "member";
        if (msg.sendMemberName != null) {
            sender.card = msg.sendMemberName;
        }
    } else {
        // 修复：user_id 应为发送者（senderUin），与消息事件一致。
        // 此前用 peerUin（会话对端）——机器人自己发的消息 user_id 会错成对端。
        info.user_id = userId;
        if (msg.chatType === ChatType.C2C_TEMP) {
            info.temp_source = 0;
        }
    }
    if (forward !== undefined) info.user_id = userId;
    return info;
}

/**
 * 群精华/荣誉域动作
 *
 * - set/delete_essence_msg：message_id → msgId + peer（MessageUnique 反查，
 *   需群消息）→ GroupApi.addGroupEssence / removeGroupEssence（共用实现）
 * - get_essence_msg_list：qun.qq.com digest_list web 接口 → msg_list，
 *   msg_content 映射 text/image 段
 * - get_group_honor_info：qun.qq.com honorlist web 接口；type 缺省 all
 */
import {
    ChatType,
    errorMessage,
    type GroupHonorWebInfo,
    kernelError,
    type Peer,
    WebHonorType,
} from "@napuketto/kernel";
import { z } from "zod";
import type { OneBotApi } from "../../api/onebot-api.js";
import { resolveMsgIdAndPeer } from "../../helper/message-unique.js";
import type { OB11MessageSegment } from "../../types/index.js";
import { defineOb11Action, type Ob11Action, positiveIdSchema } from "../base-action.js";

/** 文本段类型（msg_content.msg_type）。 */
const MSG_TYPE_TEXT = 1;
/** 图片段类型（msg_content.msg_type）。 */
const MSG_TYPE_IMAGE = 3;

/** 精华消息项 OB11 结构。 */
interface EssenceMsgInfo {
    msg_seq: number;
    msg_random: number;
    sender_id: number;
    sender_nick: string;
    operator_id: number;
    operator_nick: string;
    operator_time: number;
    message_id: number;
    content: OB11MessageSegment[];
}

const essenceTargetSchema = z.object({
    message_id: z.union([z.number(), z.string()]).optional(),
    group_id: positiveIdSchema.optional(),
    msg_seq: positiveIdSchema.optional(),
    msg_random: z.int().min(-0x80000000).max(0xffffffff).optional(),
});

/** set/delete 精华共用实现：群内消息句柄或 QQ 原生序号。 */
async function operateEssence(
    api: OneBotApi,
    payload: z.output<typeof essenceTargetSchema>,
    add: boolean,
): Promise<null> {
    const operate = (
        groupCode: string,
        target: Parameters<OneBotApi["groupApi"]["addGroupEssence"]>[1],
    ) =>
        add
            ? api.groupApi.addGroupEssence(groupCode, target)
            : api.groupApi.removeGroupEssence(groupCode, target);
    if (payload.message_id !== undefined) {
        const { msgId, peer } = resolveMsgIdAndPeer(payload.message_id, api.messageUnique);
        if (peer.chatType !== ChatType.GROUP)
            throw kernelError("精华消息仅支持群聊消息", "INVALID_PARAM");
        await operate(peer.peerUid, msgId);
        return null;
    }
    const { group_id, msg_seq } = payload;
    if (group_id === undefined || msg_seq === undefined) {
        throw kernelError("需要 message_id 或 group_id 和 msg_seq", "INVALID_PARAM");
    }
    const groupCode = String(group_id);
    let random = payload.msg_random;
    if (random === undefined && !add) {
        const items = await api.webApi.getEssenceMsgList(groupCode).catch((err: unknown) => {
            api.logger?.debug(
                { error: errorMessage(err) },
                "ob11: 精华列表查询失败，按序号查找消息",
            );
            return undefined;
        });
        random = items?.find((item) => item.msg_seq === msg_seq)?.msg_random;
    }
    if (random === undefined) {
        const msg = await api.msgApi.fetchSingleMsg(
            { chatType: ChatType.GROUP, peerUid: groupCode },
            String(msg_seq),
        );
        if (msg === undefined || Number(msg.msgSeq) !== msg_seq) {
            throw kernelError(`消息序号 ${msg_seq} 不存在`, "NOT_FOUND");
        }
        random = Number(msg.msgRandom ?? 0);
    }
    await operate(groupCode, { msgSeq: msg_seq, msgRandom: random });
    return null;
}

/** msg_content 项 → OB11 段（1=text 3=image，纯函数）。 */
function toSegment(part: {
    msg_type?: number;
    text?: string;
    image_url?: string;
}): OB11MessageSegment | null {
    if (part.msg_type === MSG_TYPE_TEXT) {
        return { type: "text", data: { text: part.text ?? "" } };
    }
    if (part.msg_type === MSG_TYPE_IMAGE) {
        return { type: "image", data: { file: part.image_url ?? "" } };
    }
    return null;
}

/** type 字符串 → WebHonorType（talkative/performer/legend/emotion/all，纯函数）。 */
function mapHonorType(raw: string | undefined): WebHonorType {
    if (raw === "talkative") {
        return WebHonorType.TALKATIVE;
    }
    if (raw === "performer") {
        return WebHonorType.PERFORMER;
    }
    if (raw === "legend") {
        return WebHonorType.LEGEND;
    }
    if (raw === "emotion") {
        return WebHonorType.EMOTION;
    }
    return WebHonorType.ALL;
}

/** 群精华/荣誉域动作工厂（set/delete_essence_msg / essence_msg_list / honor_info）。 */
export function createGroupEssenceActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "set_essence_msg",
            schema: essenceTargetSchema,
            handle: (payload) => operateEssence(api, payload, true),
        }),
        defineOb11Action({
            name: "delete_essence_msg",
            schema: essenceTargetSchema,
            handle: (payload) => operateEssence(api, payload, false),
        }),
        defineOb11Action({
            name: "get_essence_msg_list",
            schema: z.object({ group_id: positiveIdSchema }),
            handle: async (payload): Promise<EssenceMsgInfo[]> => {
                const peer: Peer = { chatType: ChatType.GROUP, peerUid: String(payload.group_id) };
                const list = await api.webApi.getEssenceMsgList(peer.peerUid);
                const out: EssenceMsgInfo[] = [];
                for (const item of list) {
                    const content: OB11MessageSegment[] = [];
                    for (const part of item.msg_content ?? []) {
                        const seg = toSegment(part);
                        if (seg !== null) {
                            content.push(seg);
                        }
                    }
                    const seq = item.msg_seq ?? 0;
                    const msgId = api.messageUnique.getMsgIdBySeq(peer, String(seq));
                    const messageId =
                        msgId === undefined ? undefined : api.messageUnique.getMessageId(msgId);
                    out.push({
                        msg_seq: seq,
                        msg_random: item.msg_random ?? 0,
                        sender_id: Number(item.sender_uin),
                        sender_nick: item.sender_nick ?? "",
                        operator_id: Number(item.add_digest_uin),
                        operator_nick: item.add_digest_nick ?? "",
                        operator_time: item.add_digest_time ?? 0,
                        message_id: messageId ?? 0,
                        content,
                    });
                }
                return out;
            },
        }),
        defineOb11Action({
            name: "get_group_honor_info",
            schema: z.object({
                group_id: positiveIdSchema,
                type: z.string().optional(),
            }),
            handle: (payload): Promise<GroupHonorWebInfo> =>
                api.webApi.getGroupHonorInfo(String(payload.group_id), mapHonorType(payload.type)),
        }),
    ];
}

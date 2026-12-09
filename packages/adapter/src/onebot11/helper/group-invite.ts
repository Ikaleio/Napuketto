import {
    ChatType,
    type GroupNotifyApi,
    type GroupRequestRef,
    isRecord,
    kernelError,
    type RawMessage,
} from "@napuketto/kernel";
import { toUnixSeconds } from "../../internal/domain/raw-message.js";
import type { OB11GroupRequestEvent } from "../event/index.js";

const FLAG_PREFIX = "invite:";
const MAX_INVITES = 512;
const QQ_ID = /^[1-9]\d{0,15}$/;
const INVITE_SEQ = /^[1-9]\d{0,19}$/;

interface InviteRef {
    groupCode: string;
    inviter: string;
    seq: string;
}

function isQqId(value: string | null | undefined): value is string {
    return value != null && QQ_ID.test(value) && Number.isSafeInteger(Number(value));
}

export function parseGroupInviteFlag(flag: string): InviteRef | undefined {
    if (!flag.startsWith(FLAG_PREFIX)) return undefined;
    const [groupCode, inviter, seq, extra] = flag.slice(FLAG_PREFIX.length).split(":", 4);
    if (
        !isQqId(groupCode) ||
        !isQqId(inviter) ||
        seq === undefined ||
        !INVITE_SEQ.test(seq) ||
        extra !== undefined
    ) {
        throw kernelError("群邀请标识无效", "INVALID_PARAM");
    }
    return { groupCode, inviter, seq };
}

export function groupInviteFlag(event: OB11GroupRequestEvent): string {
    return `${FLAG_PREFIX}${event.group_id}:${event.user_id}:${event.flag}`;
}

function cardUrl(bytes: string): URL | null {
    if (!bytes.includes("qun.invite")) return null;
    try {
        const card: unknown = JSON.parse(bytes);
        if (
            !isRecord(card) ||
            card["bizsrc"] !== "qun.invite" ||
            (card["app"] !== "com.tencent.tuwen.lua" && card["app"] !== "com.tencent.qun.invite")
        ) {
            return null;
        }
        const meta = card["meta"];
        const news = isRecord(meta) ? meta["news"] : undefined;
        const jump = isRecord(news) ? news["jumpUrl"] : undefined;
        return typeof jump === "string" ? URL.parse(jump) : null;
    } catch {
        return null;
    }
}

/** 群邀请卡必须由原生私聊发件人直接发给当前账号；永不打开卡片链接。 */
export function toOb11GroupCardInvite(
    msg: RawMessage,
    selfUin: string,
): OB11GroupRequestEvent | undefined {
    if (msg.chatType !== ChatType.C2C || !isQqId(msg.senderUin) || msg.senderUin === selfUin) {
        return undefined;
    }
    for (const element of msg.elements) {
        const bytes = element.arkElement?.bytesData;
        if (typeof bytes !== "string") continue;
        const url = cardUrl(bytes);
        if (
            url?.protocol !== "mqqapi:" ||
            url.host !== "group" ||
            url.pathname !== "/invite_join" ||
            url.username ||
            url.password
        ) {
            continue;
        }
        const params = url.searchParams;
        const groupCode = params.get("groupcode");
        const seq = params.get("msgseq");
        if (
            !isQqId(groupCode) ||
            seq === null ||
            !INVITE_SEQ.test(seq) ||
            params.get("senderuin") !== msg.senderUin ||
            params.get("receiveruin") !== selfUin
        ) {
            continue;
        }
        return {
            time: toUnixSeconds(msg.msgTime),
            self_id: Number(selfUin),
            post_type: "request",
            request_type: "group",
            sub_type: "invite",
            group_id: Number(groupCode),
            user_id: Number(msg.senderUin),
            comment: params.get("groupname") ?? "",
            flag: seq,
            doubt: false,
            request_kind: "invitation",
        };
    }
    return undefined;
}

interface InviteEntry {
    request: GroupRequestRef;
    inviter: string;
    state: "pending" | "handling" | "handled";
}

/** 同一邀请的卡片与通知共享一个处理状态；通知队列优先于私聊卡片的默认队列。 */
export class GroupInviteInbox {
    private readonly entries = new Map<string, InviteEntry>();

    record(event: OB11GroupRequestEvent, fromNotify: boolean): boolean {
        const groupCode = String(event.group_id);
        const key = `${groupCode}:${event.flag}`;
        const existing = this.entries.get(key);
        if (existing !== undefined) {
            if (fromNotify) existing.request.doubt = event.doubt;
            return false;
        }
        if (this.entries.size >= MAX_INVITES) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(key, {
            request: { groupCode, seq: event.flag, doubt: event.doubt, kind: "invitation" },
            inviter: String(event.user_id),
            state: "pending",
        });
        return true;
    }

    has(ref: InviteRef): boolean {
        return this.entry(ref) !== undefined;
    }

    async respond(
        ref: InviteRef,
        api: Pick<GroupNotifyApi, "respondToRequest">,
        approve: boolean,
        reason: string | undefined,
    ): Promise<void> {
        const entry = this.entry(ref);
        if (entry === undefined) throw kernelError("未找到该群邀请", "NOT_FOUND");
        if (entry.state !== "pending") throw kernelError("群邀请正在处理或已处理", "INVALID_STATE");
        entry.state = "handling";
        try {
            await api.respondToRequest(entry.request, approve, reason);
            entry.state = "handled";
        } finally {
            if (entry.state === "handling") entry.state = "pending";
        }
    }

    private entry(ref: InviteRef): InviteEntry | undefined {
        const entry = this.entries.get(`${ref.groupCode}:${ref.seq}`);
        return entry?.inviter === ref.inviter ? entry : undefined;
    }
}

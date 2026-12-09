import { isRecord } from "../infra/type-guards.js";

interface NoticeImage {
    id: string;
    width: number;
    height: number;
    url: string;
}

export interface GroupNotice {
    notice_id: string;
    sender_id: number;
    publish_time: number;
    message: { text: string; image: NoticeImage[]; images: NoticeImage[] };
    pinned: boolean;
    confirm_required: boolean;
    read_num?: number;
}

const namedEntities: Readonly<Record<string, string>> = {
    // QQ encodes ordinary spaces this way, not only literal non-breaking spaces.
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
};

/** QQ 返回 HTML 实体而不是 HTML 标签；一次替换防止把 &amp;lt; 二次解码。 */
function decodeNoticeText(text: string): string {
    return text.replace(
        /&(#(?:[xX][0-9a-fA-F]+|\d+)|nbsp|amp|lt|gt|quot|apos);/g,
        (entity, name: string) => {
            if (!name.startsWith("#")) return namedEntities[name] ?? entity;
            const hex = name[1]?.toLowerCase() === "x";
            const codePoint = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
            return codePoint > 0 &&
                codePoint <= 0x10ffff &&
                !(codePoint >= 0xd800 && codePoint <= 0xdfff)
                ? String.fromCodePoint(codePoint)
                : "\ufffd";
        },
    );
}

function integer(value: unknown): number | undefined {
    if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? value
        : undefined;
}

function flag(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    const number = integer(value);
    return number === undefined ? undefined : number === 1;
}

interface NoticeFlags {
    pinned: boolean | undefined;
    confirm: boolean | undefined;
    read: number | undefined;
}

function noticeFlags(item: Record<string, unknown>): NoticeFlags {
    const settings = isRecord(item["settings"]) ? item["settings"] : undefined;
    const instNoPinned = integer(settings?.["inst_no_pinned"]);
    return {
        pinned:
            instNoPinned === undefined
                ? (flag(item["pinned"]) ?? flag(settings?.["pinned"]))
                : instNoPinned === 0,
        confirm: flag(settings?.["confirm_required"]) ?? flag(item["confirm_required"]),
        read: integer(item["read_num"]),
    };
}

function readImages(pics: unknown): NoticeImage[] {
    const image: NoticeImage[] = [];
    if (!Array.isArray(pics)) return image;
    for (const pic of pics as unknown[]) {
        if (!isRecord(pic) || typeof pic["id"] !== "string" || !pic["id"]) continue;
        image.push({
            id: pic["id"],
            width: integer(pic["w"]) ?? 0,
            height: integer(pic["h"]) ?? 0,
            url: `https://gdynamic.qpic.cn/gdynamic/${encodeURIComponent(pic["id"])}/628`,
        });
    }
    return image;
}

function mergeFeeds(response: Record<string, unknown>) {
    const byId = new Map<string, { item?: Record<string, unknown>; flags: NoticeFlags }>();
    for (const list of [response["feeds"], response["inst"]]) {
        if (!Array.isArray(list)) continue;
        for (const item of list as unknown[]) {
            if (!isRecord(item) || typeof item["fid"] !== "string" || !item["fid"]) continue;
            const flags = noticeFlags(item);
            const entry = byId.get(item["fid"]);
            if (entry === undefined) {
                byId.set(item["fid"], { flags, ...(isRecord(item["msg"]) ? { item } : {}) });
            } else {
                entry.flags.pinned ??= flags.pinned;
                entry.flags.confirm ??= flags.confirm;
                entry.flags.read ??= flags.read;
                if (entry.item === undefined && isRecord(item["msg"])) entry.item = item;
            }
        }
    }
    return byId;
}

type ListedNotice = Omit<GroupNotice, "pinned"> & { pinned: boolean | undefined };

export function readGroupNotices(response: Record<string, unknown>): ListedNotice[] {
    const notices: ListedNotice[] = [];
    for (const [id, { item, flags }] of mergeFeeds(response)) {
        const msg = item?.["msg"];
        if (item === undefined || !isRecord(msg)) continue;
        const image = readImages(msg["pics"]);
        notices.push({
            notice_id: id,
            sender_id: integer(item["u"]) ?? 0,
            publish_time: integer(item["pubt"]) ?? 0,
            message: {
                text: typeof msg["text"] === "string" ? decodeNoticeText(msg["text"]) : "",
                image,
                images: image,
            },
            pinned: flags.pinned,
            confirm_required: flags.confirm ?? false,
            ...(flags.read === undefined ? {} : { read_num: flags.read }),
        });
    }
    return notices.sort((a, b) => b.publish_time - a.publish_time);
}

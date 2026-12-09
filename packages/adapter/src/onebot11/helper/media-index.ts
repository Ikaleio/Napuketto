import { basename } from "node:path";
import type { Peer, PicElement, RawElement, RawMessage } from "@napuketto/kernel";

export type MediaKind = "image" | "record";

export interface ForwardMediaContext {
    peer: Peer;
    rootMsgId: string;
    parentMsgId: string;
}

interface MediaLocation {
    peer: Peer;
    msgId: string;
    elementId?: string;
    forward?: ForwardMediaContext;
}

const MAX_MEDIA_KEYS = 8192;

export class Ob11MediaIndex {
    private readonly files = new Map<string, MediaLocation>();

    record(
        { chatType, peerUid, msgId, elements }: RawMessage,
        forward?: ForwardMediaContext,
    ): void {
        const peer = forward?.peer ?? { chatType, peerUid };
        for (const element of elements) {
            const { elementId } = element;
            const location = {
                peer,
                msgId,
                ...(elementId === undefined ? {} : { elementId }),
                ...(forward === undefined ? {} : { forward }),
            };
            for (const kind of forward === undefined ? NORMAL_MEDIA_KINDS : FORWARD_MEDIA_KINDS) {
                for (const file of mediaKeys(kind, element)) {
                    const key = `${kind}:${file}`;
                    this.files.delete(key);
                    this.files.set(key, location);
                }
            }
        }
        while (this.files.size > MAX_MEDIA_KEYS) {
            const oldest = this.files.keys().next();
            if (oldest.done) break;
            this.files.delete(oldest.value);
        }
    }

    find(kind: MediaKind, file: string): MediaLocation | undefined {
        return this.files.get(`${kind}:${mediaKey(file)}`);
    }
}

const NORMAL_MEDIA_KINDS = ["image", "record"] as const;
const FORWARD_MEDIA_KINDS = ["image"] as const;
const QQ_IMAGE_HOST = "https://gchat.qpic.cn";
const QQ_NT_IMAGE_HOST = "https://multimedia.nt.qq.com.cn";

/** NapCat 式解析原图路径；没有 NT rkey 时交给 QQ 原生下载，不签发空鉴权 URL。 */
export function forwardImageUrl(pic: PicElement): string | undefined {
    if (pic.picUrl) return pic.picUrl;
    if (pic.originImageUrl?.startsWith("/download?")) {
        const url = new URL(pic.originImageUrl, QQ_NT_IMAGE_HOST);
        return url.searchParams.get("rkey") ? url.href : undefined;
    }
    if (pic.originImageUrl?.startsWith("/gchatpic_new/")) {
        return new URL(pic.originImageUrl, QQ_IMAGE_HOST).href;
    }
    const md5 = pic.md5HexStr || pic.md5 || pic.fileName?.split(".", 1)[0];
    return md5 !== undefined && md5 !== null && /^[a-f\d]{32}$/i.test(md5)
        ? `${QQ_IMAGE_HOST}/gchatpic_new/0/0-0-${md5.toUpperCase()}/0`
        : undefined;
}

export function mediaKey(file: string): string {
    if (file.startsWith("https://") || file.startsWith("http://")) return file;
    const normalized = file.replaceAll("\\", "/");
    return /^[a-f0-9]{32}$/i.test(normalized) ||
        (process.platform === "win32" && normalized.includes("/"))
        ? normalized.toLowerCase()
        : normalized;
}

export function mediaKeys(kind: MediaKind, element: RawElement): string[] {
    if (kind === "image") {
        const pic = element.picElement;
        if (pic == null) return [];
        return normalizeKeys([
            pic.fileName,
            pic.picUrl,
            pic.fileUuid,
            pic.fileSubId,
            pic.md5,
            pic.md5HexStr,
            ...pathKeys(pic.sourcePath),
            ...pathKeys(pic.picPath),
        ]);
    }
    const ptt = element.pttElement;
    if (ptt == null) return [];
    return normalizeKeys([
        ptt.fileName,
        ptt.fileId?.toString(),
        ptt.fileUuid,
        ptt.fileSubId,
        ptt.md5,
        ptt.md5HexStr,
        ...pathKeys(ptt.filePath),
    ]);
}

function pathKeys(path: string | null | undefined): string[] {
    if (!path) return [];
    return [path, basename(path.replaceAll("\\", "/"))];
}

function normalizeKeys(values: readonly (string | undefined | null)[]): string[] {
    return values.filter((file): file is string => Boolean(file)).map(mediaKey);
}

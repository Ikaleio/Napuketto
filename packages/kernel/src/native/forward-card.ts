import { isRecord } from "../infra/index.js";
import type { RawElement } from "../types/index.js";
import { ElementType } from "../types/services/index.js";

interface ForwardCard {
    readonly resId?: string;
}

const EMBEDDED_CARD: ForwardCard = {};

/** QQ 的内层 ARK 可以只引用根合并记录中的条目，不再携带对外 resId。 */
export function parseForwardArk(bytes: unknown): ForwardCard | undefined {
    if (typeof bytes !== "string" || !bytes.includes("com.tencent.multimsg")) return undefined;
    try {
        const parsed: unknown = JSON.parse(bytes);
        if (!isRecord(parsed) || parsed["app"] !== "com.tencent.multimsg") return undefined;
        const meta = parsed["meta"];
        const detail = isRecord(meta) ? meta["detail"] : undefined;
        const resId = isRecord(detail) ? resourceId(detail["resid"]) : undefined;
        return resId === undefined ? EMBEDDED_CARD : { resId };
    } catch {
        return undefined;
    }
}

/** 与 NapCat 一样按子元素识别 native forward，不依赖其外层元素类型。 */
export function readForwardCard(element: RawElement): ForwardCard | undefined {
    const native = element.multiForwardMsgElement;
    const resId = resourceId(native?.resId);
    if (resId !== undefined) return { resId };
    return (
        parseForwardArk(element.arkElement?.bytesData) ??
        (native != null || element.elementType === ElementType.MULTI_FORWARD
            ? EMBEDDED_CARD
            : undefined)
    );
}

function resourceId(value: unknown): string | undefined {
    return typeof value === "string" ? value.trim() || undefined : undefined;
}

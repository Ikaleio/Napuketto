/**
 * OB11 `group_admin` 通知：群系统通知（GroupNotify type 8 / 12 / 13）翻译与跨源去重。
 *
 * 同一次任免可能既有群系统通知，又有 grayTip（TipGroupElement BLOCK / UNBLOCK）；两条
 * 源互不知晓，`GroupAdminEcho` 在短窗口内吞掉同群同成员同方向的第二次上报。窗口外或
 * 方向改变（set → unset → set）照常上报。
 */
import type { GroupAdminChange } from "../../internal/domain/group-admin-notify.js";
import { type RequestTranslateContext, toUin } from "../../internal/domain/uid-uin.js";
import type { OB11GroupAdminNoticeEvent } from "../event/index.js";

/** 跨源重复判定窗口。 */
const ECHO_WINDOW_MS = 60_000;
const ECHO_LIMIT = 512;

/** 管理员变更 → OB11 group_admin（成员 uin 不可解析时返回 null）。 */
export function toOb11GroupAdminNotice(
    change: GroupAdminChange,
    ctx: RequestTranslateContext,
    nowSec: number,
): OB11GroupAdminNoticeEvent | null {
    const userId = toUin(change.memberUid, ctx);
    if (userId <= 0) {
        return null;
    }
    return {
        time: change.timeSec === 0 ? nowSec : change.timeSec,
        self_id: Number(ctx.selfUin),
        post_type: "notice",
        notice_type: "group_admin",
        sub_type: change.isSet ? "set" : "unset",
        group_id: Number(change.groupCode),
        user_id: userId,
    };
}

/** group_admin 跨源去重（实例级，grayTip 与群系统通知两条路径共用）。 */
export class GroupAdminEcho {
    private readonly last = new Map<string, { subType: "set" | "unset"; atMs: number }>();

    /** 首次上报返回 true 并登记；窗口内同方向重复返回 false。 */
    claim(event: OB11GroupAdminNoticeEvent, nowMs: number = Date.now()): boolean {
        const key = `${event.group_id}:${event.user_id}`;
        const prev = this.last.get(key);
        if (
            prev !== undefined &&
            prev.subType === event.sub_type &&
            nowMs - prev.atMs < ECHO_WINDOW_MS
        ) {
            return false;
        }
        this.last.delete(key);
        if (this.last.size >= ECHO_LIMIT) {
            const oldest = this.last.keys().next();
            if (!oldest.done) {
                this.last.delete(oldest.value);
            }
        }
        this.last.set(key, { subType: event.sub_type, atMs: nowMs });
        return true;
    }
}

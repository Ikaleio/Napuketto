/**
 * 群系统通知中的管理员变更（OB11 `group_admin` / Milky `group_admin_change` 共用）。
 *
 * `Group/onGroupNotifiesUpdated` 每次推送的是整屏通知列表：新通知到达、doubt 队列刷新、
 * 登录后回填都会把旧条目原样再推一遍。只有「本进程首次见到」且「不早于订阅基准」的
 * 管理员变更才能上报，否则重启后会重放几天前的任免。
 *
 * 字段口径（与 NapCat 一致，尚无本仓真机样本，首次出现时打 info 日志供校准）：
 *  - type 8 = 设为管理员；12（通知被取消者）/ 13（通知其他管理员）= 取消管理员；
 *  - user1 = 角色变更的成员，user2 = 操作者；
 *  - seq = 微秒级 Unix 时间戳（群请求样本 `1796800008314517`）。seq 不是微秒时间戳时
 *    无法判定新旧，只靠进程内去重。
 */
import type { GroupNotify } from "@napuketto/kernel";
import { GroupNotifyMsgType } from "@napuketto/kernel";

/** 管理员变更通知的翻译中间态。 */
export interface GroupAdminChange {
    groupCode: string;
    seq: string;
    memberUid: string;
    /** 操作者 uid（通知未携带时缺省）。 */
    operatorUid?: string;
    isSet: boolean;
    /** 通知时间（Unix 秒，取自 seq；0 = 不可判定）。 */
    timeSec: number;
}

const GROUP_CODE = /^[1-9]\d*$/;
/** 2001-09 起的微秒时间戳都不小于此值；更小的 seq 不按时间解读。 */
const MIN_EPOCH_MICROS = 1e15;
const MICROS_PER_SEC = 1_000_000;
const SEEN_LIMIT = 512;

/** seq → Unix 秒（非微秒时间戳返回 0）。 */
export function groupNotifySeqSec(seq: string): number {
    const n = Number(seq);
    return Number.isSafeInteger(n) && n >= MIN_EPOCH_MICROS ? Math.floor(n / MICROS_PER_SEC) : 0;
}

/** 是否为管理员任免类通知（type 8 / 12 / 13）。 */
export function isGroupAdminNotify(notify: GroupNotify): boolean {
    return (
        notify.type === GroupNotifyMsgType.SET_ADMIN ||
        notify.type === GroupNotifyMsgType.CANCEL_ADMIN_NOTIFY_CANCELED ||
        notify.type === GroupNotifyMsgType.CANCEL_ADMIN_NOTIFY_ADMIN
    );
}

/** GroupNotify → 管理员变更（非任免类或缺群号 / seq / 成员 uid 返回 undefined）。 */
export function toGroupAdminChange(notify: GroupNotify): GroupAdminChange | undefined {
    if (!isGroupAdminNotify(notify)) {
        return undefined;
    }
    const groupCode = notify.group?.groupCode;
    const memberUid = notify.user1?.uid;
    const operatorUid = notify.user2?.uid;
    if (
        typeof groupCode !== "string" ||
        !GROUP_CODE.test(groupCode) ||
        typeof notify.seq !== "string" ||
        notify.seq === "" ||
        typeof memberUid !== "string" ||
        memberUid === ""
    ) {
        return undefined;
    }
    return {
        groupCode,
        seq: notify.seq,
        memberUid,
        ...(typeof operatorUid === "string" && operatorUid !== "" ? { operatorUid } : {}),
        isSet: notify.type === GroupNotifyMsgType.SET_ADMIN,
        timeSec: groupNotifySeqSec(notify.seq),
    };
}

/**
 * 管理员变更闸门：进程内按 `群号:seq:type` 去重 + 启动基准截断（实例级，跨重连保留）。
 * 首次见到的任免通知无论新旧都打一条 info 日志（字段口径校准样本）。
 */
export class GroupAdminNotifyGate {
    private readonly seen = new Set<string>();
    private baselineSec: number;
    private readonly logger: { info(obj: unknown, msg?: string): void } | undefined;

    constructor(baselineSec: number, logger?: { info(obj: unknown, msg?: string): void }) {
        this.baselineSec = baselineSec;
        this.logger = logger;
    }

    /** 刷新启动基准（pipeline subscribe 时调用）。 */
    markStartup(baselineSec: number): void {
        this.baselineSec = baselineSec;
    }

    /** 本批中首次出现且不早于基准的管理员变更（保持原顺序）。 */
    admit(notifies: readonly GroupNotify[], doubt: boolean): GroupAdminChange[] {
        const out: GroupAdminChange[] = [];
        for (const notify of notifies) {
            if (!isGroupAdminNotify(notify)) {
                continue;
            }
            const key = `${notify.group?.groupCode}:${notify.seq}:${notify.type}`;
            if (this.seen.has(key)) {
                continue;
            }
            this.remember(key);
            const change = toGroupAdminChange(notify);
            const live =
                change !== undefined &&
                (change.timeSec === 0 || change.timeSec >= this.baselineSec);
            this.logger?.info(
                {
                    type: notify.type,
                    seq: notify.seq,
                    status: notify.status,
                    actionTime: notify.actionTime,
                    groupCode: notify.group?.groupCode,
                    user1: notify.user1?.uid,
                    user2: notify.user2?.uid,
                    doubt,
                    live,
                },
                "群管理员任免通知",
            );
            if (change !== undefined && live) {
                out.push(change);
            }
        }
        return out;
    }

    private remember(key: string): void {
        if (this.seen.size >= SEEN_LIMIT) {
            const oldest = this.seen.values().next();
            if (!oldest.done) {
                this.seen.delete(oldest.value);
            }
        }
        this.seen.add(key);
    }
}

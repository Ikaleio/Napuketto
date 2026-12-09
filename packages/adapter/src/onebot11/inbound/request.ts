/**
 * OB11 inbound 请求域（自 event-pipeline.ts 拆出）
 *
 * 群系统通知 → group request（type 1=invite、5/7=add，只推未处理 KUNHANDLE）与
 * group_admin notice（type 8=set、12/13=unset，按 seq 去重 + 启动截断）；
 * 好友申请 → friend request（flag=reqTime）。uid→uin 在
 * 边界批量回填（enrichment，fail-soft 空 Map），翻译函数纯函数。通知载荷按
 * kernel GroupNotify 类型消费（原 unknown + 属性断言已消除）。
 *
 * 好友申请额外过两道闸（issue #122）：启动前历史积压 / 已读 / 已处理 / 自己发起
 * 的项直接丢弃，剩余项按 `${friendUid}:${reqTime}` 去重——否则「全量重放 →
 * 自动同意 → 再次全量重放」会成死循环。
 */
import type { GroupNotify, RawMessage } from "@napuketto/kernel";
import { BuddyReqDedup, processInboundBuddyReqs } from "../../internal/domain/buddy-req.js";
import { GroupAdminNotifyGate } from "../../internal/domain/group-admin-notify.js";
import { startupBaselineSec } from "../../internal/domain/startup-cutoff.js";
import {
    collectGroupNotifyUids,
    MS_TO_SEC,
    type RequestTranslateContext,
} from "../../internal/domain/uid-uin.js";
import { logEventFailure, truncRaw } from "../../internal/infra/log.js";
import type { Ob11EventPipelineDeps } from "../api/onebot-api.js";
import type { Ob11Enrichment } from "../enrichment.js";
import type { OB11GroupRequestEvent } from "../event/index.js";
import { type GroupAdminEcho, toOb11GroupAdminNotice } from "../helper/group-admin.js";
import { groupInviteFlag, toOb11GroupCardInvite } from "../helper/group-invite.js";
import { toOb11FriendRequestEvent, toOb11GroupRequestEvent } from "../helper/request.js";

/** 请求域处理装配参数（event-pipeline 注入；enrich / adminEcho 为共享实例）。 */
export type Ob11InboundRequestDeps = Ob11EventPipelineDeps & {
    enrich: Ob11Enrichment;
    adminEcho: GroupAdminEcho;
};

/** OB11 请求域处理器（群通知 / 好友申请的 uid 回填与广播）。 */
export class Ob11InboundRequest {
    private readonly deps: Ob11InboundRequestDeps;
    /** 已广播申请的 `${friendUid}:${reqTime}`（实例级，跨 reloadTransports 保留）。 */
    private readonly dedup = new BuddyReqDedup();
    /** 历史积压基准（订阅时刷新：重连后以此刻为界）。 */
    private baselineSec = startupBaselineSec();
    /** 管理员任免通知的去重与启动截断（实例级，跨 reloadTransports 保留）。 */
    private readonly adminGate: GroupAdminNotifyGate;

    constructor(deps: Ob11InboundRequestDeps) {
        this.deps = deps;
        this.adminGate = new GroupAdminNotifyGate(this.baselineSec, deps.logger);
    }

    /** 刷新启动基准（pipeline subscribe 时调用）。 */
    markStartup(): void {
        this.baselineSec = startupBaselineSec();
        this.adminGate.markStartup(this.baselineSec);
    }

    /** 群系统通知 → group request / group_admin 事件（批量 uidToUin 后翻译，纯函数）。 */
    async groupNotifies(doubt: boolean, notifies: readonly GroupNotify[]): Promise<void> {
        if (typeof doubt !== "boolean" || !Array.isArray(notifies)) {
            return;
        }
        const adminChanges = this.adminGate.admit(notifies, doubt);
        const ctx = await this.requestCtx(collectGroupNotifyUids(notifies));
        for (const notify of notifies) {
            const event = toOb11GroupRequestEvent(notify, ctx, doubt);
            if (event !== null) {
                this.broadcastGroupRequest(event, true);
            }
        }
        const nowSec = Math.floor(Date.now() / MS_TO_SEC);
        for (const change of adminChanges) {
            const notice = toOb11GroupAdminNotice(change, ctx, nowSec);
            if (notice !== null && this.deps.adminEcho.claim(notice)) {
                this.deps.broadcast(notice);
            }
        }
    }

    groupInviteCard(msg: RawMessage): void {
        const event = toOb11GroupCardInvite(msg, this.deps.selfUin);
        if (event !== undefined) this.broadcastGroupRequest(event, false);
    }

    private broadcastGroupRequest(event: OB11GroupRequestEvent, fromNotify: boolean): void {
        if (event.request_kind !== "invitation") {
            this.deps.broadcast(event);
        } else if (this.deps.api.groupInvites.record(event, fromNotify)) {
            this.deps.broadcast({ ...event, flag: groupInviteFlag(event) });
        }
    }

    /** 好友申请 → friend request 事件（防御收窄；未知形状 raw warn 校准）。 */
    buddyReqs(arg: unknown): void {
        // 回填/翻译失败只丢本批事件，不打断收链路
        this.broadcastBuddyReqs(arg).catch((err: unknown) =>
            logEventFailure(this.deps.logger, "ob11: friend request 翻译失败（整批丢弃）", err),
        );
    }

    /** 好友申请翻译派发（flag=reqTime；uid→uin 批量失败退空 Map）。 */
    private async broadcastBuddyReqs(arg: unknown): Promise<void> {
        // 四步守门：unreadNums=0 短路 → 收窄 → 可处理性过滤 → 去重（共享管线）
        const fresh = processInboundBuddyReqs(arg, {
            baselineSec: this.baselineSec,
            dedup: this.dedup,
            scope: "ob11",
            formatRaw: truncRaw,
            logger: this.deps.logger,
        });
        if (fresh.length === 0) {
            return;
        }
        const ctx = await this.requestCtx(
            fresh.map((r) => r.friendUid).filter((uid) => uid !== ""),
        );
        for (const req of fresh) {
            this.deps.broadcast(toOb11FriendRequestEvent(req, ctx));
        }
    }

    /** request 翻译上下文（uid→uin 批量；失败退空 Map 不阻塞上报）。 */
    private async requestCtx(uids: string[]): Promise<RequestTranslateContext> {
        return { selfUin: this.deps.selfUin, uidToUin: await this.deps.enrich.uidToUinMap(uids) };
    }
}

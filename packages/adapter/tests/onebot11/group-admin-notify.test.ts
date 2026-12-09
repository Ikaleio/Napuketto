import { setImmediate } from "node:timers/promises";
import {
    ChatType,
    ElementType,
    GrayTipSubType,
    type GroupApi,
    type GroupListener,
    type GroupNotify,
    GroupNotifyMsgStatus,
    GroupNotifyMsgType,
    isRecord,
    type MsgListener,
    NTEventChannel,
    type RawMessage,
    TipGroupElementType,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { Ob11EventPipeline } from "../../src/onebot11/event-pipeline.js";
import { stub } from "../internal/stub.js";

const self = { uin: "2176268065", uid: "u_bot", nickname: "Bot" };
const group = { groupCode: "1135823809", groupName: "群" };
const uins = new Map([
    ["u_vanilla", "3042822626"],
    ["u_owner", "2903000001"],
    ["u_former", "2903000002"],
    ["u_joiner", "2903000003"],
]);

/** 当前时刻的微秒级 seq（与原生群通知 seq 同口径）。 */
function liveSeq(offset = 0): string {
    return String(Date.now() * 1000 + offset);
}

function adminNotify(type: GroupNotifyMsgType, member: string, seq: string): GroupNotify {
    return {
        seq,
        type,
        status: GroupNotifyMsgStatus.KINIT,
        group,
        user1: { uid: member, nickName: "" },
        user2: { uid: "u_owner", nickName: "Ardashir2903" },
    };
}

function fixture() {
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self,
            groupApi: stub<GroupApi>({
                uidToUin: async (uids) =>
                    new Map(
                        uids.flatMap((uid) => (uins.has(uid) ? [[uid, uins.get(uid) ?? ""]] : [])),
                    ),
            }),
        }),
    );
    const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const groupChannel = new NTEventChannel<GroupListener, "Group">("Group");
    const events: unknown[] = [];
    const logs: unknown[] = [];
    const pipeline = new Ob11EventPipeline({
        selfUin: self.uin,
        api,
        msgChannel,
        groupChannel,
        broadcast: (event) => events.push(event),
        logger: { warn: () => undefined, debug: () => undefined, info: (obj) => logs.push(obj) },
    });
    pipeline.subscribe();
    return {
        pipeline,
        msgChannel,
        logs,
        async notify(notifies: GroupNotify[], doubt = false) {
            groupChannel.emit("Group/onGroupNotifiesUpdated", doubt, notifies);
            await setImmediate();
            await setImmediate();
        },
        admin: () => events.filter(isRecord).filter((e) => e["notice_type"] === "group_admin"),
        requests: () => events.filter(isRecord).filter((e) => e["post_type"] === "request"),
    };
}

it("type 8 → group_admin set（user1 为被设置者，时间取 seq），每条只打一次校准日志", async () => {
    const { pipeline, notify, admin, logs } = fixture();
    try {
        const seq = liveSeq();
        await notify([adminNotify(GroupNotifyMsgType.SET_ADMIN, "u_vanilla", seq)]);
        expect(admin()).toEqual([
            {
                time: Math.floor(Number(seq) / 1_000_000),
                self_id: Number(self.uin),
                post_type: "notice",
                notice_type: "group_admin",
                sub_type: "set",
                group_id: Number(group.groupCode),
                user_id: 3042822626,
            },
        ]);
        expect(logs).toMatchObject([
            {
                type: 8,
                seq,
                groupCode: group.groupCode,
                user1: "u_vanilla",
                user2: "u_owner",
                live: true,
            },
        ]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

it("type 12 / 13 → group_admin unset", async () => {
    const { pipeline, notify, admin } = fixture();
    try {
        await notify([
            adminNotify(GroupNotifyMsgType.CANCEL_ADMIN_NOTIFY_CANCELED, "u_vanilla", liveSeq()),
            adminNotify(GroupNotifyMsgType.CANCEL_ADMIN_NOTIFY_ADMIN, "u_former", liveSeq(1)),
        ]);
        expect(admin()).toMatchObject([
            { sub_type: "unset", user_id: 3042822626 },
            { sub_type: "unset", user_id: 2903000002 },
        ]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

it("同批非任免通知仍按请求上报；任免通知不产出请求", async () => {
    const { pipeline, notify, admin, requests } = fixture();
    try {
        await notify([
            {
                seq: liveSeq(),
                type: GroupNotifyMsgType.REQUEST_JOIN_NEED_ADMINI_STRATOR_PASS,
                status: GroupNotifyMsgStatus.KUNHANDLE,
                group,
                user1: { uid: "u_joiner", nickName: "" },
                postscript: "hi",
            },
            adminNotify(GroupNotifyMsgType.SET_ADMIN, "u_vanilla", liveSeq(1)),
        ]);
        expect(requests()).toMatchObject([
            { request_type: "group", sub_type: "add", user_id: 2903000003, comment: "hi" },
        ]);
        expect(admin()).toMatchObject([{ sub_type: "set", user_id: 3042822626 }]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

it("整屏重推（含 doubt 队列）不重复上报；启动前的旧任免不重放", async () => {
    const { pipeline, notify, admin, logs } = fixture();
    try {
        const promoted = adminNotify(GroupNotifyMsgType.SET_ADMIN, "u_vanilla", liveSeq());
        const stale = adminNotify(
            GroupNotifyMsgType.SET_ADMIN,
            "u_former",
            String((Date.now() - 86_400_000) * 1000),
        );
        await notify([promoted, stale]);
        await notify([{ ...promoted }, { ...stale }]);
        await notify([{ ...promoted }], true);
        expect(admin()).toMatchObject([{ sub_type: "set", user_id: 3042822626 }]);
        expect(logs).toMatchObject([{ live: true }, { live: false }]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

it("seq 不是微秒时间戳时无法截断，只按 seq 去重", async () => {
    const { pipeline, notify, admin } = fixture();
    try {
        const odd = adminNotify(GroupNotifyMsgType.SET_ADMIN, "u_vanilla", "42");
        await notify([odd]);
        await notify([{ ...odd }]);
        expect(admin()).toMatchObject([{ sub_type: "set", user_id: 3042822626 }]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

function blockGrayTip(type: TipGroupElementType, memberUid: string): RawMessage {
    return {
        msgId: `gt-${type}-${memberUid}`,
        msgSeq: "100",
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 5,
        chatType: ChatType.GROUP,
        peerUid: group.groupCode,
        peerUin: group.groupCode,
        senderUid: "",
        senderUin: "0",
        peerName: group.groupName,
        sendNickName: "",
        elements: [
            {
                elementType: ElementType.GRAY_TIP,
                grayTipElement: {
                    subElementType: GrayTipSubType.GROUP,
                    groupElement: { type, memberUid, adminUid: "u_owner" },
                },
            },
        ],
    };
}

it("grayTip 与群系统通知报同一次任免只上报一次；方向改变照常上报", async () => {
    const { pipeline, notify, msgChannel, admin } = fixture();
    try {
        await notify([adminNotify(GroupNotifyMsgType.SET_ADMIN, "u_vanilla", liveSeq())]);
        msgChannel.emit("Msg/onRecvMsg", [blockGrayTip(TipGroupElementType.BLOCK, "u_vanilla")]);
        await setImmediate();
        await setImmediate();
        msgChannel.emit("Msg/onRecvMsg", [blockGrayTip(TipGroupElementType.UNBLOCK, "u_vanilla")]);
        await setImmediate();
        await setImmediate();
        expect(admin()).toMatchObject([
            { sub_type: "set", user_id: 3042822626 },
            { sub_type: "unset", user_id: 3042822626 },
        ]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

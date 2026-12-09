import { setImmediate } from "node:timers/promises";
import {
    ChatType,
    ElementType,
    type GroupApi,
    type GroupListener,
    type GroupNotify,
    GroupNotifyApi,
    GroupNotifyMsgStatus,
    GroupNotifyMsgType,
    isRecord,
    type MsgApi,
    type MsgListener,
    type NodeIKernelGroupService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    NTGroupRequestOperateTypes,
    type RawMessage,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { Ob11EventPipeline } from "../../src/onebot11/event-pipeline.js";
import { stub } from "../internal/stub.js";

const self = { uin: "2176268065", uid: "u_bot", nickname: "Bot" };
const inviter = { uin: "3042822626", uid: "u_inviter", nickName: "Inviter" };
const group = { groupCode: "1135823809", groupName: "可爱妹妹避难所" };
const seq = "1796800008314517";
const flag = `invite:${group.groupCode}:${inviter.uin}:${seq}`;

function inviteMessage(sender = inviter.uin, receiver = self.uin): RawMessage {
    const query = new URLSearchParams({
        src_type: "internal",
        version: "1",
        groupcode: group.groupCode,
        msgseq: seq,
        groupname: group.groupName,
        senderuin: inviter.uin,
        receiveruin: receiver,
    });
    return {
        msgId: "dm-id",
        msgSeq: "2238",
        msgTime: String(Math.floor(Date.now() / 1000)),
        msgType: 11,
        chatType: ChatType.C2C,
        peerUid: inviter.uid,
        peerUin: sender,
        peerName: inviter.nickName,
        senderUid: inviter.uid,
        senderUin: sender,
        sendNickName: inviter.nickName,
        elements: [
            {
                elementType: ElementType.ARK,
                arkElement: {
                    bytesData: JSON.stringify({
                        app: "com.tencent.tuwen.lua",
                        bizsrc: "qun.invite",
                        meta: { news: { jumpUrl: `mqqapi://group/invite_join?${query}` } },
                    }),
                },
            },
        ],
    };
}

function fixture(history: RawMessage[] = [], notifies: GroupNotify[] = []) {
    const operations: Parameters<NodeIKernelGroupService["operateSysNotify"]>[] = [];
    const service = stub<NodeIKernelGroupService>({
        getSingleScreenNotifies: async (doubt) => ({
            result: 0,
            errMsg: "",
            notifies: doubt ? [] : notifies,
        }),
        operateSysNotify: async (...args) => {
            operations.push(args);
        },
    });
    const groupNotifyApi = new GroupNotifyApi(
        stub<NodeIQQNTWrapperSession>({ getGroupService: () => service }),
    );
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self,
            groupNotifyApi,
            msgApi: stub<MsgApi>({
                fetchMessages: async (peer) =>
                    peer.chatType === ChatType.C2C && peer.peerUid === inviter.uid ? history : [],
            }),
            groupApi: stub<GroupApi>({
                uidToUin: async () => new Map([[inviter.uid, inviter.uin]]),
                uinToUid: async (uids) =>
                    new Map(uids.includes(inviter.uin) ? [[inviter.uin, inviter.uid]] : []),
            }),
        }),
    );
    const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const groupChannel = new NTEventChannel<GroupListener, "Group">("Group");
    const events: unknown[] = [];
    const pipeline = new Ob11EventPipeline({
        selfUin: self.uin,
        api,
        msgChannel,
        groupChannel,
        broadcast: (event) => events.push(event),
    });
    const registry = createOb11ActionRegistry({ api });
    const action = registry.get("set_group_add_request");
    if (action === undefined) throw new Error("缺少 set_group_add_request 动作");
    return {
        operations,
        pipeline,
        msgChannel,
        groupChannel,
        requests: () => events.filter(isRecord).filter((e) => e["post_type"] === "request"),
        respond: (payload: unknown) => action.handle(payload),
    };
}

const nativeInvite: GroupNotify = {
    seq,
    group,
    type: GroupNotifyMsgType.INVITED_BY_MEMBER,
    status: GroupNotifyMsgStatus.KUNHANDLE,
    user1: { uid: self.uid, nickName: self.nickname },
    user2: inviter,
};

it.each(["card only", "card first", "notify first"])(
    "%s: emits one request with the inviter and approves the exact native invitation",
    async (order) => {
        const { operations, pipeline, msgChannel, groupChannel, requests, respond } = fixture();
        pipeline.subscribe();
        try {
            const card = inviteMessage();
            if (order === "notify first") {
                groupChannel.emit("Group/onGroupNotifiesUpdated", true, [nativeInvite]);
                await setImmediate();
            }
            msgChannel.emit("Msg/onRecvMsg", [card, card]);
            if (order === "card first") {
                groupChannel.emit("Group/onGroupNotifiesUpdated", true, [nativeInvite]);
            }
            await setImmediate();
            const pending = requests();
            expect(pending).toMatchObject([
                {
                    post_type: "request",
                    request_type: "group",
                    sub_type: "invite",
                    group_id: 1135823809,
                    user_id: 3042822626,
                    comment: group.groupName,
                    flag,
                },
            ]);
            expect(
                await respond({ flag: pending[0]?.["flag"], sub_type: "invite", approve: true }),
            ).toMatchObject({ status: "ok", retcode: 0 });
            expect(await respond({ flag, sub_type: "invite", approve: true })).toMatchObject({
                status: "failed",
                retcode: 106,
            });
            expect(operations).toEqual([
                [
                    order !== "card only",
                    {
                        operateType: NTGroupRequestOperateTypes.KAGREE,
                        targetMsg: {
                            seq,
                            type: GroupNotifyMsgType.INVITED_BY_MEMBER,
                            groupCode: group.groupCode,
                            postscript: " ",
                        },
                    },
                ],
            ]);
        } finally {
            pipeline.unsubscribeAll();
        }
    },
);

it("rejects forged or misaddressed cards without broadcasting or approving", async () => {
    const cards = [inviteMessage("3210000000"), inviteMessage(inviter.uin, "3210000000")];
    const { operations, pipeline, msgChannel, requests, respond } = fixture(cards);
    pipeline.subscribe();
    try {
        msgChannel.emit("Msg/onRecvMsg", cards);
        await setImmediate();
        expect(requests()).toEqual([]);
        expect(await respond({ flag, sub_type: "invite", approve: true })).toMatchObject({
            status: "failed",
            retcode: 102,
        });
        expect(operations).toEqual([]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

it("recovers an older invitation from the inviter’s DM before declining it", async () => {
    const { operations, respond } = fixture([inviteMessage()]);
    expect(await respond({ flag, sub_type: "invite", approve: false })).toMatchObject({
        status: "ok",
        retcode: 0,
    });
    expect(operations).toEqual([
        [
            false,
            {
                operateType: NTGroupRequestOperateTypes.KREFUSE,
                targetMsg: {
                    seq,
                    type: GroupNotifyMsgType.INVITED_BY_MEMBER,
                    groupCode: group.groupCode,
                    postscript: " ",
                },
            },
        ],
    ]);
});

it("does not turn an invitation of someone else into an invite to this account", async () => {
    const notify = {
        ...nativeInvite,
        type: GroupNotifyMsgType.INVITED_NEED_ADMINI_STRATOR_PASS,
        user1: inviter,
        user2: { uid: "u_other", nickName: "Other" },
    };
    const { pipeline, groupChannel, requests, respond, operations } = fixture([], [notify]);
    pipeline.subscribe();
    try {
        groupChannel.emit("Group/onGroupNotifiesUpdated", false, [notify]);
        await setImmediate();
        expect(requests()).toMatchObject([
            { flag: seq, sub_type: "add", request_kind: "invited_join_request" },
        ]);
        expect(await respond({ flag: seq, sub_type: "invite", approve: true })).toMatchObject({
            status: "failed",
            retcode: 102,
        });
        expect(operations).toEqual([]);
        expect(await respond({ flag: seq, sub_type: "add", approve: true })).toMatchObject({
            status: "ok",
            retcode: 0,
        });
        expect(operations).toMatchObject([
            [
                false,
                { targetMsg: { seq, type: GroupNotifyMsgType.INVITED_NEED_ADMINI_STRATOR_PASS } },
            ],
        ]);
    } finally {
        pipeline.unsubscribeAll();
    }
});

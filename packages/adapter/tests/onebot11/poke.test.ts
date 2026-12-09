import { setImmediate } from "node:timers/promises";
import {
    ChatType,
    type GeneralCallResult,
    GrayTipSubType,
    GroupApi,
    MsgApi,
    type MsgListener,
    type NodeIKernelGroupService,
    type NodeIKernelMsgService,
    type NodeIQQNTWrapperSession,
    NTEventChannel,
    type Peer,
    type RawMessage,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { Ob11EventPipeline } from "../../src/onebot11/event-pipeline.js";
import { stub } from "../internal/stub.js";

const self = { uin: "10001", uid: "u_self", nickname: "Bot" };
const friend = { uin: "20002", uid: "u_friend" };
const groupId = "880001";

function fixture(result: GeneralCallResult = { result: 0, errMsg: "" }) {
    const nudges: Array<{ peer: Peer; targetUin: string; peerUin: string }> = [];
    const unexpected = () => {
        throw new Error("戳一戳调用了不相关的内核方法");
    };
    const session = stub<NodeIQQNTWrapperSession>({
        getMsgService: () =>
            stub<NodeIKernelMsgService>({
                sendMsg: unexpected,
                recallMsg: unexpected,
                getMsgs: unexpected,
                getMsgsByMsgId: unexpected,
                sendNudge: async (peer, targetUin, peerUin) => {
                    nudges.push({ peer, targetUin, peerUin });
                    return result;
                },
            }),
        getGroupService: () =>
            stub<NodeIKernelGroupService>({
                getGroupList: unexpected,
                getGroupDetailInfo: unexpected,
                getAllMemberList: unexpected,
                getUidByUins: async (uins) => ({
                    errCode: 0,
                    errMsg: "",
                    uids: new Map(uins.includes(friend.uin) ? [[friend.uin, friend.uid]] : []),
                }),
            }),
    });
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            msgApi: new MsgApi(session),
            groupApi: new GroupApi(session),
            self,
        }),
    );
    const registry = createOb11ActionRegistry({ api });
    function action(name: string) {
        const found = registry.get(name);
        if (found === undefined) throw new Error(`缺少动作 ${name}`);
        return found;
    }
    return { action, nudges };
}

it.each([
    { name: "group_poke", params: { group_id: 880001, user_id: "20002" }, group: true },
    { name: "friend_poke", params: { user_id: 20002 }, group: false },
    { name: "send_poke", params: { group_id: "880001", user_id: 20002 }, group: true },
    { name: "send_poke", params: { user_id: "20002" }, group: false },
])("$name 按参数选取目标会话并返回空对象（group=$group）", async ({ name, params, group }) => {
    const { action, nudges } = fixture();
    expect(await action(name).websocketHandle(params, "poke")).toEqual({
        retcode: 0,
        status: "ok",
        data: {},
        message: "",
        echo: "poke",
    });
    expect(nudges).toEqual([
        {
            peer: {
                chatType: group ? ChatType.GROUP : ChatType.C2C,
                peerUid: group ? groupId : friend.uid,
                guildId: "",
            },
            targetUin: friend.uin,
            peerUin: group ? groupId : friend.uin,
        },
    ]);
});

it.each([
    { name: "group_poke", params: { user_id: 20002 } },
    { name: "friend_poke", params: { user_id: true } },
    { name: "friend_poke", params: { user_id: "9007199254740993" } },
    { name: "send_poke", params: { group_id: "0", user_id: 20002 } },
    { name: "send_poke", params: { group_id: 880001, user_id: "20002.5" } },
])("$name 校验失败不发送（$params）", async ({ name, params }) => {
    const { action, nudges } = fixture();
    expect(await action(name).handle(params)).toMatchObject({
        retcode: 400,
        status: "failed",
        data: null,
    });
    expect(nudges).toEqual([]);
});

it("戳一戳将原生发送失败映射为 OB11 失败响应", async () => {
    const { action } = fixture({ result: 1, errMsg: "permission denied" });
    expect(await action("group_poke").handle({ group_id: groupId, user_id: friend.uin })).toEqual({
        retcode: 101,
        status: "failed",
        data: null,
        message: "sendNudge 失败: permission denied",
    });
});

function pokeMessage(time: string, group: boolean, outgoing: boolean): RawMessage {
    const [actor, target] = outgoing ? [self, friend] : [friend, self];
    return stub<RawMessage>({
        msgId: outgoing ? "700002" : "700001",
        msgSeq: "0",
        msgTime: time,
        msgType: 5,
        chatType: group ? ChatType.GROUP : ChatType.C2C,
        peerUid: group ? groupId : friend.uid,
        peerUin: group ? groupId : "",
        senderUid: actor.uid,
        senderUin: actor.uin,
        elements: [
            {
                elementType: 8,
                grayTipElement: {
                    subElementType: GrayTipSubType.JSON,
                    jsonGrayTipElement: {
                        busiId: "1061",
                        jsonStr: JSON.stringify({
                            items: [
                                { type: "qq", uid: actor.uid },
                                { type: "nor", txt: "戳了戳" },
                                { type: "qq", uid: target.uid },
                            ],
                        }),
                    },
                },
            },
        ],
    });
}

it.each([true, false])("双方戳一戳均上报，同一事件跨回调去重（group=%s）", async (group) => {
    const msgChannel = new NTEventChannel<MsgListener, "Msg">("Msg");
    const events: unknown[] = [];
    const api = new OneBotApi(
        stub<OneBotApiOptions>({
            self,
            groupApi: stub<GroupApi>({
                uidToUin: async (uids) =>
                    new Map(uids.includes(friend.uid) ? [[friend.uid, friend.uin]] : []),
            }),
        }),
    );
    const pipeline = new Ob11EventPipeline({
        selfUin: self.uin,
        api,
        msgChannel,
        broadcast: (event) => events.push(event),
    });
    pipeline.subscribe();
    try {
        const time = String(Math.floor(Date.now() / 1000));
        const incoming = pokeMessage(time, group, false);
        const outgoing = pokeMessage(time, group, true);
        const base = {
            time: Number(time),
            self_id: 10001,
            post_type: "notice",
            notice_type: "notify",
            sub_type: "poke",
        };
        const expected = [
            {
                ...base,
                user_id: 20002,
                target_id: 10001,
                ...(group ? { group_id: 880001 } : { sender_id: 20002 }),
            },
            {
                ...base,
                target_id: 20002,
                ...(group
                    ? { group_id: 880001, user_id: 10001 }
                    : { user_id: 20002, sender_id: 10001 }),
            },
        ];

        msgChannel.emit("Msg/onRecvMsg", [incoming]);
        msgChannel.emit("Msg/onMsgInfoListUpdate", [{ ...outgoing, sendStatus: 3 }]);
        await setImmediate();
        expect(events).toEqual(expected);

        msgChannel.emit("Msg/onRecvMsg", [outgoing]);
        await setImmediate();
        expect(events).toEqual(expected);
    } finally {
        pipeline.unsubscribeAll();
    }
});

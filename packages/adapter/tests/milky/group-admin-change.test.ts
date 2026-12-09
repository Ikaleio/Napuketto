import {
    type FriendApi,
    type GroupApi,
    type GroupNotify,
    GroupNotifyMsgStatus,
    GroupNotifyMsgType,
    type MsgApi,
    type ProfileApi,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { MilkyApi, type MilkyApiOptions } from "../../src/milky/api.js";
import { MilkyEnrichment } from "../../src/milky/enrichment.js";
import { MessageSeqIndex } from "../../src/milky/helper/state/seq-index.js";
import { MilkyInboundRequest } from "../../src/milky/inbound/request.js";
import { stub } from "../internal/stub.js";

const uins = new Map([
    ["u_vanilla", "3042822626"],
    ["u_owner", "2903000001"],
]);

function adminNotify(type: GroupNotifyMsgType, seq: string): GroupNotify {
    return {
        seq,
        type,
        status: GroupNotifyMsgStatus.KINIT,
        group: { groupCode: "1135823809", groupName: "群" },
        user1: { uid: "u_vanilla", nickName: "香草" },
        user2: { uid: "u_owner", nickName: "Ardashir2903" },
    };
}

it("type 8 / 13 → group_admin_change（operator_id 取 user2），重推不重复", async () => {
    const seqIndex = new MessageSeqIndex();
    const api = new MilkyApi(
        stub<MilkyApiOptions>({
            msgApi: stub<MsgApi>({}),
            groupApi: stub<GroupApi>({
                uidToUin: async (list: string[]) =>
                    new Map(
                        list.flatMap((uid) => (uins.has(uid) ? [[uid, uins.get(uid) ?? ""]] : [])),
                    ),
            }),
            friendApi: stub<FriendApi>({}),
            profileApi: stub<ProfileApi>({}),
            self: { uin: "2176268065", nickname: "Bot", uid: "u_bot" },
        }),
        seqIndex,
    );
    const events: unknown[] = [];
    const request = new MilkyInboundRequest({
        api,
        seqIndex,
        broadcast: (event: unknown) => events.push(event),
        enrich: new MilkyEnrichment({ api }),
    });
    const setSeq = String(Date.now() * 1000);
    const set = adminNotify(GroupNotifyMsgType.SET_ADMIN, setSeq);
    const unset = adminNotify(
        GroupNotifyMsgType.CANCEL_ADMIN_NOTIFY_ADMIN,
        String(Date.now() * 1000 + 1),
    );
    await request.groupNotifies(false, [set]);
    await request.groupNotifies(false, [{ ...set }, unset]);
    expect(events).toEqual([
        {
            time: Math.floor(Number(setSeq) / 1_000_000),
            self_id: 2176268065,
            event_type: "group_admin_change",
            data: {
                group_id: 1135823809,
                user_id: 3042822626,
                operator_id: 2903000001,
                is_set: true,
            },
        },
        expect.objectContaining({
            event_type: "group_admin_change",
            data: {
                group_id: 1135823809,
                user_id: 3042822626,
                operator_id: 2903000001,
                is_set: false,
            },
        }),
    ]);
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    ChatType,
    type GroupApi,
    kernelError,
    type MsgApi,
    type RawMessage,
    type RichMediaApi,
    type WebApi,
} from "@napuketto/kernel";
import { expect, it } from "vitest";
import { createOb11ActionRegistry } from "../../src/onebot11/action/index.js";
import { OneBotApi, type OneBotApiOptions } from "../../src/onebot11/api/onebot-api.js";
import { stub } from "../internal/stub.js";

const group_id = 930047380;
const peer = { chatType: ChatType.GROUP, peerUid: String(group_id) };
const self = { uin: "10001", nickname: "Bot" };

function actions(opts: Partial<OneBotApiOptions>) {
    const api = new OneBotApi(stub<OneBotApiOptions>({ self, ...opts }));
    const registry = createOb11ActionRegistry({ api });
    return {
        api,
        call: (name: string, payload: unknown) => {
            const action = registry.get(name);
            if (action === undefined) throw new Error(`缺少动作 ${name}`);
            return action.handle(payload);
        },
    };
}

it("公告动作转换布尔参数，拒绝图片并透传 QQ 拒绝消息", async () => {
    const { call } = actions({
        webApi: stub<WebApi>({
            sendGroupNotice: async (group, text, options) => {
                expect(group).toBe(peer.peerUid);
                expect(text).toBe("公告");
                expect(options).toEqual({
                    pinned: 1,
                    confirm_required: 0,
                    is_show_edit_card: 1,
                    tip_window_type: 0,
                    type: 1,
                });
                return "new-fid";
            },
            deleteGroupNotice: async () => {
                throw kernelError("您没有权限", "PERMISSION_DENIED");
            },
        }),
    });
    expect(
        await call("_send_group_notice", { group_id, content: "公告", image: "" }),
    ).toMatchObject({
        retcode: 105,
        message: "images are not supported",
    });
    expect(
        await call("_send_group_notice", {
            group_id,
            content: "公告",
            pinned: true,
            confirm_required: false,
            is_show_edit_card: 1,
        }),
    ).toMatchObject({
        status: "ok",
        data: { notice_id: "new-fid" },
    });
    expect(await call("_del_group_notice", { group_id, notice_id: "new-fid" })).toEqual({
        status: "failed",
        retcode: 101,
        data: null,
        message: "您没有权限",
        wording: "您没有权限",
    });
});

it("精华按显式 random、列表里的 random、原生序号顺序解析，保留 message_id 调用", async () => {
    const operations: unknown[] = [];
    const { api, call } = actions({
        groupApi: stub<GroupApi>({
            addGroupEssence: async (...args) => {
                operations.push(["add", ...args]);
            },
            removeGroupEssence: async (...args) => {
                operations.push(["remove", ...args]);
            },
        }),
        msgApi: stub<MsgApi>({
            fetchSingleMsg: async (target, seq) => {
                expect(target).toEqual(peer);
                return seq === "20"
                    ? stub<RawMessage>({ msgSeq: seq, msgRandom: "88" })
                    : undefined;
            },
        }),
        webApi: stub<WebApi>({
            getEssenceMsgList: async () => [{ msg_seq: 19, msg_random: 31, msg_content: [] }],
        }),
    });
    const message_id = api.messageUnique.alloc("known-native-id", peer);
    for (const [action, params] of [
        ["set_essence_msg", { message_id }],
        ["set_essence_msg", { group_id, msg_seq: 18, msg_random: 0 }],
        ["set_essence_msg", { group_id, msg_seq: 20 }],
        ["delete_essence_msg", { group_id, msg_seq: 19 }],
        ["delete_essence_msg", { group_id, msg_seq: 20 }],
    ] as const) {
        expect(await call(action, params)).toMatchObject({ status: "ok", data: null });
    }
    expect(await call("set_essence_msg", { group_id, msg_seq: 99 })).toMatchObject({
        status: "failed",
        retcode: 102,
    });
    expect(operations).toEqual([
        ["add", peer.peerUid, "known-native-id"],
        ["add", peer.peerUid, { msgSeq: 18, msgRandom: 0 }],
        ["add", peer.peerUid, { msgSeq: 20, msgRandom: 88 }],
        ["remove", peer.peerUid, { msgSeq: 19, msgRandom: 31 }],
        ["remove", peer.peerUid, { msgSeq: 20, msgRandom: 88 }],
    ]);
});

it("群文件 base64 在上传前写入受控缓存，下载返回可读的导出副本", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ob11-group-files-"));
    const path = join(dir, "download.txt");
    const bytes = Buffer.from("QQ file\n");
    try {
        await writeFile(path, bytes);
        const { call } = actions({
            system: { mediaBaseDir: dir, cacheDir: join(dir, "cache") },
            richMediaApi: stub<RichMediaApi>({
                uploadGroupFile: async (groupCode, filePath, name, folder) => {
                    expect([groupCode, name, folder]).toEqual([
                        peer.peerUid,
                        "report.txt",
                        "folder",
                    ]);
                    expect(await readFile(filePath)).toEqual(bytes);
                    return "native-file";
                },
                downloadGroupFile: async (...args) => {
                    expect(args).toEqual([peer.peerUid, "native-file", "folder", bytes.length]);
                    return { path, name: "report.txt" };
                },
            }),
        });
        const file = `base64://${bytes.toString("base64")}`;
        expect(await call("upload_group_file", { group_id, file })).toMatchObject({ retcode: 105 });
        expect(
            await call("upload_group_file", {
                group_id,
                file,
                name: "report.txt",
                folder: "folder",
            }),
        ).toMatchObject({ status: "ok", data: { file_id: "native-file" } });
        const downloaded = await call("download_group_file", {
            group_id,
            file_id: "native-file",
            folder_id: "folder",
            max_size: bytes.length,
        });
        expect(downloaded).toMatchObject({
            status: "ok",
            data: { file_name: "report.txt", file_size: String(bytes.length) },
        });
        const data = downloaded.data;
        if (
            data === null ||
            typeof data !== "object" ||
            !("file" in data) ||
            typeof data.file !== "string"
        )
            throw new Error("缺少群文件导出路径");
        expect(data.file).not.toBe(path);
        expect(await readFile(data.file)).toEqual(bytes);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

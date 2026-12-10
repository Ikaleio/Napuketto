import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    ChatType,
    ElementType,
    hasFunctionProp,
    MsgApi,
    type NodeIKernelMsgService,
    type NodeIKernelRichMediaService,
    type NodeIQQNTWrapperSession,
    type Peer,
    type RawElement,
    type RawMessage,
    RichMediaApi,
} from "@napuketto/kernel";
import { describe, expect, it } from "vitest";
import { createForwardActions } from "../../src/onebot11/action/message/forward.js";
import { createMediaActions } from "../../src/onebot11/action/message/media.js";
import type { OneBotApi } from "../../src/onebot11/api/onebot-api.js";
import { toOb11MessageInfo } from "../../src/onebot11/helper/index.js";
import { MessageUnique } from "../../src/onebot11/helper/message-unique.js";
import { stub } from "../internal/stub.js";

function makeForwardMsg(msgId: string, resId: string): RawMessage {
    return {
        msgId,
        msgSeq: "244",
        msgTime: "1796533745",
        msgType: 11,
        chatType: ChatType.GROUP,
        peerUid: "1101729931",
        peerUin: "1101729931",
        peerName: "test-group",
        senderUid: "u_bot",
        senderUin: "3567141148",
        sendNickName: "bot",
        sendStatus: 2,
        elements: [
            {
                elementType: ElementType.ARK,
                arkElement: {
                    bytesData: JSON.stringify({
                        app: "com.tencent.multimsg",
                        desc: "[聊天记录]",
                        meta: {
                            detail: {
                                news: [{ text: "bot: hello" }],
                                resid: resId,
                                source: "群聊的聊天记录",
                                summary: "查看1条转发消息",
                            },
                        },
                    }),
                },
            },
        ],
    };
}

describe("OB11 合并转发 resId 映射与 get_forward_msg 联动", () => {
    it("toOb11MessageInfo 输出 forward 段并登记 resId，get_forward_msg 同时支持 resId 与 message_id", async () => {
        const unique = new MessageUnique();
        const fwdMsg = makeForwardMsg("7790270711841788091", "res_ob11_xyz");
        const info = toOb11MessageInfo(fwdMsg, unique);

        expect(info.message).toEqual([{ type: "forward", data: { id: "res_ob11_xyz" } }]);
        expect(unique.resolveForward("res_ob11_xyz")).toEqual({
            msgId: "7790270711841788091",
            peer: { chatType: ChatType.GROUP, peerUid: "1101729931" },
        });

        const fetchCalls: [Peer, string][] = [];
        const api = {
            messageUnique: unique,
            uinToUid: async () => new Map<string, string>(),
            msgApi: {
                fetchForwardMessage: async (peer: Peer, msgId: string) => {
                    fetchCalls.push([peer, msgId]);
                    return [
                        {
                            msgId: "child_1",
                            msgSeq: "1",
                            msgTime: "1796533700",
                            msgType: 2,
                            chatType: ChatType.GROUP,
                            peerUid: "1101729931",
                            peerUin: "1101729931",
                            peerName: "test-group",
                            senderUid: "u_bot",
                            senderUin: "3567141148",
                            sendNickName: "bot",
                            sendStatus: 2,
                            elements: [
                                {
                                    elementType: ElementType.TEXT,
                                    textElement: { content: "[QA] fwd source 1" },
                                },
                            ],
                        },
                    ];
                },
            },
        } as unknown as OneBotApi;

        const actions = createForwardActions(api);
        const getFwd = actions.find((a) => a.name === "get_forward_msg");
        expect(getFwd).toBeDefined();

        const byResId = await getFwd?.handle({ id: "res_ob11_xyz" });
        const byMsgId = await getFwd?.handle({ message_id: info.message_id });

        expect(fetchCalls).toEqual([
            [{ chatType: ChatType.GROUP, peerUid: "1101729931" }, "7790270711841788091"],
            [{ chatType: ChatType.GROUP, peerUid: "1101729931" }, "7790270711841788091"],
        ]);
        expect(byResId).toMatchObject({
            status: "ok",
            retcode: 0,
            data: {
                messages: [{ message: [{ type: "text", data: { text: "[QA] fwd source 1" } }] }],
            },
        });
        expect(byMsgId).toMatchObject({
            status: "ok",
            retcode: 0,
            data: {
                messages: [{ message: [{ type: "text", data: { text: "[QA] fwd source 1" } }] }],
            },
        });
    });
});

const nativeEmbeddedCard: RawElement = {
    elementType: 0,
    multiForwardMsgElement: { resId: "", fileName: "InnerItems", xmlContent: "" },
};

it.each([
    {
        label: "原生子元素无 resId，且 elementType 不是 MULTI_FORWARD",
        msgType: 11,
        elements: [nativeEmbeddedCard],
        wireId: "inner",
    },
    {
        label: "只带 MULTI_FORWARD 类型",
        msgType: 11,
        elements: [{ elementType: ElementType.MULTI_FORWARD }],
        wireId: "inner",
    },
    {
        label: "ARK 内层卡片缺少 resId",
        msgType: 11,
        elements: makeForwardMsg("inner", "").elements,
        wireId: "inner",
    },
    {
        label: "原生与 ARK 同时存在，优先使用真正的 resId",
        msgType: 11,
        elements: [nativeEmbeddedCard, ...makeForwardMsg("inner", "inner-res").elements],
        wireId: "inner-res",
    },
    {
        label: "仅记录 msgType 标识为合并转发，未返回元素",
        msgType: 8,
        elements: [],
        wireId: "inner",
    },
])("一次展开内层转发并导出图片：$label", async ({ elements, msgType, wireId }) => {
    const dir = await mkdtemp(join(tmpdir(), "ob11-forward-"));
    try {
        const fileName = "native-only.png";
        const source = join(dir, fileName);
        const root = makeForwardMsg("root", "outer-res");
        const placeholder = { peerUid: "284840486", peerUin: "284840486" };
        const inner = {
            ...makeForwardMsg("inner", "inner-res"),
            ...placeholder,
            senderUin: "1094950020",
            senderUid: "u_author",
            sendNickName: "Inner Author",
            msgType,
            elements,
        };
        const image: RawMessage = {
            ...inner,
            msgId: "image",
            msgType: 2,
            senderUin: "1094950020",
            senderUid: "",
            sendNickName: "Display Name Only",
            elements: [
                {
                    elementType: ElementType.PIC,
                    elementId: "image-element",
                    picElement: {
                        fileName,
                        originImageUrl: "/download?appid=1407&fileid=needs-auth",
                        sourcePath: source,
                    },
                },
                {
                    elementType: ElementType.PIC,
                    elementId: "signed-element",
                    picElement: {
                        fileName: "signed.jpg",
                        originImageUrl: "/download?appid=1407&fileid=signed&rkey=from-qq",
                    },
                },
                {
                    elementType: ElementType.PIC,
                    elementId: "unsigned-element",
                    picElement: {
                        fileName: "deadbeefdeadbeefdeadbeefdeadbeef.jpg",
                        originImageUrl: "/download?appid=1407&fileid=unsigned",
                    },
                },
            ],
        };
        const ok = { result: 0, errMsg: "" };
        const fail = () => {
            throw new Error("无关的原生方法");
        };
        let onComplete: ((event: unknown) => void) | undefined;
        const msgService = stub<NodeIKernelMsgService>({
            sendMsg: fail,
            recallMsg: fail,
            getMsgs: fail,
            getMsgsByMsgId: async (peer, ids) => ({
                ...ok,
                msgList: peer.peerUid === root.peerUid && ids[0] === root.msgId ? [root] : [],
            }),
            getMultiMsg: async (peer, rootId, parentId) => {
                if (peer.peerUid !== root.peerUid || rootId !== root.msgId) return fail();
                if (parentId === root.msgId) return { ...ok, msgList: [inner] };
                if (parentId === inner.msgId) return { ...ok, msgList: [image] };
                return fail();
            },
            addKernelMsgListener: (listener) => {
                if (!hasFunctionProp(listener, "onRichMediaDownloadComplete")) return fail();
                onComplete = listener.onRichMediaDownloadComplete;
                return 1;
            },
            removeKernelMsgListener: () => {
                onComplete = undefined;
            },
        });
        const richService = stub<NodeIKernelRichMediaService>({
            getGroupFileList: fail,
            downloadRichMediaInVisit: async (request) => {
                if (
                    request.msgId !== image.msgId ||
                    request.elemId !== "image-element" ||
                    request.elem.elementId !== "image-element" ||
                    request.peerUid !== placeholder.peerUid
                ) {
                    return fail();
                }
                await writeFile(source, "full-size forwarded image");
                onComplete?.({
                    msgId: image.msgId,
                    msgElementId: "image-element",
                    filePath: source,
                    fileErrCode: "0",
                    fileErrMsg: "",
                });
            },
        });
        const session = stub<NodeIQQNTWrapperSession>({
            getMsgService: () => msgService,
            getRichMediaService: () => richService,
        });
        const unique = new MessageUnique();
        unique.allocMessage(root);
        const api = stub<OneBotApi>({
            messageUnique: unique,
            msgApi: new MsgApi(session),
            richMediaApi: new RichMediaApi(session),
            uidToUin: async () => new Map([["u_author", "246810"]]),
            mediaBaseDir: dir,
            cacheDir: join(dir, "cache"),
        });
        const getForward = createForwardActions(api).find((a) => a.name === "get_forward_msg");
        expect(await getForward?.handle({ id: "outer-res" })).toMatchObject({
            status: "ok",
            data: {
                messages: [
                    {
                        user_id: 246810,
                        sender: { user_id: 246810, nickname: "Inner Author" },
                        message: [
                            {
                                type: "forward",
                                data: {
                                    id: wireId,
                                    content: [
                                        {
                                            user_id: 1094950020,
                                            sender: {
                                                user_id: 1094950020,
                                                nickname: "Display Name Only",
                                            },
                                            message: [
                                                { type: "image", data: { file: fileName } },
                                                {
                                                    type: "image",
                                                    data: {
                                                        file: "signed.jpg",
                                                        url: "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=signed&rkey=from-qq",
                                                    },
                                                },
                                                {
                                                    type: "image",
                                                    data: {
                                                        file: "deadbeefdeadbeefdeadbeefdeadbeef.jpg",
                                                        url: "https://gchat.qpic.cn/gchatpic_new/0/0-0-DEADBEEFDEADBEEFDEADBEEFDEADBEEF/0",
                                                    },
                                                },
                                            ],
                                        },
                                    ],
                                },
                            },
                        ],
                    },
                ],
            },
        });
        const getImage = createMediaActions(api).find((a) => a.name === "get_image");
        const returned = await getImage?.handle({ file: fileName });
        expect(returned).toMatchObject({ status: "ok", data: { file_name: fileName } });
        const data = returned?.data;
        if (
            !data ||
            typeof data !== "object" ||
            !("file" in data) ||
            typeof data.file !== "string"
        ) {
            throw new Error("缺少转发图片快照");
        }
        expect(data.file).not.toBe(source);
        expect(await readFile(data.file, "utf8")).toBe("full-size forwarded image");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

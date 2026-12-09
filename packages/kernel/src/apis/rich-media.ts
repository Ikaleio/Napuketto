/**
 * RichMediaApi：富媒体语义化 API（ADR-009 统一错误语义）。
 * 覆盖 translate_en2zh 与群文件读写（列表 / 空间 / 建夹 / 删除 / 重命名 / 移动 / 转存）。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { NTEventChannel } from "../infra/event-channel.js";
import { errorMessage, isKernelError, kernelError, raceWithTimeout } from "../infra/index.js";
import { hasStringProp, isRecord, requireKernelService } from "../infra/type-guards.js";
import { MsgBridge, type RichMediaEventChannel } from "../native/bridge/msg-bridge.js";
import type {
    GetFileListParam,
    GroupFileItemInfo,
    GroupFolderInfo,
    MsgListener,
    NodeIKernelRichMediaService,
    NodeIQQNTWrapperSession,
    Peer,
    RawElement,
    RawMessage,
    SendMessageElement,
} from "../types/index.js";
import { ChatType, ElementType } from "../types/index.js";
import type {
    GroupFileUpdate,
    RichMediaDownloadUpdate,
    RichMediaUploadUpdate,
} from "../types/services/richmedia-service.js";
import { RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN } from "./msg/media-contract.js";
import { sanitizeMediaFileName } from "./msg/media-prep.js";
import { assertRegularFile } from "./regular-file.js";
import { checkLooseResult, unwrap, unwrapResult } from "./result.js";

/** 群文件业务类型（deleteGroupFile/moveGroupFile/renameGroupFile 用，说明书参考）。 */
const GROUP_FILE_BIZ_TYPE = 102;
/** 排序方式（按时间）。 */
const SORT_TYPE_TIME = 1;
/** 排序方向（倒序）。 */
const SORT_ORDER_DESC = 2;
/** 起始下标（根目录）。 */
const START_INDEX_ROOT = 0;
/** 不显示在线文档文件夹。 */
const HIDE_ONLINEDOC_FOLDER = 0;
/** 默认文件数量。 */
const DEFAULT_FILE_COUNT = 50;
/** 空间查询文件数量（单条即可）。 */
const SPACE_QUERY_FILE_COUNT = 1;
const ROOT_FOLDER = "/";
const GROUP_FILE_QUERY_TIMEOUT = 10_000;
const GROUP_FILE_UPLOAD_TIMEOUT = 300_000;
const FORWARD_IMAGE_DOWNLOAD_TIMEOUT = 10_000;
const FILE_DOWNLOAD_TIMEOUT = 120_000;

/** 群文件列表条目（fileInfo/folderInfo 取其一）。 */
export interface GroupFileListItem {
    fileInfo?: GroupFileItemInfo;
    folderInfo?: GroupFolderInfo;
}

/** 群文件系统信息。 */
export interface GroupFileSystemInfo {
    fileCount: number;
    limitCount: number;
    usedSpace: number;
    totalSpace: number;
}

/** 富媒体 API：从 session 拿 rich media service，包装成语义化方法。 */
export class RichMediaApi {
    private readonly service: NodeIKernelRichMediaService;
    private readonly events: RichMediaEventChannel;
    private readonly session: NodeIQQNTWrapperSession;
    private readonly runtimeEvents: RichMediaEventChannel | undefined;
    private localBridge: MsgBridge | undefined;
    private activeRequests = 0;

    constructor(session: NodeIQQNTWrapperSession, runtimeEvents?: RichMediaEventChannel) {
        this.session = session;
        this.runtimeEvents = runtimeEvents;
        this.service = requireKernelService(session.getRichMediaService(), "getRichMediaService", [
            "getGroupFileList",
        ]);
        this.events = runtimeEvents ?? new NTEventChannel("Msg");
    }

    private async withFileEvents<T>(action: () => Promise<T>): Promise<T> {
        if (this.runtimeEvents !== undefined) {
            return action();
        }
        if (this.localBridge === undefined) {
            const bridge = new MsgBridge(
                this.session,
                new NTEventChannel<MsgListener, "Msg">("Msg"),
                this.events,
            );
            bridge.register();
            this.localBridge = bridge;
        }
        this.activeRequests++;
        try {
            return await action();
        } finally {
            this.activeRequests--;
            if (this.activeRequests === 0) {
                const bridge = this.localBridge;
                this.localBridge = undefined;
                bridge.unregister();
            }
        }
    }

    /** 从浏览态元素下载原图，完成回调返回本地文件路径。 */
    async downloadForwardImage(msg: RawMessage, elem: RawElement): Promise<string> {
        const download = this.service.downloadRichMediaInVisit;
        const elemId = elem.elementId;
        if (download === undefined || !elemId) {
            throw kernelError("原生服务不能下载该转发图片", "NOT_FOUND");
        }
        return this.withFileEvents(async () => {
            const event = Promise.withResolvers<RichMediaDownloadUpdate>();
            const off = this.events.on("Msg/onRichMediaDownloadComplete", (update) => {
                if (update.msgId === msg.msgId && update.msgElementId === elemId) {
                    event.resolve(update);
                }
            });
            try {
                const update = await raceWithTimeout(
                    Promise.all([
                        event.promise,
                        download.call(this.service, {
                            downloadType: RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
                            thumbSize: 0,
                            msgId: msg.msgId,
                            elemId,
                            msgRandom: msg.msgRandom ?? "0",
                            msgSeq: msg.msgSeq,
                            msgTime: msg.msgTime,
                            chatType: msg.chatType,
                            senderUid: msg.senderUid,
                            peerUid: msg.peerUid,
                            guildId: msg.guildId ?? "",
                            elem,
                            useHttps: true,
                        }),
                    ]).then(([result]) => result),
                    FORWARD_IMAGE_DOWNLOAD_TIMEOUT,
                    () => {
                        throw kernelError("转发图片下载超时", "TIMEOUT");
                    },
                );
                if (!update.filePath || update.fileErrCode !== "0") {
                    throw kernelError(update.fileErrMsg || "转发图片下载失败", "NOT_FOUND");
                }
                return update.filePath;
            } finally {
                off();
            }
        });
    }

    /**
     * 下载消息里的文件元素（私聊离线文件不会自动落盘），完成回调返回本地文件路径。
     * 已下载（transferStatus=2）时原生调用为 no-op、不再回调，调用方应先查元素自带的 filePath。
     */
    async downloadMessageFile(msg: RawMessage, elem: RawElement): Promise<string> {
        const msgService = requireKernelService(this.session.getMsgService(), "getMsgService", [
            "downloadRichMedia",
        ]);
        const elemId = elem.elementId;
        if (elem.fileElement == null || !elemId) {
            throw kernelError("消息元素不是文件", "NOT_FOUND");
        }
        return this.withFileEvents(async () => {
            const event = Promise.withResolvers<RichMediaDownloadUpdate>();
            const off = this.events.on("Msg/onRichMediaDownloadComplete", (update) => {
                if (update.msgId === msg.msgId && update.msgElementId === elemId) {
                    event.resolve(update);
                }
            });
            try {
                const update = await raceWithTimeout(
                    Promise.all([
                        event.promise,
                        msgService.downloadRichMedia({
                            msgId: msg.msgId,
                            elemId,
                            elementId: elemId,
                            chatType: msg.chatType,
                            peerUid: msg.peerUid,
                            fileModelId: "",
                            downloadType: RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
                            downSourceType: 1,
                            downloadSourceType: 1,
                            triggerType: 1,
                            thumbSize: 0,
                            filePath: "",
                        }),
                    ]).then(([result]) => result),
                    FILE_DOWNLOAD_TIMEOUT,
                    () => {
                        throw kernelError("等待文件下载超时", "TIMEOUT");
                    },
                );
                if (!update.filePath || update.fileErrCode !== "0") {
                    throw kernelError(update.fileErrMsg || "QQ 未返回文件下载路径", "NOT_FOUND");
                }
                return update.filePath;
            } finally {
                off();
            }
        });
    }

    /** 英文单词翻译（translate_en2zh）。 */
    async translateWords(words: string[]): Promise<string[]> {
        const raw = await this.service.translateEnWordToZn(words);
        unwrap("translateEnWordToZn", raw.result, raw.errMsg);
        return raw.words ?? [];
    }

    /** 群文件列表（get_group_root_files；parent 缺省根目录）。 */
    async getGroupFileList(
        groupCode: string,
        parentFolderId = "",
        fileCount = DEFAULT_FILE_COUNT,
    ): Promise<GroupFileListItem[]> {
        const page = await this.readGroupFilePage(
            groupCode,
            parentFolderId || ROOT_FOLDER,
            fileCount,
        );
        return page.item.flatMap(groupFileItemOf);
    }

    /** 群文件系统信息（get_group_file_system_info）。 */
    async getGroupFileSystemInfo(groupCode: string): Promise<GroupFileSystemInfo> {
        const [page, raw] = await Promise.all([
            this.readGroupFilePage(groupCode, ROOT_FOLDER, SPACE_QUERY_FILE_COUNT),
            this.service.getGroupSpace(groupCode),
        ]);
        unwrap("getGroupSpace", raw.result, raw.errMsg);
        const space = raw.groupSpaceResult;
        if (space === undefined) {
            throw kernelError("getGroupSpace 缺少群文件空间", "INVALID_STATE");
        }
        unwrap("getGroupSpace", space.retCode, space.retMsg || space.clientWording);
        return {
            fileCount: page.allFileCount,
            limitCount: 0,
            usedSpace: Number(space.usedSpace),
            totalSpace: Number(space.totalSpace),
        };
    }

    private readGroupFilePage(
        groupCode: string,
        folderId: string,
        fileCount: number,
        startIndex = START_INDEX_ROOT,
    ): Promise<GroupFileUpdate> {
        const params: GetFileListParam = {
            folderId,
            sortType: SORT_TYPE_TIME,
            fileCount,
            startIndex,
            sortOrder: SORT_ORDER_DESC,
            showOnlinedocFolder: HIDE_ONLINEDOC_FOLDER,
        };
        return this.withFileEvents(async () => {
            const response = Promise.withResolvers<GroupFileUpdate>();
            let reqId: number | undefined;
            const early = new Map<number, GroupFileUpdate>();
            const off = this.events.on("Msg/onGroupFileInfoUpdate", (update) => {
                if (reqId === undefined) {
                    early.set(update.reqId, update);
                } else if (update.reqId === reqId) {
                    response.resolve(update);
                }
            });
            try {
                reqId = this.service.getGroupFileList(groupCode, params);
                if (!Number.isInteger(reqId) || reqId <= 0) {
                    throw kernelError("getGroupFileList 未返回有效请求 ID", "INVALID_STATE");
                }
                const immediate = early.get(reqId);
                early.clear();
                const page =
                    immediate ??
                    (await raceWithTimeout(response.promise, GROUP_FILE_QUERY_TIMEOUT, () => {
                        throw kernelError("等待群文件列表超时", "TIMEOUT");
                    }));
                unwrap("getGroupFileList", page.retCode, page.retMsg || page.clientWording);
                if (!Array.isArray(page.item)) {
                    throw kernelError("群文件列表回调缺少条目数组", "INVALID_STATE");
                }
                return page;
            } finally {
                off();
            }
        });
    }

    /** 按所在文件夹查找文件，并依据原生传输回执取本地路径。 */
    async downloadGroupFile(
        groupCode: string,
        fileId: string,
        folderId: string,
        maxSize?: number,
    ): Promise<{ path: string; name: string }> {
        let start = START_INDEX_ROOT;
        for (;;) {
            const page = await this.readGroupFilePage(
                groupCode,
                folderId || ROOT_FOLDER,
                DEFAULT_FILE_COUNT,
                start,
            );
            const file = page.item.find((item) => item.fileInfo?.fileId === fileId)?.fileInfo;
            if (file != null) {
                if (maxSize !== undefined) {
                    const size = /^\d+$/.test(file.fileSize) ? Number(file.fileSize) : NaN;
                    if (!Number.isSafeInteger(size))
                        throw kernelError("无法确认群文件大小", "INVALID_PARAM");
                    if (size > maxSize) throw kernelError("群文件超过 max_size", "INVALID_PARAM");
                }
                if (!file.fileModelId) throw kernelError("QQ 未提供群文件下载标识", "NOT_FOUND");
                const peer = { chatType: ChatType.GROUP, peerUid: groupCode, guildId: "" };
                return {
                    path: await this.downloadByModelId(peer, file.fileModelId),
                    name: file.fileName,
                };
            }
            if (page.isEnd || page.nextIndex <= start) {
                throw kernelError(`群文件 ${fileId} 不在指定目录或不存在`, "NOT_FOUND");
            }
            start = page.nextIndex;
        }
    }

    private async downloadByModelId(peer: Peer, modelId: string): Promise<string> {
        const download = this.service.downloadFileForModelId;
        if (download === undefined)
            throw kernelError("QQNT 不支持按群文件标识下载", "INVALID_STATE");
        return this.withFileEvents(async () => {
            const event = Promise.withResolvers<RichMediaDownloadUpdate>();
            const off = this.events.on("Msg/onRichMediaDownloadComplete", (update) => {
                if ((update.commonFileInfo?.fileModelId || update.fileModelId) === modelId) {
                    event.resolve(update);
                }
            });
            try {
                const update = await raceWithTimeout(
                    Promise.all([
                        event.promise,
                        Promise.resolve(download.call(this.service, peer, [modelId], "")).then(
                            (result) => {
                                checkLooseResult("downloadFileForModelId", result);
                            },
                        ),
                    ]).then(([result]) => result),
                    FILE_DOWNLOAD_TIMEOUT,
                    () => {
                        throw kernelError("等待群文件下载超时", "TIMEOUT");
                    },
                );
                const path = update.filePath || update.commonFileInfo?.filePath;
                if (update.fileErrCode !== "0" || !path) {
                    throw kernelError(update.fileErrMsg || "QQ 未返回群文件下载路径", "NOT_FOUND");
                }
                return path;
            } finally {
                off();
            }
        });
    }

    /** 上传文件并确认它出现在指定群目录。 */
    async uploadGroupFile(
        groupCode: string,
        filePath: string,
        fileName: string,
        folderId = ROOT_FOLDER,
    ): Promise<string> {
        await assertRegularFile(filePath, "群文件");
        const fileId = await this.transferGroupFile(
            groupCode,
            filePath,
            sanitizeMediaFileName(fileName),
        );
        await this.confirmGroupFile(groupCode, ROOT_FOLDER, fileId);
        if (folderId !== "" && folderId !== ROOT_FOLDER) {
            await this.moveGroupFile(groupCode, [fileId], folderId);
            await this.confirmGroupFile(groupCode, folderId, fileId);
        }
        return fileId;
    }

    /**
     * 通过 MsgService.sendMsg(ElementType.FILE) 将文件上传并提交入群根目录。
     * QQNT 9.9.37-54395 实测：onlyUploadFile 不会落入群目录，而 sendMsg 携带
     * fileMd5 / fileBizId=102 会触发 onRichMediaUploadComplete 并立即出现在群文件列表。
     */
    private transferGroupFile(
        groupCode: string,
        filePath: string,
        fileName: string,
    ): Promise<string> {
        return this.withFileEvents(async () => {
            const msgService = requireKernelService(this.session.getMsgService(), "getMsgService", [
                "sendMsg",
            ]);
            const [fileStat, fileMd5] = await Promise.all([
                stat(filePath),
                computeFileMd5(filePath),
            ]);
            const fileElem: SendMessageElement = {
                elementType: ElementType.FILE,
                elementId: "",
                fileElement: {
                    fileName,
                    filePath,
                    fileSize: String(fileStat.size),
                    fileMd5,
                    fileBizId: GROUP_FILE_BIZ_TYPE,
                    picHeight: 0,
                    picWidth: 0,
                    picThumbPath: new Map(),
                    file10MMd5: "",
                    fileSha: "",
                    fileSha3: "",
                    subElementType: 0,
                },
            };
            const response = Promise.withResolvers<RichMediaUploadUpdate>();
            const off = this.events.on("Msg/onRichMediaUploadComplete", (update) => {
                if (
                    update.chatType === ChatType.GROUP &&
                    update.peerUid === groupCode &&
                    matchesUploadedFile(update, fileName, filePath)
                ) {
                    response.resolve(update);
                }
            });
            try {
                const raw = await msgService.sendMsg(
                    "0",
                    { chatType: ChatType.GROUP, peerUid: groupCode, guildId: "" },
                    [fileElem],
                    new Map(),
                );
                unwrapResult("sendMsg", raw);
                const update = await raceWithTimeout(
                    response.promise,
                    GROUP_FILE_UPLOAD_TIMEOUT,
                    () => {
                        throw kernelError("等待群文件上传回执超时", "TIMEOUT");
                    },
                );
                return uploadedFileId(update);
            } catch (err) {
                if (isKernelError(err)) {
                    throw err;
                }
                throw kernelError(`群文件上传失败: ${errorMessage(err)}`, "SEND_FAILED");
            } finally {
                off();
            }
        });
    }

    private async confirmGroupFile(
        groupCode: string,
        folderId: string,
        fileId: string,
    ): Promise<void> {
        const items = await this.getGroupFileList(groupCode, folderId);
        if (!items.some((item) => item.fileInfo?.fileId === fileId)) {
            throw kernelError("群文件已传输，但目标群目录未返回该文件", "SEND_FAILED");
        }
    }

    /** 创建群文件夹（create_group_file_folder）。 */
    async createGroupFolder(groupCode: string, folderName: string): Promise<string> {
        const raw: unknown = await this.service.createGroupFolder(groupCode, folderName);
        checkLooseResult("createGroupFolder", raw);
        if (!isRecord(raw)) {
            return "";
        }
        // 返回形状待探测：result 为字符串（folderId）时透出，数字 0 视作无 id
        const result = raw["result"];
        return typeof result === "string" ? result : "";
    }

    /** 删除群文件（delete_group_file）。 */
    async deleteGroupFile(groupCode: string, fileIds: string[]): Promise<void> {
        const raw = await this.service.deleteGroupFile(groupCode, [GROUP_FILE_BIZ_TYPE], fileIds);
        if (raw.result !== 0) {
            unwrap("deleteGroupFile", raw.result, raw.errMsg);
        }
    }

    /** 删除群文件夹（delete_group_folder）。 */
    async deleteGroupFolder(groupCode: string, folderId: string): Promise<void> {
        const raw = await this.service.deleteGroupFolder(groupCode, folderId);
        if (raw.result !== 0) {
            unwrap("deleteGroupFolder", raw.result, raw.errMsg);
        }
    }

    /** 重命名群文件（rename_group_file；参数语义待探测校准）。 */
    async renameGroupFile(groupCode: string, fileId: string, newName: string): Promise<void> {
        await this.service.renameGroupFile(groupCode, GROUP_FILE_BIZ_TYPE, fileId, newName, "");
    }

    /** 移动群文件（move_group_file；targetFolder 空为根目录）。 */
    async moveGroupFile(
        groupCode: string,
        fileIds: string[],
        targetFolderId: string,
    ): Promise<void> {
        const raw = await this.service.moveGroupFile(
            groupCode,
            [GROUP_FILE_BIZ_TYPE],
            fileIds,
            "",
            targetFolderId,
        );
        if (raw.result !== 0) {
            unwrap("moveGroupFile", raw.result, raw.errMsg);
        }
    }

    /** 重命名群文件夹（rename_group_folder；形态镜像 renameGroupFile，待校准）。 */
    async renameGroupFolder(groupCode: string, folderId: string, newName: string): Promise<void> {
        await this.service.renameGroupFolder(groupCode, GROUP_FILE_BIZ_TYPE, folderId, newName, "");
    }

    /**
     * 群文件下载链接（get_group_file_download_url）：getGroupFileList 根列表按
     * fileId 查找取 url 字段（字段待实机确认）。已知差异：仅根目录可达——
     * 子目录文件需 parentFolderId 逐层定位，暂不支持。
     */
    async getGroupFileDownloadUrl(groupCode: string, fileId: string): Promise<string> {
        const items = await this.getGroupFileList(groupCode);
        for (const item of items) {
            const info = item.fileInfo;
            if (info !== undefined && info.fileId === fileId) {
                if (typeof info.url === "string" && info.url !== "") {
                    return info.url;
                }
                throw kernelError(
                    `群文件 ${fileId} 无下载链接（QQNT 9.9.37-54395 原生群文件列表与 RichMediaService 未暴露直链 URL）`,
                    "NOT_FOUND",
                );
            }
        }
        throw kernelError(`群文件 ${fileId} 不在根目录或不存在（仅支持根目录查找）`, "NOT_FOUND");
    }

    /** 转存群文件（trans_group_file）。 */
    async transGroupFile(groupCode: string, fileId: string): Promise<void> {
        const raw = await this.service.transGroupFile(groupCode, fileId);
        if (raw.result !== 0) {
            unwrap("transGroupFile", raw.result, raw.errMsg);
        }
    }
}

function groupFileItemOf({
    fileInfo,
    folderInfo,
}: GroupFileUpdate["item"][number]): GroupFileListItem[] {
    if (fileInfo && hasStringProp(fileInfo, "fileId") && hasStringProp(fileInfo, "fileName")) {
        return [{ fileInfo }];
    }
    if (
        folderInfo &&
        hasStringProp(folderInfo, "folderId") &&
        hasStringProp(folderInfo, "folderName")
    ) {
        return [{ folderInfo }];
    }
    return [];
}

function uploadedFileId(update: RichMediaUploadUpdate): string {
    const { fileId, fileErrCode, fileErrMsg, trasferStatus } = update;
    if (
        trasferStatus === 4 &&
        fileErrCode === "0" &&
        typeof fileId === "string" &&
        fileId !== "" &&
        fileId !== "0"
    ) {
        return fileId;
    }
    throw kernelError(`群文件上传失败: ${fileErrMsg || fileErrCode}`, "SEND_FAILED");
}

function matchesUploadedFile(
    update: RichMediaUploadUpdate,
    fileName: string,
    filePath: string,
): boolean {
    const reportedName = update.commonFileInfo?.fileName;
    if (reportedName !== undefined && reportedName !== "") {
        return reportedName === fileName;
    }
    if (update.filePath !== undefined && update.filePath !== "") {
        return update.filePath === filePath;
    }
    return true;
}

function computeFileMd5(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash("md5");
        const stream = createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

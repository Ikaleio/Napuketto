/**
 * 文件收发域动作
 *
 * - download_file：按媒体出站策略下载到 cacheDir 的独立缓存文件，返回 { file }。
 * - upload_group_file：确认群目录中的文件后返回文件 ID。
 * - upload_private_file：发出闪传分享卡片并返回文件集 ID。
 *
 * 上传接受本地路径、`file://` 和有显式文件名的 `base64://`。
 */

import { basename } from "node:path";
import { kernelError } from "@napuketto/kernel";
import { z } from "zod";
import { isBase64MediaUri, writeBase64Media } from "../../../internal/domain/base64-media.js";
import { cacheProtocolDownload } from "../../../internal/domain/media.js";
import { resolveLocalMedia } from "../../../internal/infra/local-media.js";
import { MEDIA_TEMP_ROOT } from "../../../internal/infra/media-cache.js";
import type { OneBotApi } from "../../api/onebot-api.js";
import {
    defineOb11Action,
    type Ob11Action,
    positiveIdSchema,
    resolveTargetPeer,
} from "../base-action.js";
import { MAX_GROUP_FILE_BYTES } from "../limits.js";

const downloadFileSchema = z.object({
    url: z.string(),
    thread_count: z.number().optional(),
    headers: z.record(z.string(), z.string()).optional(),
});

const uploadGroupFileSchema = z.object({
    group_id: positiveIdSchema,
    file: z.string().min(1),
    name: z.string().optional(),
    folder: z.string().optional(),
});

const uploadPrivateFileSchema = z.object({
    user_id: positiveIdSchema,
    file: z.string().min(1),
    name: z.string().optional(),
});

/** 上传动作返回由投递通道确认的文件标识。 */
interface UploadFileResult {
    file_id: string;
}

/** 上传源落到本地：路径 / `file://` 原样解析；`base64://` 没有文件名可取，必须带 name。 */
async function stageUpload(
    payload: { file: string; name?: string | undefined },
    api: OneBotApi,
): Promise<string> {
    if (!isBase64MediaUri(payload.file)) {
        return resolveLocalMedia(payload.file, api.getLocalMediaRoots?.());
    }
    if (!payload.name?.trim()) {
        throw kernelError("base64:// 文件必须提供 name", "INVALID_PARAM");
    }
    return writeBase64Media(payload.file, api.cacheDir ?? MEDIA_TEMP_ROOT, {
        maxBytes: MAX_GROUP_FILE_BYTES,
    });
}

/** 文件收发域动作工厂（download_file / upload_group_file / upload_private_file）。 */
export function createSystemFileActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "download_file",
            schema: downloadFileSchema,
            handle: async (payload) => {
                const { cacheDir } = api;
                if (cacheDir === undefined || cacheDir === "") {
                    throw kernelError(
                        "download_file 未配置缓存目录（装配方未注入）",
                        "INVALID_STATE",
                    );
                }
                const filePath = await cacheProtocolDownload(
                    cacheDir,
                    payload.url,
                    {
                        outboundPolicy: api.getMediaOutboundPolicy?.(),
                        headers: payload.headers,
                    },
                    "reference",
                );
                return { file: filePath };
            },
        }),
        defineOb11Action({
            name: "upload_group_file",
            schema: uploadGroupFileSchema,
            handle: async (payload): Promise<UploadFileResult> => {
                const path = await stageUpload(payload, api);
                const fileId = await api.richMediaApi.uploadGroupFile(
                    String(payload.group_id),
                    path,
                    payload.name ?? basename(path),
                    payload.folder,
                );
                return { file_id: fileId };
            },
        }),
        defineOb11Action({
            name: "upload_private_file",
            schema: uploadPrivateFileSchema,
            handle: async (payload): Promise<UploadFileResult> => {
                const path = await stageUpload(payload, api);
                const peer = await resolveTargetPeer(
                    { user_id: payload.user_id },
                    api,
                    "upload_private_file 需要 user_id",
                );
                const uploaded = await api.flashTransferApi.sendFile(peer, [path], {
                    name: payload.name ?? basename(path),
                });
                return { file_id: uploaded.fileSetId };
            },
        }),
    ];
}

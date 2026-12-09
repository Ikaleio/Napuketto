/**
 * 群文件操作动作：create_group_file_folder / delete_group_file /
 * delete_group_folder / rename_group_file / move_group_file / trans_group_file
 */
import { stat } from "node:fs/promises";
import { kernelError } from "@napuketto/kernel";
import { z } from "zod";
import { exportQqMedia } from "../../../internal/infra/local-media.js";
import type { OneBotApi } from "../../api/onebot-api.js";
import { defineOb11Action, type Ob11Action, positiveIdSchema } from "../base-action.js";
import { MAX_FILE_IDS } from "../limits.js";

/** 群文件操作域动作工厂（create/delete folder、delete/rename/move/trans file）。 */
export function createGroupFileOpActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "download_group_file",
            schema: z.object({
                group_id: positiveIdSchema,
                file_id: z.string().min(1),
                folder_id: z.string().optional(),
                max_size: z.int().nonnegative().optional(),
            }),
            handle: async ({ group_id, file_id, folder_id, max_size }) => {
                const downloaded = await api.richMediaApi.downloadGroupFile(
                    String(group_id),
                    file_id,
                    folder_id ?? "",
                    max_size,
                );
                const file = await exportQqMedia(downloaded.path, api.mediaBaseDir, api.cacheDir);
                if (file === undefined) throw kernelError("QQ群文件下载后无法导出", "NOT_FOUND");
                const { size } = await stat(file);
                if (max_size !== undefined && size > max_size) {
                    throw kernelError("群文件超过 max_size", "INVALID_PARAM");
                }
                return { file, file_name: downloaded.name, file_size: String(size) };
            },
        }),
        defineOb11Action({
            name: "create_group_file_folder",
            schema: z.object({
                group_id: positiveIdSchema,
                folder_name: z.string(),
            }),
            handle: async (payload) => {
                const folderId = await api.richMediaApi.createGroupFolder(
                    String(payload.group_id),
                    payload.folder_name,
                );
                return { folder_id: folderId };
            },
        }),
        defineOb11Action({
            name: "delete_group_file",
            schema: z.object({
                group_id: positiveIdSchema,
                file_id: z.string(),
                /** 兼容 go-cqhttp 的 file_ids 数组（取第一个）。 */
                file_ids: z.array(z.string()).max(MAX_FILE_IDS).optional(),
            }),
            handle: async (payload) => {
                const ids = payload.file_ids ?? [payload.file_id];
                await api.richMediaApi.deleteGroupFile(String(payload.group_id), ids);
                return null;
            },
        }),
        defineOb11Action({
            name: "delete_group_folder",
            schema: z.object({
                group_id: positiveIdSchema,
                folder_id: z.string(),
            }),
            handle: async (payload) => {
                await api.richMediaApi.deleteGroupFolder(
                    String(payload.group_id),
                    payload.folder_id,
                );
                return null;
            },
        }),
        defineOb11Action({
            name: "rename_group_file",
            schema: z.object({
                group_id: positiveIdSchema,
                file_id: z.string(),
                new_name: z.string(),
            }),
            handle: async (payload) => {
                await api.richMediaApi.renameGroupFile(
                    String(payload.group_id),
                    payload.file_id,
                    payload.new_name,
                );
                return null;
            },
        }),
        defineOb11Action({
            name: "move_group_file",
            schema: z.object({
                group_id: positiveIdSchema,
                file_id: z.string(),
                file_ids: z.array(z.string()).max(MAX_FILE_IDS).optional(),
                /** 目标文件夹 ID（空为根目录）。 */
                folder_id: z.string().optional(),
            }),
            handle: async (payload) => {
                const ids = payload.file_ids ?? [payload.file_id];
                await api.richMediaApi.moveGroupFile(
                    String(payload.group_id),
                    ids,
                    payload.folder_id ?? "",
                );
                return null;
            },
        }),
        defineOb11Action({
            name: "trans_group_file",
            schema: z.object({
                group_id: positiveIdSchema,
                file_id: z.string(),
            }),
            handle: async (payload) => {
                await api.richMediaApi.transGroupFile(String(payload.group_id), payload.file_id);
                return null;
            },
        }),
    ];
}

import { kernelError } from "@napuketto/kernel";
import { z } from "zod";
import type { OneBotApi } from "../../api/onebot-api.js";
import { defineOb11Action, type Ob11Action, positiveIdSchema } from "../base-action.js";

const bit = z.union([z.literal(0), z.literal(1)]);
const toggle = z.union([bit, z.boolean()]);
const groupNotice = z.object({ group_id: positiveIdSchema });

export function createGroupAnnouncementActions(api: OneBotApi): Ob11Action[] {
    return [
        defineOb11Action({
            name: "_get_group_notice",
            failureWording: true,
            schema: groupNotice,
            handle: (payload) => api.webApi.getGroupNotices(String(payload.group_id)),
        }),
        defineOb11Action({
            name: "_send_group_notice",
            failureWording: true,
            schema: groupNotice.extend({
                content: z.string(),
                image: z.unknown().optional(),
                pinned: toggle.default(0),
                confirm_required: toggle.default(1),
                type: z.int().default(1),
                is_show_edit_card: bit.default(0),
                tip_window_type: bit.default(0),
            }),
            handle: async ({ group_id, content, image, pinned, confirm_required, ...settings }) => {
                if (image !== undefined)
                    throw kernelError("images are not supported", "INVALID_PARAM");
                const notice_id = await api.webApi.sendGroupNotice(String(group_id), content, {
                    ...settings,
                    pinned: Number(pinned),
                    confirm_required: Number(confirm_required),
                });
                return { notice_id };
            },
        }),
        defineOb11Action({
            name: "_del_group_notice",
            failureWording: true,
            schema: groupNotice.extend({ notice_id: z.string().min(1) }),
            handle: async (payload) => {
                await api.webApi.deleteGroupNotice(String(payload.group_id), payload.notice_id);
                return {};
            },
        }),
    ];
}

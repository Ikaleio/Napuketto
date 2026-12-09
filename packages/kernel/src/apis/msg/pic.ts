import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { kernelError, sleep } from "../../infra/index.js";
import type { NodeIKernelMsgService, Peer, PicElement } from "../../types/index.js";
import { RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN } from "./media-contract.js";
import { fetchMsgsByMsgId } from "./queries.js";

const POLL_INTERVAL_MS = 300;
const POLL_COUNT = 34;

/** 下载所选图片的原图，等原生元素回填且文件已经落盘。 */
export async function downloadPic(
    service: NodeIKernelMsgService,
    target: Peer,
    msgId: string,
    elemId: string,
    mediaBaseDir?: string,
): Promise<PicElement> {
    await service.downloadRichMedia({
        msgId,
        elemId,
        elementId: elemId,
        chatType: target.chatType,
        peerUid: target.peerUid,
        fileModelId: "",
        downloadType: RICH_MEDIA_DOWNLOAD_TYPE_ORIGIN,
        downSourceType: 1,
        downloadSourceType: 1,
        triggerType: 0,
        thumbSize: 0,
        filePath: "",
    });
    for (let poll = 0; poll < POLL_COUNT; poll++) {
        if (poll > 0) await sleep(POLL_INTERVAL_MS);
        const [msg] = await fetchMsgsByMsgId(service, target, [msgId]);
        const pic = msg?.elements.find((el) => el.elementId === elemId)?.picElement;
        const source = pic?.sourcePath;
        if (!source || pic == null) continue;
        const path = isAbsolute(source) ? source : mediaBaseDir && resolve(mediaBaseDir, source);
        if (path === undefined) continue;
        try {
            const file = await stat(path);
            if (file.isFile() && file.size > 0) return pic;
        } catch (err) {
            if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
        }
    }
    throw kernelError("图片原图下载未完成（超时）", "TIMEOUT");
}

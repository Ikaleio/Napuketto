/** QQ may report 0 for a message that the server has not sequenced yet. */
export function messageSequence(value: string | undefined): { message_seq?: number } {
    const seq = Number(value);
    return Number.isSafeInteger(seq) && seq > 0 ? { message_seq: seq } : {};
}

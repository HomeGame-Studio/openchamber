import type { OpenCodeClient } from '@opencode/client';
import type { FileInputLite } from './client';
import type { Metadata } from './model';
import { ascendingId } from './ids';
import { captureSendRuntime, inSessionSendOrder } from './prompt-resend';

export type SessionNoteParams = {
    runtimeKey: string;
    sessionId: string;
    directory?: string | null;
    text: string;
    metadata: Metadata;
};
export type TeamMessageParams = Omit<SessionNoteParams, 'metadata'> & {
    isCurrent: () => boolean;
    files: FileInputLite[];
};

export async function postTeamMessage(
    params: TeamMessageParams,
    toFile: (file: FileInputLite) => Promise<{ uri: string; name?: string }>,
    client: () => OpenCodeClient,
): Promise<void> {
    const { assertCanSend, isCurrent } = captureSendRuntime(params.runtimeKey);
    const stillCurrent = () => isCurrent() && params.isCurrent();
    const id = ascendingId('msg');
    await inSessionSendOrder(params.sessionId, stillCurrent, async () => {
        const files = await Promise.all(params.files.map(toFile));
        assertCanSend();
        if (!params.isCurrent()) throw new Error('Message was not sent because the runtime changed.');
        await client().session.prompt({
            sessionID: params.sessionId, id, text: params.text, files,
            metadata: { teamforgeHuman: true }, resume: false,
        });
    });
}

export async function addSessionNote(params: SessionNoteParams, client: OpenCodeClient): Promise<void> {
    await client.session.synthetic({
        sessionID: params.sessionId, text: params.text, metadata: params.metadata, resume: false,
    });
}

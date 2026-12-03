import { z } from 'zod';
import { parseMetadata } from '@/lib/metadataParse';
import type { Message } from '@/lib/opencode/model';

export function teamMessage(message: Message): { author: string; text: string } | undefined {
    if (message.role !== 'synthetic' || message.metadata?.teamforgeHuman !== true) return;
    const author = z.string().min(1).safeParse(message.metadata.teamforgeAuthor).data;
    if (!author?.trim()) return;
    return { author, text: message.text };
}

const authorMetadata = z.object({
    teamforgeAuthor: z.string().trim().min(1), teamforgeSubject: z.string().optional(),
});

export function teamMessageSide(message: Message, viewerId: string | undefined): 'self' | 'teammate' | undefined {
    const identity = parseMetadata(authorMetadata, message.metadata).data;
    if (!identity) return;
    return viewerId && identity.teamforgeSubject === viewerId ? 'self' : 'teammate';
}

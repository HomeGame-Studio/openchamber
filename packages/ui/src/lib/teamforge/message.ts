import { z } from 'zod';
import type { Message } from '@/lib/opencode/model';

export function teamMessage(message: Message): { author: string; text: string } | undefined {
    if (message.role !== 'synthetic' || message.metadata?.teamforgeHuman !== true) return;
    const author = z.string().min(1).safeParse(message.metadata.teamforgeAuthor).data;
    if (!author?.trim()) return;
    return { author, text: message.text };
}

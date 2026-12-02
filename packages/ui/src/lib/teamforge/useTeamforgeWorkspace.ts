import React from 'react';
import { isCapacitorApp } from '@/lib/platform';
import { isWebRuntime } from '@/lib/desktop';
import { loadTeamforge } from './context';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { openSession } from '@/lib/router/openSessionFromRoute';

export function useTeamforgeWorkspace() {
    React.useEffect(() => {
        if (!isWebRuntime() || isCapacitorApp()) return;
        let controller = new AbortController();
        const load = () => {
            controller.abort(); controller = new AbortController();
            void loadTeamforge(controller.signal).then(result => {
                if (result) void openSession(result.sessionId, { directory: '/vercel/sandbox' });
            });
        };
        load();
        const unsubscribe = subscribeRuntimeEndpointChanged(load);
        return () => { controller.abort(); unsubscribe(); };
    }, []);
}

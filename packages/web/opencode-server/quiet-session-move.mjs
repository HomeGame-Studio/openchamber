export function quietSessionMove(code) {
  const start = 'move: Effect.fn("SessionMove.move")(function* (input) {';
  if (!code.includes(start)) return null;
  const guard = 'const latest = yield* get(input.sessionID);';
  const wake = 'yield* execution.wake(input.sessionID);';
  if (code.split(start).length !== 2 || code.split(guard).length !== 2 || code.split(wake).length !== 2) {
    throw new Error('Review the pinned OpenCode session-move integration before upgrading');
  }
  const service = '  const bus = yield* Service109;';
  const deps = '    node39\n';
  if (!code.includes(service) || !code.includes(deps)) throw new Error('Session move dependencies changed');
  const prepared = 'import { Service43 as QuietModelTransport, node46 as quietTransportNode } from "./space-sxh8p02b.js";\n' + code
    .replace(service, service + '\n  const modelTransport = yield* QuietModelTransport;')
    .replace(deps, '    quietTransportNode,\n' + deps);
  return prepared.replace(start, `${start}
      const quiet = process.env.TEAMFORGE_QUIET_SESSION_MOVE === '1';`)
    .replace(guard, `${guard}
        if (quiet) {
          if (yield* execution.isActive(input.sessionID))
            return yield* new DestinationUnavailableError2({ directory: destination.location.directory });
          if (latest.location.directory !== session.location.directory || latest.location.workspaceID !== session.location.workspaceID)
            return yield* new DestinationUnavailableError2({ directory: destination.location.directory });
          const pending = yield* moveIDs2(database.db, input.sessionID);
          if (pending.length) return yield* new DestinationUnavailableError2({ directory: destination.location.directory });
          yield* modelTransport.close(input.sessionID);
          return yield* bus.publish(SessionEvent2.Moved, { sessionID: input.sessionID, ...destination }).pipe(Effect.asVoid);
        }`)
    .replace(wake, `if (!quiet) ${wake}`);
}

export const quietSessionMovePlugin = rewritten => ({
  name: 'teamforge-quiet-session-move',
  setup(build) {
    build.onLoad({ filter: /[/\\]@opencode[/\\]core[/\\]dist[/\\]chunks[/\\][^/\\]+\.js$/ }, async args => {
      const result = quietSessionMove(await Bun.file(args.path).text());
      if (result === null) return undefined;
      rewritten.add(args.path);
      return { loader: 'js', contents: result };
    });
  },
});

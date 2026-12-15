/** Candidate selection only: callers retain ownership of elections and revoke ordering. */
export function selectAuthorityCandidate(levels: any, levelId: any, players: any) {
  levels.pruneAuthorityCandidatePenalties?.(levelId, players);
  const next = players.find((player: any) => !levels.isAuthorityCandidatePenalized?.(levelId, player));
  if (next) return next;
  if (players.length === 0) return undefined;

  const penalties = levels.authorityPenalties?.(levelId);
  let oldest = players[0];
  let oldestAt = Infinity;
  if (penalties && typeof penalties.get === 'function') {
    for (const player of players) {
      const at = penalties.get(player);
      if (at !== undefined && at < oldestAt) {
        oldest = player;
        oldestAt = at;
      }
    }
  }
  levels.clearAuthorityPenalty?.(levelId, oldest);
  return oldest;
}

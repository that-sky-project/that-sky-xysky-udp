export class AuthorityElectionGate {

  declare suppressedLevels: any;
  constructor() {
    this.suppressedLevels = new Set();
  }

  isSuppressed(levelId: any) {
    return this.suppressedLevels.has(levelId);
  }

  suppress(levelId: any, fn: any) {
    this.suppressedLevels.add(levelId);
    try {
      return fn();
    } finally {
      this.suppressedLevels.delete(levelId);
    }
  }
}

export function revokeAndRebalanceAuthority({
  levelId,
  reason,
  levels,
  levelService,
  gameMessageService,
  electionGate
}: any) {
  const revokedAuthority = levels.getAuthority(levelId);
  if (!revokedAuthority) {
    return false;
  }

  levels.revokeAuthority(levelId, { reason: `server_revoke:${reason}` });
  const { authority: nextAuthority } = electionGate.suppress(
    levelId,
    () => levelService.rebalanceAuthority(levelId)
  );
  gameMessageService.sendRevokeAndElect(
    levelId,
    revokedAuthority,
    nextAuthority,
    levels.loadLevelData(levelId),
    reason
  );
  return true;
}

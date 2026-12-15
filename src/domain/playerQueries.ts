export function activePlayers(players: any) {
  const candidates = typeof players.listActive === 'function' ? players.listActive() : players.list();
  return candidates.filter(isActivePlayer);
}

export function activePlayersInLevel(players: any, levelId: any) {
  const candidates = typeof players.listActiveInLevel === 'function'
    ? players.listActiveInLevel(levelId)
    : players.listInLevel(levelId);
  return candidates.filter(isActivePlayer);
}

function isActivePlayer(player: any) {
  return player.session?.isActive?.() ?? true;
}

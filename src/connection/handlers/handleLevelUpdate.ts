export function handleLevelUpdate(session: any, payload: any, { levelService }: any) {
  levelService.changeLevel(session, payload);
}

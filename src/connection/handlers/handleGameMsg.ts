export function handleGameMsg(session: any, payload: any, { gameMessageService }: any) {
  gameMessageService.handle(session, payload);
}

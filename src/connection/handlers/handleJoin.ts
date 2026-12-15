import { PacketIds } from '../../protocol/PacketIds.ts';

export function handleJoin(session: any, payload: any, { joinService }: any) {
  joinService.join(session, payload);
}

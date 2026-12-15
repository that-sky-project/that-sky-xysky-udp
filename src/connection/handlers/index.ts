import { PacketIds } from '../../protocol/PacketIds.ts';
import { handleJoin } from './handleJoin.ts';
import { handlePing } from './handlePing.ts';
import { handleLevelUpdate } from './handleLevelUpdate.ts';
import { handleGameMsg } from './handleGameMsg.ts';
import { handleMoveResult } from './handleMoveResult.ts';

export function registerAllHandlers(dispatcher: any) {
  dispatcher
    .register(PacketIds.JoinGame,    handleJoin)
    .register(PacketIds.NetTimePing, handlePing)
    .register(PacketIds.LevelUpdate, handleLevelUpdate)
    .register(PacketIds.GameMsg,     handleGameMsg)
    .register(PacketIds.MoveResult,  handleMoveResult);
}

// Pure WebSocket selection for the HubDO socket transport (Fix 1).
//
// `ctx.getWebSockets(daemonId)` order is not guaranteed, and superseded
// sockets closed with 4001 ("replaced") may still be listed briefly. So selection must
// consider only OPEN sockets (readyState === 1 / READY_STATE_OPEN) whose
// attachment belongs to the requested daemon, and pick the highest
// generation among those. No cloudflare:workers import here so this is
// unit-testable with fake socket objects.

export interface SocketLike {
  readyState?: number;
}

export interface SocketAttachmentLike {
  daemonId: string;
  generation: number;
}

export const SOCKET_READY_STATE_OPEN = 1;

export interface PickedSocket<T> {
  socket: T;
  generation: number;
}

export function pickCurrentSocket<T extends SocketLike>(
  list: readonly T[],
  daemonId: string,
  readAttachment: (socket: T) => SocketAttachmentLike | null | undefined,
): PickedSocket<T> | undefined {
  let best: PickedSocket<T> | undefined;
  for (const socket of list) {
    if (socket.readyState !== SOCKET_READY_STATE_OPEN) continue;
    let attachment: SocketAttachmentLike | null | undefined;
    try {
      attachment = readAttachment(socket);
    } catch {
      continue;
    }
    if (attachment === null || attachment === undefined) continue;
    if (attachment.daemonId !== daemonId) continue;
    const generation = attachment.generation;
    if (typeof generation !== "number" || !Number.isFinite(generation)) continue;
    if (best === undefined || generation > best.generation) {
      best = { socket, generation };
    }
  }
  return best;
}

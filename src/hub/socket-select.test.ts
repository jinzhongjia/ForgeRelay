import { describe, expect, it } from "vitest";
import { pickCurrentSocket, type SocketAttachmentLike } from "./socket-select";

interface FakeSocket {
  readyState: number;
  daemonId: string;
  generation: number;
  sent: string[];
  send(frame: string): void;
}

function fake(daemonId: string, generation: number, readyState = 1): FakeSocket {
  const socket: FakeSocket = {
    readyState,
    daemonId,
    generation,
    sent: [],
    send(frame: string): void {
      this.sent.push(frame);
    },
  };
  return socket;
}

function readAttachment(socket: FakeSocket): SocketAttachmentLike {
  return { daemonId: socket.daemonId, generation: socket.generation };
}

describe("pickCurrentSocket", () => {
  it("returns undefined for an empty list", () => {
    expect(pickCurrentSocket([], "d1", readAttachment)).toBeUndefined();
  });

  it("returns undefined when no socket is OPEN", () => {
    const closing = fake("d1", 5, 2);
    const closed = fake("d1", 9, 3);
    expect(pickCurrentSocket([closing, closed], "d1", readAttachment)).toBeUndefined();
  });

  it("picks the highest generation among OPEN sockets regardless of order", () => {
    const gen1 = fake("d1", 1);
    const gen3 = fake("d1", 3);
    const gen2 = fake("d1", 2);
    // Deliberately unordered: insertion/listing order must not matter.
    const picked = pickCurrentSocket([gen1, gen3, gen2], "d1", readAttachment);
    expect(picked?.socket).toBe(gen3);
    expect(picked?.generation).toBe(3);

    const reversed = pickCurrentSocket([gen2, gen3, gen1], "d1", readAttachment);
    expect(reversed?.socket).toBe(gen3);
  });

  it("ignores superseded CLOSING/CLOSED sockets even with a higher generation", () => {
    const current = fake("d1", 2, 1);
    const superseded = fake("d1", 3, 2);
    const closedNewer = fake("d1", 4, 3);
    const picked = pickCurrentSocket([superseded, current, closedNewer], "d1", readAttachment);
    expect(picked?.socket).toBe(current);
    expect(picked?.generation).toBe(2);
  });

  it("ignores sockets attached to a different daemon and missing attachments", () => {
    const other = fake("other", 99, 1);
    const mine = fake("d1", 1, 1);
    const picked = pickCurrentSocket([other, mine], "d1", readAttachment);
    expect(picked?.socket).toBe(mine);

    const noAttachment = pickCurrentSocket([mine], "d1", () => null);
    expect(noAttachment).toBeUndefined();
    const undefinedAttachment = pickCurrentSocket([mine], "d1", () => undefined);
    expect(undefinedAttachment).toBeUndefined();
  });

  it("send simulation: only the picked socket receives the frame", () => {
    const old = fake("d1", 1, 1);
    const current = fake("d1", 2, 1);
    const picked = pickCurrentSocket([current, old], "d1", readAttachment);
    picked?.socket.send("hello");
    expect(old.sent).toEqual([]);
    expect(current.sent).toEqual(["hello"]);
  });
});

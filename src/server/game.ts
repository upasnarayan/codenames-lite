import { randomInt, randomUUID } from "node:crypto";
import { isCategory, type CategoryId } from "../shared/categories.js";
import type { Action, BoardConnection, Clue, Identity, LogEntry, Phase, PlayerView, Role, RoomView, Team } from "../shared/types.js";
import { chooseBoard, shuffled } from "./board.js";
import { strategyFor } from "./strategy.js";

export class GameError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export interface Player {
  id: string;
  name: string;
  team: Team | null;
  role: Role;
  sessionHashes: string[];
  recoveryHash: string;
}

export interface Room {
  code: string;
  category: CategoryId;
  revision: number;
  hostId: string;
  phase: Phase;
  turn: Team;
  winner: Team | null;
  winReason: string | null;
  players: Player[];
  cards: { word: string; identity: Identity; revealed: boolean }[];
  connections: BoardConnection[];
  clue: Clue | null;
  guessesLeft: number;
  guessesMade: number;
  log: LogEntry[];
  expiresAt: number;
}

export const ROOM_LIFETIME = 24 * 60 * 60 * 1000;
const other = (team: Team): Team => team === "red" ? "blue" : "red";

export function cleanName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 24 ||
      /[\p{C}]/u.test(value)) {
    throw new GameError("Use a name between 1 and 24 characters, without control characters.");
  }
  return value.trim();
}

export function newPlayer(name: unknown, sessionHash: string, recoveryHash: string): Player {
  return {
    id: randomUUID(), name: cleanName(name), team: null, role: "operative",
    sessionHashes: [sessionHash], recoveryHash
  };
}

export function newRoom(code: string, host: Player, category: CategoryId = "everything"): Room {
  return {
    code, category, revision: 0, hostId: host.id, phase: "lobby", turn: "red",
    winner: null, winReason: null, players: [host], cards: [], connections: [], clue: null,
    guessesLeft: 0, guessesMade: 0, log: [], expiresAt: Date.now() + ROOM_LIFETIME
  };
}

export function addPlayer(room: Room, player: Player): void {
  if (room.players.length >= 32) throw new GameError("This room is full (32 players).", 409);
  if (room.players.some(p => p.name.toLowerCase() === player.name.toLowerCase())) {
    throw new GameError("That name is taken. Pick another name or resume your existing seat.", 409);
  }
  room.players.push(player);
}

export function remaining(room: Room): Record<Team, number> {
  return {
    red: room.cards.filter(c => c.identity === "red" && !c.revealed).length,
    blue: room.cards.filter(c => c.identity === "blue" && !c.revealed).length
  };
}

export function viewFor(room: Room, playerId: string, online = new Set<string>()): RoomView {
  const player = room.players.find(p => p.id === playerId);
  if (!player) throw new GameError("Join this room first.", 401);
  const seeKey = room.phase === "finished" ||
    (room.phase !== "lobby" && player.role === "spymaster" && player.team !== null);
  const players: PlayerView[] = room.players.map(p => ({
    id: p.id, name: p.name, team: p.team, role: p.role, online: online.has(p.id)
  }));
  return {
    code: room.code, category: room.category, revision: room.revision, hostId: room.hostId, you: player.id,
    phase: room.phase, turn: room.turn, winner: room.winner, winReason: room.winReason,
    players, cards: room.cards.map(c => ({
      word: c.word, revealed: c.revealed, identity: seeKey || c.revealed ? c.identity : null
    })),
    remaining: remaining(room), clue: room.clue, guessesLeft: room.guessesLeft,
    guessesMade: room.guessesMade, log: room.log, expiresAt: room.expiresAt,
    strategy: room.phase === "finished" ? { red: strategyFor(room, "red"), blue: strategyFor(room, "blue") } : null,
    connections: room.phase === "finished" ? room.connections : null
  };
}

function log(room: Room, text: string, team: Team | null = null): void {
  room.log.push({ text, team });
  room.log = room.log.slice(-100);
}

function nextTurn(room: Room): void {
  room.turn = other(room.turn);
  room.phase = "clue";
  room.clue = null;
  room.guessesLeft = 0;
  room.guessesMade = 0;
}

function finish(room: Room, winner: Team, reason: string): void {
  room.winner = winner;
  room.winReason = reason;
  room.phase = "finished";
  log(room, `${winner === "red" ? "Team A" : "Team B"} wins. ${reason}`, winner);
}

export function parseAction(value: unknown): Action {
  if (!value || typeof value !== "object" || !("type" in value)) {
    throw new GameError("Invalid game action.");
  }
  const a = value as Record<string, unknown>;
  switch (a.type) {
    case "category":
      if (isCategory(a.category)) return { type: "category", category: a.category };
      break;
    case "seat":
      if ((a.team === "red" || a.team === "blue" || a.team === null) &&
          (a.role === "operative" || a.role === "spymaster")) {
        return { type: "seat", team: a.team, role: a.role };
      }
      break;
    case "clue":
      if (typeof a.word === "string" && Number.isInteger(a.count) &&
          typeof a.count === "number" && a.count >= 0 && a.count <= 9) {
        return { type: "clue", word: a.word.trim(), count: a.count };
      }
      break;
    case "guess":
      if (typeof a.index === "number" && Number.isInteger(a.index) && a.index >= 0 && a.index < 25) {
        return { type: "guess", index: a.index };
      }
      break;
    case "host":
      if (typeof a.playerId === "string") return { type: "host", playerId: a.playerId };
      break;
    case "start":
    case "end-turn":
    case "rematch":
      return { type: a.type };
  }
  throw new GameError("Invalid game action.");
}

export function act(room: Room, playerId: string, action: Action, preparedBoard?: ReturnType<typeof chooseBoard>): void {
  const player = room.players.find(p => p.id === playerId);
  if (!player) throw new GameError("Join this room first.", 401);
  const hostOnly = (): void => {
    if (room.hostId !== playerId) throw new GameError("Only the host can do that.", 403);
  };
  switch (action.type) {
    case "category": {
      hostOnly();
      if (room.phase !== "lobby") throw new GameError("Change the category in the lobby.", 409);
      room.category = action.category;
      break;
    }
    case "seat": {
      if (room.phase !== "lobby") throw new GameError("Teams and roles are locked until the next lobby.", 409);
      if (action.role === "spymaster" && action.team === null) {
        throw new GameError("Choose a team before becoming a spymaster.");
      }
      if (action.role === "spymaster" && room.players.some(p =>
        p.id !== player.id && p.team === action.team && p.role === "spymaster")) {
        throw new GameError("That team already has a spymaster.", 409);
      }
      player.team = action.team;
      player.role = action.role;
      break;
    }
    case "host": {
      hostOnly();
      if (!room.players.some(p => p.id === action.playerId)) throw new GameError("Player not found.", 404);
      room.hostId = action.playerId;
      break;
    }
    case "start": {
      hostOnly();
      if (room.phase !== "lobby") throw new GameError("A game is already in progress.", 409);
      for (const team of ["red", "blue"] as const) {
        if (!room.players.some(p => p.team === team && p.role === "spymaster") ||
            !room.players.some(p => p.team === team && p.role === "operative")) {
          throw new GameError("Each team needs a spymaster and at least one guesser.");
        }
      }
      room.turn = randomInt(2) === 0 ? "red" : "blue";
      const identities: Identity[] = [
        ...Array<Identity>(9).fill(room.turn), ...Array<Identity>(8).fill(other(room.turn)),
        ...Array<Identity>(7).fill("neutral"), "assassin"
      ];
      const keys = shuffled(identities);
      const board = preparedBoard ?? chooseBoard(room.category);
      room.connections = board.connections;
      room.cards = board.words.map((word, i) => ({
        word, identity: keys[i], revealed: false
      }));
      room.phase = "clue";
      log(room, `${room.turn === "red" ? "Team A" : "Team B"} goes first with 9 agents.`, room.turn);
      break;
    }
    case "clue": {
      if (room.phase !== "clue") throw new GameError("It is not time for a clue.", 409);
      if (player.team !== room.turn || player.role !== "spymaster") {
        throw new GameError("Only the current team's spymaster can give a clue.", 403);
      }
      if (!/^\p{L}{1,32}$/u.test(action.word)) {
        throw new GameError("Give a single word of 1 to 32 letters.");
      }
      if (room.cards.some(c => !c.revealed && c.word.toLowerCase() === action.word.toLowerCase())) {
        throw new GameError("Your clue cannot be an unrevealed word on the board.");
      }
      room.clue = { word: action.word, count: action.count, team: room.turn };
      room.phase = "guess";
      room.guessesMade = 0;
      room.guessesLeft = action.count === 0 ? 25 : action.count + 1;
      log(room, `${player.name}: ${action.word.toUpperCase()}, ${action.count}`, room.turn);
      break;
    }
    case "guess":
    case "end-turn": {
      if (room.phase !== "guess") throw new GameError("Wait for a clue.", 409);
      if (player.team !== room.turn || player.role !== "operative") {
        throw new GameError("Only the current team's guessers can do that.", 403);
      }
      if (action.type === "end-turn") {
        if (!room.guessesMade) throw new GameError("Make at least one guess before ending the turn.");
        log(room, `${player.name} ended the turn.`, room.turn);
        nextTurn(room);
        break;
      }
      const card = room.cards[action.index];
      if (!card || card.revealed) throw new GameError("That card has already been revealed.", 409);
      card.revealed = true;
      room.guessesMade++;
      room.guessesLeft--;
      const identity = card.identity === "red" ? "Team A" : card.identity === "blue" ? "Team B" : card.identity;
      log(room, `${player.name} revealed ${card.word}: ${identity}.`, room.turn);
      if (card.identity === "assassin") {
        finish(room, other(room.turn), "The assassin was revealed.");
        break;
      }
      const left = remaining(room);
      if (left.red === 0 || left.blue === 0) {
        finish(room, left.red === 0 ? "red" : "blue", "All agents found.");
      } else if (card.identity !== room.turn || room.guessesLeft === 0) {
        nextTurn(room);
      }
      break;
    }
    case "rematch": {
      hostOnly();
      if (room.phase !== "finished") throw new GameError("Finish this game before starting a rematch.", 409);
      room.phase = "lobby";
      room.cards = [];
      room.connections = [];
      room.winner = null;
      room.winReason = null;
      room.clue = null;
      room.guessesLeft = 0;
      room.guessesMade = 0;
      room.log = [];
      break;
    }
  }
}
